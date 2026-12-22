/**
 * SpendWrit authority Worker entry (WS4). Wires D1, policy-guard with Cedar WASM (Cedar runs only
 * here, server side), the Jev seam, the receipt seam and the supplier seam. Sandbox only; all data
 * is synthetic. No secret is read from config: SESSION_HMAC_KEY is a Worker secret.
 */
import { createPolicyEngine, JUNIPER_BAKERY_POLICY } from "@spendwrit/policy-guard";
import { cedarWasmAuthorizer } from "@spendwrit/policy-guard/cedar-wasm-worker";
import { createApp } from "./app.js";
import type { D1DatabaseLike } from "./d1.js";
import { NoOpinionDecisionClient } from "./decisions.js";
import { problem } from "./http.js";
import { randomIds } from "./ids.js";
import { InMemoryReceiptLog } from "./receipts.js";
import { AuthorityService } from "./service.js";
import { hmacSessionResolver } from "./session.js";
import { Store } from "./store.js";
import { FixtureSupplierClient, type SupplierClient } from "./suppliers.js";

export interface Env {
  AUTHORITY_DB: D1DatabaseLike;
  /** "production" | "preview" | "local" (wrangler vars). */
  DEPLOYMENT: string;
  /** Authority build, semver + git SHA, for versions.runtime_version. */
  RUNTIME_VERSION: string;
  BUYER_ORIGIN: string;
  /** "fixtures" = in-process synthetic suppliers. Refused when DEPLOYMENT is production. */
  SUPPLIER_MODE?: string;
  /** Fixture faults for tests, e.g. "spendwrit-supplier-c:timeout". */
  FIXTURE_SUPPLIER_FAULTS?: string;
  SUPPLIER_TIMEOUT_MS?: string;
  /** Worker secret (never in wrangler config): base64url HMAC key for persona session cookies. */
  SESSION_HMAC_KEY?: string;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

// Per isolate. TODO(WS3 #14): the real receipt chain lives in D1, not memory.
const receipts = new InMemoryReceiptLog();
// TODO(WS9): the WS9 DecisionClient (mock on preview, Jev in production).
const decisions = new NoOpinionDecisionClient();
let engine: { version: string; engine: ReturnType<typeof createPolicyEngine> } | undefined;
let fixtureSuppliers: { faults: string | undefined; client: FixtureSupplierClient } | undefined;

function policyEngine(runtimeVersion: string) {
  if (!engine || engine.version !== runtimeVersion) {
    engine = { version: runtimeVersion, engine: createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion }) };
  }
  return engine.engine;
}

function supplierClient(env: Env): SupplierClient | null {
  if (env.SUPPLIER_MODE === "fixtures" && env.DEPLOYMENT !== "production") {
    if (!fixtureSuppliers || fixtureSuppliers.faults !== env.FIXTURE_SUPPLIER_FAULTS) {
      fixtureSuppliers = { faults: env.FIXTURE_SUPPLIER_FAULTS, client: new FixtureSupplierClient(() => Date.now(), FixtureSupplierClient.parseFaults(env.FIXTURE_SUPPLIER_FAULTS)) };
    }
    return fixtureSuppliers.client;
  }
  // TODO(Day 5–6, WS6 + Batch C Web Bot Auth key): HttpSupplierClient with RFC 9421 signatures.
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(env.BUYER_ORIGIN ?? "") || !env.RUNTIME_VERSION) {
      return problem("misconfigured", { detail: "BUYER_ORIGIN or RUNTIME_VERSION is missing" });
    }
    const timeout = Number(env.SUPPLIER_TIMEOUT_MS ?? "8000");
    const service = new AuthorityService({
      store: new Store(env.AUTHORITY_DB),
      engine: policyEngine(env.RUNTIME_VERSION),
      decisions,
      receipts,
      suppliers: supplierClient(env),
      ids: randomIds,
      now: () => Date.now(),
      config: JUNIPER_BAKERY_POLICY,
      runtimeVersion: env.RUNTIME_VERSION,
      buyerOrigin: env.BUYER_ORIGIN as `https://${string}`,
      supplierTimeoutMs: Number.isSafeInteger(timeout) && timeout >= 100 && timeout <= 20000 ? timeout : 8000,
      jevDeadlineMs: 1500
    });
    const app = createApp(service, hmacSessionResolver(env.SESSION_HMAC_KEY, () => Math.floor(Date.now() / 1000)));
    return app.fetch(request, (work) => ctx.waitUntil(work));
  }
};
