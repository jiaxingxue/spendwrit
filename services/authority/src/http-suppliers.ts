/**
 * The real supplier client: HTTPS to the three Supplier Kit origins.
 *
 *   POST <origin>/api/quotes            contracts quote-request.json `body`, as its JCS bytes
 *   POST <origin>/api/quotes/counter    the one counter-offer (services/supplier-kit/src/quotes.ts)
 *   GET  <origin>/.well-known/agentfacts.json  who the supplier says it is, signed (agentfacts.ts)
 *   POST <origin>/api/payout-details    where to pay the supplier, signed for one reading (payout.ts)
 *   GET  <origin>/.well-known/jwks.json the supplier's signing keys (previews and local runs only)
 *
 *   POST <origin>/ucp/v1/checkout-sessions                UCP 2026-08-25: open a checkout
 *   GET  <origin>/ucp/v1/checkout-sessions/{id}           read it again
 *   POST <origin>/ucp/v1/checkout-sessions/{id}/complete  the mandate and the card reference
 *
 * Every POST is signed (RFC 9421, Web Bot Auth) with the buyer's Ed25519 key. The signature says who
 * asks; it does not make the reply trustworthy: quotes.ts verifies every quote.
 *
 * - Only the fixed routes passed in are ever called: the supplier must match one by merchant ID and
 *   origin. Redirects are not followed.
 * - Each POST is sent once, except the reading of payout details, which changes nothing. If it may have been received but gave no clear answer (timeout, dropped
 *   connection, 5xx), the reply is `unknown`, and nothing here or above sends it again.
 * - Replies are read up to a size limit.
 */
import type { HttpsOrigin, PublicJwk, Supplier } from "@spendwrit/contracts";
import { CONTRACT_VERSION } from "@spendwrit/contracts";
import { readCapped, signedJsonPost, type WebBotAuthKey } from "@spendwrit/supplier-kit/web-bot-auth";
import { AGENTFACTS_PATH } from "./agentfacts.js";
import { DEMO_TEST_HEADER, type DemoTest } from "./demo-tests.js";
import type { PayoutAnswer } from "./payout.js";
import { readSignedFile } from "./supplier-files.js";
import type { SupplierKeyPins } from "./supplier-keys.js";
import type { CheckoutClient, CheckoutHeaders, CheckoutReply, CounterOffer, QuoteRequestBody, SupplierClient, SupplierReply, WriteHeaders } from "./suppliers.js";

/** A signed quote holds its payload twice (JSON and JWS), at most 50 lines. */
export const MAX_REPLY_BYTES = 256 * 1024;
export const MAX_JWKS_BYTES = 64 * 1024;
const MAX_KEYS = 16;
const KEYS_TTL_MS = 5 * 60_000;
const KEYS_TIMEOUT_MS = 5000;
/** A UCP session ID is used in a URL path, so only this shape is. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSIONS = "/ucp/v1/checkout-sessions";
const PROBLEM = "https://spendwrit.dev/problems/";

export interface SupplierRoute {
  supplier: Supplier;
  /** Where requests go. The supplier's own origin, except on previews (preview-origin.ts). */
  origin: HttpsOrigin;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

/** Supplier key sets by transport origin. One per isolate; holds finished reads only. */
export class SupplierKeyCache {
  readonly #entries = new Map<string, { keys: PublicJwk[]; until: number }>();
  get(origin: string, now: number): PublicJwk[] | null {
    const entry = this.#entries.get(origin);
    return entry && entry.until > now ? entry.keys : null;
  }
  set(origin: string, keys: PublicJwk[], now: number): void {
    this.#entries.set(origin, { keys, until: now + KEYS_TTL_MS });
  }
}

export interface HttpSupplierDeps {
  routes: readonly SupplierRoute[];
  key: WebBotAuthKey;
  /** The buyer origin whose key directory holds `key` (Signature-Agent). */
  agent: HttpsOrigin;
  /** Milliseconds since the epoch. */
  now: () => number;
  keyCache: SupplierKeyCache;
  /** The only keys trusted, by merchant ID (supplier-keys.ts). Null: read them from the supplier's site. */
  pins: SupplierKeyPins | null;
  /** How long one try to read a signed file may take. */
  readAttemptMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const denied = (detail: string) => ({ kind: "denied" as const, detail });
const unknown = (detail: string) => ({ kind: "unknown" as const, detail });

function parseObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export class HttpSupplierClient implements SupplierClient, CheckoutClient {
  constructor(private readonly deps: HttpSupplierDeps) {}

  #route(merchant_id: string, origin?: string): SupplierRoute | undefined {
    return this.deps.routes.find((r) => r.supplier.merchant_id === merchant_id && (origin === undefined || r.supplier.origin === origin));
  }

  requestQuote(supplier: Supplier, body: QuoteRequestBody, signal: AbortSignal, demo_test?: DemoTest): Promise<SupplierReply> {
    return this.#post(supplier, "/api/quotes", body, signal, demo_test);
  }

  counterOffer(supplier: Supplier, offer: CounterOffer, signal: AbortSignal): Promise<SupplierReply> {
    const body = {
      buyer: { origin: this.deps.agent },
      supplier: { merchant_id: supplier.merchant_id, origin: supplier.origin },
      quote_request_id: offer.quote_request_id,
      request_id: offer.request_id,
      quote: offer.quote_jws,
      rule: { min_quantity: offer.rule.min_quantity, discount_bp: offer.rule.discount_bp },
      lines: offer.lines.map((l) => ({ line_id: l.line_id, unit_amount_minor: l.unit_amount.amount_minor })),
      contract_version: CONTRACT_VERSION
    };
    return this.#post(supplier, "/api/quotes/counter", body, signal);
  }

  async #post(supplier: Supplier, path: string, body: unknown, signal: AbortSignal, demo_test?: DemoTest): Promise<SupplierReply> {
    const route = this.#route(supplier.merchant_id, supplier.origin);
    if (!route) return denied("not a supplier this deployment may call; nothing was sent");
    const url = `${route.origin}${path}`;
    const { method, headers, body: bytes } = await signedJsonPost(url, body, { key: this.deps.key, signatureAgent: this.deps.agent, created: Math.floor(this.deps.now() / 1000), ...(demo_test ? { extraComponents: [DEMO_TEST_HEADER] } : {}) }, demo_test ? { [DEMO_TEST_HEADER]: demo_test } : {});
    let response: Response;
    let read: Uint8Array | undefined;
    try {
      signal.throwIfAborted();
      response = await route.fetch(url, { method, headers, body: bytes, redirect: "manual", signal });
      read = await readCapped(response, MAX_REPLY_BYTES);
    } catch {
      return unknown("no answer from the supplier before the connection ended or the deadline passed");
    }
    if (response.status === 200) {
      const jws = read && parseObject(read)?.jws;
      if (typeof jws === "string") return { kind: "quote", jws };
      return denied(read ? "the supplier's answer holds no signed quote" : "the supplier's answer is too large");
    }
    if (response.status < 500) return denied(`the supplier refused with HTTP ${response.status}`);
    // 503 with our own problem type means refused before any work (admission or "not connected").
    const type = read && parseObject(read)?.type;
    if (response.status === 503 && typeof type === "string" && type.startsWith(PROBLEM)) return denied("the supplier is not available");
    return unknown(`the supplier failed with HTTP ${response.status}`);
  }

  openCheckout(supplier: Supplier, lines: readonly { sku: string; quantity: number }[], headers: WriteHeaders, signal: AbortSignal): Promise<CheckoutReply> {
    return this.#ucp(supplier, SESSIONS, { line_items: lines.map((l) => ({ item: { id: l.sku }, quantity: l.quantity })) }, headers, signal);
  }

  async readCheckout(supplier: Supplier, session_id: string, headers: CheckoutHeaders, signal: AbortSignal): Promise<CheckoutReply> {
    if (!SESSION_ID.test(session_id)) return denied("not a session ID; nothing was sent");
    return this.#ucp(supplier, `${SESSIONS}/${session_id}`, null, headers, signal);
  }

  async completeCheckout(supplier: Supplier, session_id: string, body: Record<string, unknown>, headers: WriteHeaders, signal: AbortSignal): Promise<CheckoutReply> {
    if (!SESSION_ID.test(session_id)) return denied("not a session ID; nothing was sent");
    return this.#ucp(supplier, `${SESSIONS}/${session_id}/complete`, body, headers, signal);
  }

  /** One UCP call: a signed POST, or a GET when `body` is null. Sent once. */
  async #ucp(supplier: Supplier, path: string, body: unknown, ids: CheckoutHeaders, signal: AbortSignal): Promise<CheckoutReply> {
    const route = this.#route(supplier.merchant_id, supplier.origin);
    if (!route) return denied("not a supplier this deployment may call; nothing was sent");
    const url = `${route.origin}${path}`;
    const headers: Record<string, string> = { "ucp-agent": `profile="${this.deps.agent}/.well-known/ucp"`, "request-id": ids.request_id };
    if (ids.idempotency_key !== undefined) headers["idempotency-key"] = ids.idempotency_key;
    if (ids.demo_test !== undefined) headers[DEMO_TEST_HEADER] = ids.demo_test;
    const init: RequestInit = body === null
      ? { method: "GET", headers: { accept: "application/json", ...headers } }
      // The signature covers the idempotency key, so it cannot be moved to another operation.
      : await signedJsonPost(url, body, { key: this.deps.key, signatureAgent: this.deps.agent, created: Math.floor(this.deps.now() / 1000), extraComponents: ["idempotency-key", ...(ids.demo_test !== undefined ? [DEMO_TEST_HEADER] : [])] }, headers);
    let status: number;
    let answer: Record<string, unknown> | null;
    try {
      signal.throwIfAborted();
      const response = await route.fetch(url, { ...init, redirect: "manual", signal });
      status = response.status;
      const read = await readCapped(response, MAX_REPLY_BYTES);
      answer = read ? parseObject(read) : null;
    } catch {
      return unknown("no answer from the supplier before the connection ended or the deadline passed");
    }
    if (status === 200 || status === 201) {
      if (typeof answer?.id === "string") return { kind: "checkout", checkout: answer };
      // UCP reports an error it can name with a 200 and messages. Anything else says nothing.
      return Array.isArray(answer?.messages) ? denied("the supplier answered with an error and no checkout") : unknown("the supplier's answer could not be read");
    }
    // 409: this operation may be running at the supplier. 5xx: it may have run.
    if (status === 409 || status >= 500) return unknown(`the supplier failed with HTTP ${status}`);
    return denied(`the supplier refused with HTTP ${status}`);
  }

  async agentFacts(supplier: Supplier): Promise<string | null> {
    const route = this.#route(supplier.merchant_id, supplier.origin);
    if (!route) return null;
    return readSignedFile((signal) => route.fetch(`${route.origin}${AGENTFACTS_PATH}`, { method: "GET", headers: { accept: "application/json" }, redirect: "manual", signal }), this.deps.readAttemptMs);
  }

  async payoutDetails(supplier: Supplier, demo_test?: DemoTest): Promise<PayoutAnswer | null> {
    const route = this.#route(supplier.merchant_id, supplier.origin);
    if (!route) return null;
    const url = `${route.origin}/api/payout-details`;
    let read_id = "";
    const jws = await readSignedFile(async (signal) => {
      // A signed request is good for one use, so each try gets its own, and its own reading ID.
      read_id = crypto.randomUUID();
      const asked = { buyer: { origin: this.deps.agent }, supplier: { merchant_id: supplier.merchant_id, origin: supplier.origin }, read_id };
      const { method, headers, body } = await signedJsonPost(url, asked, { key: this.deps.key, signatureAgent: this.deps.agent, created: Math.floor(this.deps.now() / 1000), ...(demo_test ? { extraComponents: [DEMO_TEST_HEADER] } : {}) }, demo_test ? { [DEMO_TEST_HEADER]: demo_test } : {});
      return route.fetch(url, { method, headers, body, redirect: "manual", signal });
    }, this.deps.readAttemptMs);
    return jws === null ? null : { jws, read_id };
  }

  /** Throws when the key set cannot be read; the caller then trusts no key. */
  async keys(merchant_id: string): Promise<PublicJwk[]> {
    const route = this.#route(merchant_id);
    if (!route) return [];
    if (this.deps.pins) return this.deps.pins[merchant_id] ?? [];
    const cached = this.deps.keyCache.get(route.origin, this.deps.now());
    if (cached) return cached;
    const response = await route.fetch(`${route.origin}/.well-known/jwks.json`, { method: "GET", headers: { accept: "application/jwk-set+json, application/json" }, redirect: "manual", signal: AbortSignal.timeout(KEYS_TIMEOUT_MS) });
    const read = response.status === 200 ? await readCapped(response, MAX_JWKS_BYTES) : undefined;
    const listed = read && parseObject(read)?.keys;
    if (!Array.isArray(listed) || listed.length > MAX_KEYS) throw new Error(`no usable key set from ${merchant_id}`);
    const keys = listed.filter((k: unknown): k is PublicJwk => isRecord(k) && k.kty === "EC" && k.crv === "P-256" && typeof k.kid === "string" && !("d" in k));
    if (keys.length === 0) throw new Error(`no usable key set from ${merchant_id}`);
    this.deps.keyCache.set(route.origin, keys, this.deps.now());
    return keys;
  }
}
