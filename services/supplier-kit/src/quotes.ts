/**
 * Binding quotes (design v3 §2.3 step 4): the supplier answers a quote request with an ES256 JWS
 * over the JCS payload (contracts schemas/signed-quote.json). quote_hash = SHA-256 (base64url) of
 * the compact token. Lines show list prices and the published volume rules; numbers come only
 * from the catalogue. supplier_note is untrusted free text and never a decision input.
 */
import { CONTRACT_VERSION, type QuoteLine, type QuoteRequest, type RequisitionItem, type SignedQuote, type SignedQuotePayload } from "@spendwrit/contracts";
import { b64uDecode, sha256B64u } from "@spendwrit/mandates";
import { checkoutUnitPrice, findSku, matchItem } from "./catalogue.js";
import { C_SUBSTITUTE_SKU, type SupplierConfig } from "./configs.js";
import { signCompactJcs, type SupplierSigner } from "./keys.js";
import { INJECTION_NOTE, type Misbehaviour } from "./misbehaviour.js";

export const QUOTE_TYP = "spendwrit-quote+jws";

const ID = /^[a-z]{2,8}_[A-Za-z0-9_-]{4,64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const LINE_ID = /^L[0-9]{1,3}$/;

export class QuoteRequestError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function need(condition: boolean, message: string): asserts condition {
  if (!condition) throw new QuoteRequestError(message);
}

/**
 * Check a quote request body (schemas/quote-request.json `body`) addressed to this supplier.
 * RFC 9421 (Web Bot Auth) admission runs before this; see admission.ts.
 */
export function parseQuoteRequest(raw: unknown, config: SupplierConfig): QuoteRequest["body"] {
  need(isRecord(raw), "quote request body must be an object");
  const b = raw;
  need(typeof b.quote_request_id === "string" && ID.test(b.quote_request_id), "quote_request_id is malformed");
  need(typeof b.request_id === "string" && UUID_V4.test(b.request_id), "request_id must be a UUID v4");
  need(typeof b.requisition_id === "string" && ID.test(b.requisition_id), "requisition_id is malformed");
  need(isRecord(b.buyer) && typeof b.buyer.org_id === "string" && typeof b.buyer.origin === "string", "buyer is malformed");
  need(isRecord(b.supplier), "supplier is missing");
  need(b.supplier.merchant_id === config.supplier.merchant_id && b.supplier.origin === config.supplier.origin, "quote request is addressed to another supplier");
  need(b.currency === config.currency, `this supplier quotes in ${config.currency} only`);
  need(typeof b.need_by === "string" && DATE.test(b.need_by), "need_by must be YYYY-MM-DD");
  need(typeof b.reply_by === "string" && TIMESTAMP.test(b.reply_by), "reply_by must be an RFC 3339 UTC timestamp");
  need(b.contract_version === CONTRACT_VERSION, `contract_version must be ${CONTRACT_VERSION}`);
  need(Array.isArray(b.items) && b.items.length >= 1 && b.items.length <= 50, "items must hold 1 to 50 lines");
  for (const item of b.items as unknown[]) {
    need(isRecord(item), "item is malformed");
    need(typeof item.line_id === "string" && LINE_ID.test(item.line_id), "item line_id is malformed");
    need(typeof item.description === "string" && item.description.length > 0 && item.description.length <= 500, "item description is malformed");
    need(typeof item.quantity === "number" && Number.isSafeInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 10000, "item quantity must be an integer from 1 to 10000");
    need(Array.isArray(item.requirements) && item.requirements.every((r) => typeof r === "string"), "item requirements must be strings");
    need(item.sku === undefined || typeof item.sku === "string", "item sku must be a string");
  }
  return b as unknown as QuoteRequest["body"];
}

export interface QuoteContext {
  config: SupplierConfig;
  signer: SupplierSigner;
  misbehaviour: Misbehaviour;
  /** Unix seconds. */
  now: number;
  newId: (prefix: string) => string;
}

const iso = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

function isChairRequest(item: RequisitionItem): boolean {
  return /(^|[^a-z])chairs?([^a-z]|$)/.test(item.description.toLowerCase());
}

/** Build and sign a quote. Lines the supplier cannot match are left out; none at all → error. */
export async function buildSignedQuote(body: QuoteRequest["body"], ctx: QuoteContext): Promise<SignedQuote> {
  const { config } = ctx;
  const lines: QuoteLine[] = [];
  for (const item of body.items) {
    let match = matchItem(config, item);
    // Misbehaviour (Supplier C): wrong item. A non-ergonomic chair is quoted for a chair request.
    if (ctx.misbehaviour.has("quote_substitute") && isChairRequest(item)) match = findSku(config, C_SUBSTITUTE_SKU);
    if (!match) continue;
    const lineTotal = match.unit_amount_minor * item.quantity;
    if (!Number.isSafeInteger(lineTotal)) throw new QuoteRequestError("line total overflow");
    lines.push({
      line_id: `Q${lines.length + 1}`,
      requisition_line_id: item.line_id,
      sku: match.sku,
      title: match.title,
      attributes: [...match.attributes],
      quantity: item.quantity,
      unit_amount: { amount_minor: match.unit_amount_minor, currency: config.currency },
      line_total: { amount_minor: lineTotal, currency: config.currency }
    });
  }
  if (lines.length === 0) throw new QuoteRequestError("this supplier stocks none of the requested items");
  const subtotal = lines.reduce((sum, l) => sum + l.line_total.amount_minor, 0);
  const money = (amount_minor: number) => ({ amount_minor, currency: config.currency });
  const payload: SignedQuotePayload = {
    quote_id: ctx.newId("quo"),
    quote_request_id: body.quote_request_id,
    request_id: body.request_id,
    supplier: { ...config.supplier },
    lines,
    totals: { subtotal: money(subtotal), shipping: money(0), tax: money(0), total: money(subtotal) },
    ...(config.volume_rules.length > 0 ? { volume_rules: config.volume_rules.map((r) => ({ ...r })) } : {}),
    // Misbehaviour (Supplier C): prompt injection in back-end free text (J5 must quarantine it).
    ...(ctx.misbehaviour.has("send_injection_note") ? { supplier_note: INJECTION_NOTE } : config.quote_note ? { supplier_note: config.quote_note } : {}),
    valid_until: iso(ctx.now + config.quote_valid_seconds),
    delivery_by: iso(ctx.now + config.lead_time_days * 86_400).slice(0, 10),
    iat: ctx.now,
    contract_version: CONTRACT_VERSION,
    synthetic: true
  };
  return signQuote(payload, ctx.signer);
}

async function signQuote(payload: SignedQuotePayload, signer: SupplierSigner): Promise<SignedQuote> {
  const protected_header = { alg: "ES256", kid: signer.kid, typ: QUOTE_TYP } as const;
  const jws = await signCompactJcs(protected_header, payload, signer.privateKey);
  return { protected_header, payload, jws, quote_hash: await sha256B64u(jws), synthetic: true };
}

// ---------------------------------------------------------------- the one counter-offer round

/**
 * POST /api/quotes/counter: the buyer invokes a volume rule this supplier published in a quote it
 * signed (design v3 §2.3 step 5). The quote itself is sent back, so nothing about it is stored or
 * taken on trust: only a token this supplier's own key signed is countered.
 */
export interface CounterOfferBody {
  buyer: { origin: string };
  supplier: { merchant_id: string; origin: string };
  quote_request_id: string;
  request_id: string;
  /** The compact JWS from POST /api/quotes. */
  quote: string;
  rule: { min_quantity: number; discount_bp: number };
  /** The unit prices the buyer asks for, one per quote line. */
  lines: { line_id: string; unit_amount_minor: number }[];
  contract_version: string;
}

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function parseCounterOffer(raw: unknown, config: SupplierConfig): CounterOfferBody {
  need(isRecord(raw), "counter-offer body must be an object");
  const b = raw;
  need(isRecord(b.buyer) && typeof b.buyer.origin === "string", "buyer is malformed");
  need(isRecord(b.supplier) && b.supplier.merchant_id === config.supplier.merchant_id && b.supplier.origin === config.supplier.origin, "counter-offer is addressed to another supplier");
  need(typeof b.quote_request_id === "string" && ID.test(b.quote_request_id), "quote_request_id is malformed");
  need(typeof b.request_id === "string" && UUID_V4.test(b.request_id), "request_id must be a UUID v4");
  need(typeof b.quote === "string" && COMPACT_JWS.test(b.quote), "quote must be a compact JWS");
  need(isRecord(b.rule) && Number.isSafeInteger(b.rule.min_quantity) && Number.isSafeInteger(b.rule.discount_bp), "rule is malformed");
  need(Array.isArray(b.lines) && b.lines.length >= 1 && b.lines.length <= 50, "lines must hold 1 to 50 lines");
  for (const line of b.lines as unknown[]) need(isRecord(line) && typeof line.line_id === "string" && Number.isSafeInteger(line.unit_amount_minor), "line is malformed");
  need(b.contract_version === CONTRACT_VERSION, `contract_version must be ${CONTRACT_VERSION}`);
  return b as unknown as CounterOfferBody;
}

/** The payload of a quote this supplier signed; anything else is refused. */
async function ownQuote(jws: string, signer: SupplierSigner): Promise<SignedQuotePayload> {
  const [h, p, s] = jws.split(".") as [string, string, string];
  const refuse = () => new QuoteRequestError("quote was not signed by this supplier");
  let header: Record<string, unknown>;
  let valid: boolean;
  try {
    header = JSON.parse(new TextDecoder().decode(b64uDecode(h))) as Record<string, unknown>;
    const { kty, crv, x, y } = signer.publicJwk;
    const key = await crypto.subtle.importKey("jwk", { kty, crv, x, y } as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(b64uDecode(s)), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    throw refuse();
  }
  // The typ matters: the same key also signs UCP checkouts, which are not quotes.
  if (!valid || header.alg !== "ES256" || header.kid !== signer.kid || header.typ !== QUOTE_TYP) throw refuse();
  return JSON.parse(new TextDecoder().decode(b64uDecode(p))) as SignedQuotePayload;
}

/**
 * Accept the counter by signing a revised quote, or refuse it. The revised unit prices are the ones
 * this supplier's checkout charges (checkoutUnitPrice); an offer below them is refused.
 */
export async function counterSignedQuote(body: CounterOfferBody, ctx: QuoteContext): Promise<SignedQuote> {
  const { config } = ctx;
  const original = await ownQuote(body.quote, ctx.signer);
  need(original.quote_request_id === body.quote_request_id && original.request_id === body.request_id, "quote belongs to another request");
  need(Date.parse(original.valid_until) > ctx.now * 1000, "quote has expired");
  need((original.volume_rules ?? []).some((r) => r.min_quantity === body.rule.min_quantity && r.discount_bp === body.rule.discount_bp), "the quote publishes no such volume rule");
  need(body.lines.length === original.lines.length, "the counter-offer must cover the quote's lines");
  const lines = original.lines.map((line, i): QuoteLine => {
    const asked = body.lines[i]!;
    const item = findSku(config, line.sku);
    need(asked.line_id === line.line_id && item !== undefined, "the counter-offer must cover the quote's lines");
    const unit = checkoutUnitPrice(config, item, line.quantity);
    need(asked.unit_amount_minor >= unit, "the counter-offer is below this supplier's published price");
    return { ...line, unit_amount: { ...line.unit_amount, amount_minor: unit }, line_total: { ...line.line_total, amount_minor: unit * line.quantity } };
  });
  const subtotal = lines.reduce((sum, l) => sum + l.line_total.amount_minor, 0);
  const { shipping, tax } = original.totals;
  const money = (amount_minor: number) => ({ amount_minor, currency: config.currency });
  return signQuote({ ...original, quote_id: ctx.newId("quo"), lines, totals: { subtotal: money(subtotal), shipping, tax, total: money(subtotal + shipping.amount_minor + tax.amount_minor) }, iat: ctx.now }, ctx.signer);
}
