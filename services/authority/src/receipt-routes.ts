/**
 * Read-only receipt routes (contracts openapi/authority.yaml getReceipt, exportChain, getJwks).
 *
 *   GET /api/receipts/{receipt_id}   one sealed receipt of the caller's own demo run (persona session)
 *   GET /api/receipts/chain          the signed chain export for the Verifier and verify_receipt
 *     ?request_id=   without a session: only the ID of the request that created the requisition. It is
 *                    a random UUID that no supplier is ever sent; the quote round's ID goes to every
 *                    supplier asked, so it opens nothing here. Whoever is given an export holds it
 *                    too, and can export that purchase again. The
 *                    export runs from the visitor's first receipt to that purchase's last, so it
 *                    verifies back to seq 0, and holds that visitor's run only.
 *                    With a session: any request of the caller's own run too.
 *     (none)         the caller's own demo run, from the persona session; without one, 404
 *     ?from_seq=     start later in the chain (the verifier then needs an anchor)
 *   GET /.well-known/jwks.json       the public keys this deployment signs with now
 *
 * Only sealed (signed) receipts are ever returned.
 */
import type { HttpsOrigin } from "@spendwrit/contracts";
import { buildJwks, DEFAULT_MAX_RECEIPTS, JWKS_PATH, jwksResponse } from "@spendwrit/receipts";
import { json, ProblemError } from "./http.js";
import { REQUEST_ID_PATTERN } from "./ids.js";
import type { D1ReceiptLog, ReceiptScope } from "./receipts.js";
import type { PersonaResolver } from "./session.js";
import type { SigningKeys } from "./signing-keys.js";
import { DEFAULT_DEMO_RUN } from "./store.js";

const RECEIPT_ID = /^rcpt_[A-Za-z0-9_-]{4,64}$/;

export interface ReceiptRoutesDeps {
  log: D1ReceiptLog;
  keys: SigningKeys;
  sessions: PersonaResolver;
  /** The buyer origin the export names as issuer (its /.well-known/jwks.json holds the keys). */
  issuer: HttpsOrigin;
  now: () => number;
}

export class ReceiptRoutes {
  constructor(private readonly deps: ReceiptRoutesDeps) {}

  handles(request: Request): boolean {
    const path = new URL(request.url).pathname;
    return path === JWKS_PATH || path.startsWith("/api/receipts/");
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") throw new ProblemError("notFound");
    const url = new URL(request.url);
    if (url.pathname === JWKS_PATH) {
      const keys = await this.deps.keys.publicEs256();
      if (keys.length === 0) throw new ProblemError("misconfigured", { detail: "This deployment has no signing keys yet." });
      return jwksResponse(buildJwks(keys));
    }
    if (url.pathname === "/api/receipts/chain") return this.chain(request, url);

    const scope = await this.scope(request);
    if (!scope) throw new ProblemError("sessionRequired");
    await this.deps.log.flush(scope);
    const receipt_id = url.pathname.slice("/api/receipts/".length);
    const receipt = RECEIPT_ID.test(receipt_id) ? await this.deps.log.get(scope, receipt_id) : null;
    if (!receipt) throw new ProblemError("notFound", { detail: "No such receipt." });
    return json(receipt);
  }

  private async scope(request: Request): Promise<ReceiptScope | null> {
    const persona = await this.deps.sessions.resolve(request);
    return persona ? { org_id: persona.org_id, demo_run: persona.demo_run ?? DEFAULT_DEMO_RUN } : null;
  }

  private async chain(request: Request, url: URL): Promise<Response> {
    const request_id = url.searchParams.get("request_id");
    const from = url.searchParams.get("from_seq");
    if (from !== null && !/^[0-9]{1,9}$/.test(from)) throw new ProblemError("invalidRequest", { detail: "from_seq must be a non-negative integer" });
    if (request_id !== null && !REQUEST_ID_PATTERN.test(request_id)) throw new ProblemError("invalidRequest", { detail: "request_id must be a UUID v4" });

    const own = await this.scope(request);
    let scope = own;
    let to_seq: number | null = null;
    if (request_id !== null) {
      const purchase = await this.deps.log.purchase(request_id);
      scope = purchase?.scope ?? own;
      if (scope) {
        await this.deps.log.flush(scope);
        to_seq = purchase ? await this.deps.log.lastOfPurchase(scope, purchase.requisition_id) : await this.deps.log.positionOf(scope, { request_id });
      }
      if (to_seq === null) throw new ProblemError("notFound", { detail: "No signed receipts for that request. Without a session, use the ID of the request that created the purchase." });
      if (to_seq - Number(from ?? 0) >= DEFAULT_MAX_RECEIPTS) throw new ProblemError("invalidRequest", { detail: `One export holds at most ${DEFAULT_MAX_RECEIPTS} receipts; that request's last one is at seq ${to_seq}. Use from_seq.` });
    } else {
      if (!scope) throw new ProblemError("notFound", { detail: "Name a purchase with ?request_id= to export its receipts." });
      await this.deps.log.flush(scope);
    }
    const exported_at = new Date(this.deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const chain = scope && (await this.deps.log.export(scope, { issuer: this.deps.issuer, exported_at, ...(from !== null ? { from_seq: Number(from) } : {}), ...(to_seq !== null ? { to_seq } : {}) }));
    if (!chain) throw new ProblemError("notFound", { detail: "No signed receipts for that request." });
    return json(chain);
  }
}
