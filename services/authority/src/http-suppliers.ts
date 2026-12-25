/**
 * The real supplier client: HTTPS to the three Supplier Kit origins.
 *
 *   POST <origin>/api/quotes            contracts quote-request.json `body`, as its JCS bytes
 *   POST <origin>/api/quotes/counter    the one counter-offer (services/supplier-kit/src/quotes.ts)
 *   GET  <origin>/.well-known/jwks.json the supplier's quote-signing keys
 *
 * Every POST is signed (RFC 9421, Web Bot Auth) with the buyer's Ed25519 key. The signature says who
 * asks; it does not make the reply trustworthy: quotes.ts verifies every quote.
 *
 * - Only the fixed routes passed in are ever called: the supplier must match one by merchant ID and
 *   origin. Redirects are not followed.
 * - Each POST is sent once. If it may have been received but gave no clear answer (timeout, dropped
 *   connection, 5xx), the reply is `unknown`, and nothing here or above sends it again.
 * - Replies are read up to a size limit.
 */
import type { HttpsOrigin, PublicJwk, Supplier } from "@spendwrit/contracts";
import { CONTRACT_VERSION } from "@spendwrit/contracts";
import { readCapped, signedJsonPost, type WebBotAuthKey } from "@spendwrit/supplier-kit/web-bot-auth";
import type { CounterOffer, QuoteRequestBody, SupplierClient, SupplierReply } from "./suppliers.js";

/** A signed quote holds its payload twice (JSON and JWS), at most 50 lines. */
export const MAX_REPLY_BYTES = 256 * 1024;
export const MAX_JWKS_BYTES = 64 * 1024;
const MAX_KEYS = 16;
const KEYS_TTL_MS = 5 * 60_000;
const KEYS_TIMEOUT_MS = 5000;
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
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const denied = (detail: string): SupplierReply => ({ kind: "denied", detail });
const unknown = (detail: string): SupplierReply => ({ kind: "unknown", detail });

function parseObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export class HttpSupplierClient implements SupplierClient {
  constructor(private readonly deps: HttpSupplierDeps) {}

  #route(merchant_id: string, origin?: string): SupplierRoute | undefined {
    return this.deps.routes.find((r) => r.supplier.merchant_id === merchant_id && (origin === undefined || r.supplier.origin === origin));
  }

  requestQuote(supplier: Supplier, body: QuoteRequestBody, signal: AbortSignal): Promise<SupplierReply> {
    return this.#post(supplier, "/api/quotes", body, signal);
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

  async #post(supplier: Supplier, path: string, body: unknown, signal: AbortSignal): Promise<SupplierReply> {
    const route = this.#route(supplier.merchant_id, supplier.origin);
    if (!route) return denied("not a supplier this deployment may call; nothing was sent");
    const url = `${route.origin}${path}`;
    const { method, headers, body: bytes } = await signedJsonPost(url, body, { key: this.deps.key, signatureAgent: this.deps.agent, created: Math.floor(this.deps.now() / 1000) });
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

  /** Throws when the key set cannot be read; the caller then trusts no key. */
  async keys(merchant_id: string): Promise<PublicJwk[]> {
    const route = this.#route(merchant_id);
    if (!route) return [];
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
