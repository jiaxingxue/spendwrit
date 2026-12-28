/**
 * Supplier seam. The authority asks each named supplier for a binding quote (contracts
 * quote-request.json body) and may make one counter-offer. Replies are compact JWS strings the
 * authority verifies itself (quotes.ts); nothing a supplier says is trusted before that.
 *
 * Two clients: HttpSupplierClient (http-suppliers.ts) calls the real Supplier Kit origins;
 * the in-process fixture suppliers below exist only outside production.
 */
import { CONTRACT_VERSION, type CurrencyCode, type Id, type PublicJwk, type QuoteLine, type QuoteRequest, type SignedQuotePayload, type Supplier, type VolumeRule } from "@spendwrit/contracts";
import { base64url } from "./ids.js";
import type { DemoTest } from "./demo-tests.js";
import type { PayoutAnswer } from "./payout.js";
import type { SignedType } from "./supplier-files.js";
import type { SupplierId } from "./validate.js";

export const SUPPLIER_DIRECTORY: Record<SupplierId, Supplier> = {
  "spendwrit-supplier-a": { merchant_id: "spendwrit-supplier-a", name: "Supplier A Office Furniture (synthetic)", origin: "https://spendwrit-supplier-a.pages.dev" },
  "spendwrit-supplier-b": { merchant_id: "spendwrit-supplier-b", name: "Supplier B IT Equipment (synthetic)", origin: "https://spendwrit-supplier-b.pages.dev" },
  "spendwrit-supplier-c": { merchant_id: "spendwrit-supplier-c", name: "Supplier C General Supplies (synthetic)", origin: "https://spendwrit-supplier-c.pages.dev" }
};

export type QuoteRequestBody = QuoteRequest["body"];

/** What a supplier call produced. `unknown` = no answer we can rely on (timeout, dropped connection). */
export type SupplierReply = { kind: "quote"; jws: string } | { kind: "denied"; detail: string } | { kind: "unknown"; detail: string };

export interface CounterOffer {
  quote_request_id: Id;
  request_id: string;
  quote_id: Id;
  quote_hash: string;
  /** The signed quote being countered, as received. */
  quote_jws: string;
  rule: VolumeRule;
  /** The lines at the countered prices the authority will accept. */
  lines: QuoteLine[];
}

export interface PayoutClient {
  /**
   * Where the supplier wants to be paid, signed for this one reading (not verified; payout.ts), or
   * null when it can't be read after a second try. Moves nothing, so it may be asked again.
   */
  payoutDetails(supplier: Supplier, demo_test?: DemoTest): Promise<PayoutAnswer | null>;
}

export interface SupplierClient extends PayoutClient {
  /** Must resolve (never throw) and honour the signal; the caller treats a throw as `unknown`. */
  requestQuote(supplier: Supplier, body: QuoteRequestBody, signal: AbortSignal, demo_test?: DemoTest): Promise<SupplierReply>;
  counterOffer(supplier: Supplier, offer: CounterOffer, signal: AbortSignal): Promise<SupplierReply>;
  /** The supplier's signed AgentFacts (compact JWS, not verified), or null when they can't be read after a second try. */
  agentFacts(supplier: Supplier): Promise<string | null>;
  /** The supplier's public keys (ES256) for everything it signs: fixed in production (supplier-keys.ts). */
  keys(merchant_id: string): Promise<PublicJwk[]>;
}

/** `request_id` is the quote round's, the only request ID a supplier ever sees. */
export interface CheckoutHeaders {
  request_id: string;
  idempotency_key?: string;
  /** Set only when completing the checkout of a purchase its visitor made a test (demo-tests.ts). */
  demo_test?: DemoTest;
}

export type WriteHeaders = CheckoutHeaders & { idempotency_key: string };

/** `checkout` is what the supplier sent, not verified. `unknown` = it may have acted; never send again. */
export type CheckoutReply = { kind: "checkout"; checkout: Record<string, unknown> } | { kind: "denied"; detail: string } | { kind: "unknown"; detail: string };

/** UCP checkout at a supplier. Every call must resolve (never throw) and honour the signal. */
export interface CheckoutClient extends PayoutClient {
  openCheckout(supplier: Supplier, lines: readonly { sku: string; quantity: number }[], headers: WriteHeaders, signal: AbortSignal): Promise<CheckoutReply>;
  readCheckout(supplier: Supplier, session_id: string, headers: CheckoutHeaders, signal: AbortSignal): Promise<CheckoutReply>;
  completeCheckout(supplier: Supplier, session_id: string, body: Record<string, unknown>, headers: WriteHeaders, signal: AbortSignal): Promise<CheckoutReply>;
  keys(merchant_id: string): Promise<PublicJwk[]>;
}

// ---------------------------------------------------------------- fixture suppliers (local and preview only)

type Fault = "timeout" | "deny" | "bad_signature" | "overcharge_counter" | "no_agentfacts" | "bad_agentfacts" | "no_payout" | "bad_payout" | "changed_payout";

interface FixtureSupplierConfig {
  unit_minor: number;
  sku_prefix: string;
  volume_rules?: VolumeRule[];
  shipping_minor: number;
  note?: string;
}

const FIXTURE_CATALOGUE: Record<SupplierId, FixtureSupplierConfig> = {
  "spendwrit-supplier-a": { unit_minor: 24900, sku_prefix: "A-ITEM", volume_rules: [{ min_quantity: 20, discount_bp: 400 }], shipping_minor: 0, note: "Assembled delivery available. Synthetic catalogue." },
  "spendwrit-supplier-b": { unit_minor: 26200, sku_prefix: "B-ITEM", shipping_minor: 0 },
  "spendwrit-supplier-c": { unit_minor: 27100, sku_prefix: "C-ITEM", shipping_minor: 0 }
};

function encodeJson(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

/**
 * Three synthetic suppliers that sign real ES256 quotes with throwaway keys made in memory (per
 * isolate, never stored or exported). `faults` lets tests make one supplier time out, refuse, sign
 * badly or ignore the counter. Refused in production by the Worker entry.
 */
export class FixtureSupplierClient implements SupplierClient {
  readonly #keys = new Map<string, Promise<{ privateKey: CryptoKey; jwk: PublicJwk }>>();
  readonly calls: { merchant_id: string; kind: "quote" | "counter" }[] = [];
  /** For tests: a supplier's note in place of its own, by merchant ID. */
  readonly notes: Partial<Record<string, string>> = {};

  constructor(
    private readonly now: () => number,
    private readonly faults: Partial<Record<string, Fault>> = {}
  ) {}

  /** Parses `spendwrit-supplier-c:timeout,spendwrit-supplier-b:deny`. Unknown entries are ignored. */
  static parseFaults(text: string | undefined): Partial<Record<string, Fault>> {
    const faults: Partial<Record<string, Fault>> = {};
    for (const part of (text ?? "").split(",")) {
      const [id, fault] = part.trim().split(":");
      if (id && (fault === "timeout" || fault === "deny" || fault === "bad_signature" || fault === "overcharge_counter" || fault === "no_agentfacts" || fault === "bad_agentfacts" || fault === "no_payout" || fault === "bad_payout" || fault === "changed_payout")) {
        faults[id] = fault;
      }
    }
    return faults;
  }

  #key(merchant_id: string) {
    let entry = this.#keys.get(merchant_id);
    if (!entry) {
      entry = (async () => {
        const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
        const full = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string; y: string };
        const jwk: PublicJwk = { kty: "EC", crv: "P-256", x: full.x, y: full.y, alg: "ES256", use: "sig", kid: `${merchant_id}-fixture` };
        return { privateKey: pair.privateKey, jwk };
      })();
      this.#keys.set(merchant_id, entry);
    }
    return entry;
  }

  async keys(merchant_id: string): Promise<PublicJwk[]> {
    return [(await this.#key(merchant_id)).jwk];
  }

  async agentFacts(supplier: Supplier): Promise<string | null> {
    const fault = this.faults[supplier.merchant_id];
    if (fault === "no_agentfacts") return null;
    const iat = Math.floor(this.now() / 1000);
    const facts = { id: supplier.merchant_id, label: supplier.name, provider: { name: supplier.name, url: supplier.origin }, endpoints: { static: [`${supplier.origin}/api/quotes`] }, iat, exp: iat + 86_400, synthetic: true };
    return this.#sign(supplier.merchant_id, facts, fault === "bad_agentfacts", "spendwrit-agentfacts+jws");
  }

  async payoutDetails(supplier: Supplier, demo_test?: DemoTest): Promise<PayoutAnswer | null> {
    const fault = this.faults[supplier.merchant_id];
    if (fault === "no_payout") return null;
    const letter = supplier.merchant_id.slice(-1).toUpperCase();
    const account_ref = fault === "changed_payout" || demo_test === "payout_change" ? `SYNTHETIC-PAYOUT-${letter}-CHANGED-9999` : `SYNTHETIC-PAYOUT-${letter}-0001`;
    const read_id = crypto.randomUUID();
    const payout = { merchant_id: supplier.merchant_id, account_ref, changed_at: "2026-12-01T00:00:00Z", read_id, iat: Math.floor(this.now() / 1000), contract_version: CONTRACT_VERSION, synthetic: true };
    return { jws: await this.#sign(supplier.merchant_id, payout, fault === "bad_payout", "spendwrit-payout+jws"), read_id };
  }

  async #sign(merchant_id: string, payload: object, corrupt: boolean, typ: SignedType = "spendwrit-quote+jws"): Promise<string> {
    const { privateKey, jwk } = await this.#key(merchant_id);
    const signingInput = `${encodeJson({ alg: "ES256", kid: jwk.kid, typ })}.${encodeJson(payload)}`;
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(signingInput)));
    if (corrupt) {
      signature[0] = signature[0]! ^ 0xff;
    }
    return `${signingInput}.${base64url(signature)}`;
  }

  async #hang(signal: AbortSignal): Promise<SupplierReply> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { kind: "unknown", detail: "supplier did not answer before the deadline" };
  }

  async requestQuote(supplier: Supplier, body: QuoteRequestBody, signal: AbortSignal): Promise<SupplierReply> {
    this.calls.push({ merchant_id: supplier.merchant_id, kind: "quote" });
    const fault = this.faults[supplier.merchant_id];
    if (fault === "timeout") return this.#hang(signal);
    if (fault === "deny") return { kind: "denied", detail: "fixture supplier refused the request" };
    const config = FIXTURE_CATALOGUE[supplier.merchant_id as SupplierId];
    if (!config) return { kind: "denied", detail: "unknown fixture supplier" };
    const currency: CurrencyCode = body.currency;
    const lines: QuoteLine[] = body.items.map((item, index) => ({
      line_id: `Q${index + 1}`,
      requisition_line_id: item.line_id,
      sku: `${config.sku_prefix}-${item.line_id}`,
      title: `${item.description.slice(0, 120)} (${supplier.name})`,
      attributes: [...item.requirements],
      quantity: item.quantity,
      unit_amount: { amount_minor: config.unit_minor, currency },
      line_total: { amount_minor: config.unit_minor * item.quantity, currency }
    }));
    const now = this.now();
    const payload = this.#payload(supplier, body, `quo_${supplier.merchant_id.slice(-1)}_${body.quote_request_id.slice(4)}`, lines, config, now);
    return { kind: "quote", jws: await this.#sign(supplier.merchant_id, payload, fault === "bad_signature") };
  }

  async counterOffer(supplier: Supplier, offer: CounterOffer, signal: AbortSignal): Promise<SupplierReply> {
    this.calls.push({ merchant_id: supplier.merchant_id, kind: "counter" });
    const fault = this.faults[supplier.merchant_id];
    if (fault === "timeout") return this.#hang(signal);
    const config = FIXTURE_CATALOGUE[supplier.merchant_id as SupplierId];
    if (!config) return { kind: "denied", detail: "unknown fixture supplier" };
    const lines = fault === "overcharge_counter" ? offer.lines.map((l) => ({ ...l, unit_amount: { ...l.unit_amount, amount_minor: l.unit_amount.amount_minor + 1 }, line_total: { ...l.line_total, amount_minor: (l.unit_amount.amount_minor + 1) * l.quantity } })) : offer.lines;
    const body = { quote_request_id: offer.quote_request_id, request_id: offer.request_id } as QuoteRequestBody;
    const payload = this.#payload(supplier, body, `${offer.quote_id}_r1`.slice(0, 68), lines, config, this.now());
    return { kind: "quote", jws: await this.#sign(supplier.merchant_id, payload, false) };
  }

  #payload(supplier: Supplier, body: Pick<QuoteRequestBody, "quote_request_id" | "request_id">, quote_id: string, lines: QuoteLine[], config: FixtureSupplierConfig, now: number): SignedQuotePayload {
    const currency = lines[0]!.unit_amount.currency;
    const subtotal = lines.reduce((sum, l) => sum + l.line_total.amount_minor, 0);
    const payload: SignedQuotePayload = {
      quote_id,
      quote_request_id: body.quote_request_id,
      request_id: body.request_id,
      supplier,
      lines,
      totals: {
        subtotal: { amount_minor: subtotal, currency },
        shipping: { amount_minor: config.shipping_minor, currency },
        tax: { amount_minor: 0, currency },
        total: { amount_minor: subtotal + config.shipping_minor, currency }
      },
      valid_until: new Date(now + 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      delivery_by: new Date(now + 14 * 86_400_000).toISOString().slice(0, 10),
      iat: Math.floor(now / 1000),
      contract_version: CONTRACT_VERSION,
      synthetic: true
    };
    if (config.volume_rules) payload.volume_rules = config.volume_rules;
    const note = this.notes[supplier.merchant_id] ?? config.note;
    if (note) payload.supplier_note = note;
    return payload;
  }
}
