/**
 * Quote intake: verify a supplier's signed quote (contracts schemas/signed-quote.json) and compute
 * the one deterministic counter-offer (design §2.3 step 5). Only signed payload fields decide;
 * supplier_note is untrusted text that J5 screens and nothing else reads.
 *
 * Signature: compact JWS, ES256 pinned by configuration (never read from the token). The header must
 * be exactly { alg: "ES256", kid, typ: "spendwrit-quote+jws" }: any jku, jwk, x5u, x5c or crit is
 * refused. The key comes only from that supplier's pinned key set, by kid.
 * quote_hash = SHA-256 (base64url) of the compact token's ASCII bytes.
 */
import { CONTRACT_VERSION, CURRENCY_EXPONENTS, type CurrencyCode, type Money, type PublicJwk, type QuoteLine, type ReasonCode, type ReceiptCheck, type Requisition, type SignedQuotePayload, type Totals, type VolumeRule } from "@spendwrit/contracts";
import { jcs } from "@spendwrit/policy-guard";
import { ID_PATTERN, MERCHANT_ID_PATTERN, REQUEST_ID_PATTERN, SKU_PATTERN } from "./ids.js";
import { decodeSegment, parseJsonObject, sha256b64uOf, verifyCompact } from "./supplier-files.js";
import { isIsoDate } from "./validate.js";

export interface QuoteExpectation {
  quote_request_id: string;
  request_id: string;
  merchant_id: string;
  /** The registered name: the approver sees it, so the supplier may not sign another. */
  name: string;
  origin: string;
  currency: CurrencyCode;
  items: Requisition["items"];
  /** Evaluation time (ms since epoch): the quote must still be valid. */
  now_ms: number;
}

export type QuoteVerdict =
  | { ok: true; payload: SignedQuotePayload; quote_hash: string; kid: string; checks: ReceiptCheck[] }
  | { ok: false; reason_code: ReasonCode; detail: string; quote_hash: string | null; checks: ReceiptCheck[] };

function isMoney(value: unknown, currency: CurrencyCode): value is Money {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const m = value as Record<string, unknown>;
  const keys = Object.keys(m);
  return keys.every((k) => k === "amount_minor" || k === "currency" || k === "exponent") && Number.isSafeInteger(m.amount_minor) && (m.amount_minor as number) >= 0 && m.currency === currency && (m.exponent === undefined || m.exponent === CURRENCY_EXPONENTS[currency]);
}

/**
 * Supplier text an approver may read: well-formed, with no control, bidirectional or invisible
 * characters that could make it display as something else.
 */
const MISLEADING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\u2800\ufff9-\ufffb]/u;
const LONE_SURROGATE = /\p{Cs}/u;
const isString = (v: unknown, max: number): v is string => typeof v === "string" && v.length >= 1 && v.length <= max && !MISLEADING.test(v);

/** Structural and arithmetic checks on the payload. Returns a detail string on the first problem. */
function checkPayload(p: Record<string, unknown>, x: QuoteExpectation): string | null {
  const allowed = ["quote_id", "quote_request_id", "request_id", "supplier", "lines", "totals", "volume_rules", "valid_until", "delivery_by", "supplier_note", "iat", "contract_version", "synthetic"];
  const extra = Object.keys(p).find((k) => !allowed.includes(k));
  if (extra !== undefined) {
    return "payload has an unexpected member";
  }
  if (typeof p.quote_id !== "string" || !ID_PATTERN.test(p.quote_id)) return "quote_id";
  if (p.quote_request_id !== x.quote_request_id) return "quote_request_id does not match the request sent";
  if (typeof p.request_id !== "string" || !REQUEST_ID_PATTERN.test(p.request_id) || p.request_id !== x.request_id) return "request_id does not match the request sent";
  const s = p.supplier as Record<string, unknown> | null;
  if (typeof s !== "object" || s === null || Object.keys(s).some((k) => !["merchant_id", "name", "origin"].includes(k))) return "supplier";
  if (typeof s.merchant_id !== "string" || !MERCHANT_ID_PATTERN.test(s.merchant_id) || s.merchant_id !== x.merchant_id) return "supplier.merchant_id is not the supplier asked";
  if (s.origin !== x.origin || s.name !== x.name) return "supplier origin or name is not the registered one";
  if (p.contract_version !== CONTRACT_VERSION || p.synthetic !== true) return "contract_version or synthetic";
  if (!Number.isSafeInteger(p.iat)) return "iat";
  if (!isIsoDate(p.delivery_by)) return "delivery_by";
  if (typeof p.valid_until !== "string" || !/Z$/.test(p.valid_until) || Number.isNaN(Date.parse(p.valid_until))) return "valid_until";
  if (p.supplier_note !== undefined && (typeof p.supplier_note !== "string" || p.supplier_note.length > 1000 || LONE_SURROGATE.test(p.supplier_note))) return "supplier_note";
  if (p.volume_rules !== undefined) {
    const rules = p.volume_rules;
    if (!Array.isArray(rules) || rules.length > 5) return "volume_rules";
    for (const r of rules as Record<string, unknown>[]) {
      if (typeof r !== "object" || r === null || Object.keys(r).some((k) => k !== "min_quantity" && k !== "discount_bp")) return "volume_rules";
      if (!Number.isSafeInteger(r.min_quantity) || (r.min_quantity as number) < 1 || !Number.isSafeInteger(r.discount_bp) || (r.discount_bp as number) < 1 || (r.discount_bp as number) > 5000) return "volume_rules";
    }
  }
  const lines = p.lines;
  if (!Array.isArray(lines) || lines.length < 1) return "lines";
  const seenLineIds = new Set<string>();
  const covered = new Map<string, number>();
  let subtotal = 0;
  for (const raw of lines as Record<string, unknown>[]) {
    if (typeof raw !== "object" || raw === null) return "line";
    const lineAllowed = ["line_id", "requisition_line_id", "sku", "title", "attributes", "quantity", "unit_amount", "line_total"];
    if (Object.keys(raw).some((k) => !lineAllowed.includes(k))) return "line has an unexpected member";
    if (typeof raw.line_id !== "string" || !/^Q[0-9]{1,3}$/.test(raw.line_id) || seenLineIds.has(raw.line_id)) return "line_id";
    seenLineIds.add(raw.line_id);
    if (typeof raw.requisition_line_id !== "string" || !/^L[0-9]{1,3}$/.test(raw.requisition_line_id)) return "requisition_line_id";
    if (typeof raw.sku !== "string" || !SKU_PATTERN.test(raw.sku) || !isString(raw.title, 160)) return "sku or title";
    if (raw.attributes !== undefined && (!Array.isArray(raw.attributes) || raw.attributes.length > 20 || !raw.attributes.every((a) => isString(a, 80)))) return "attributes";
    if (!Number.isSafeInteger(raw.quantity) || (raw.quantity as number) < 1 || (raw.quantity as number) > 10000) return "quantity";
    if (!isMoney(raw.unit_amount, x.currency) || !isMoney(raw.line_total, x.currency)) return "line money (integer minor units in the requisition currency)";
    if (raw.unit_amount.amount_minor * (raw.quantity as number) !== raw.line_total.amount_minor) return "line_total is not unit_amount × quantity";
    covered.set(raw.requisition_line_id, (covered.get(raw.requisition_line_id) ?? 0) + (raw.quantity as number));
    subtotal += raw.line_total.amount_minor;
  }
  for (const item of x.items) {
    if (covered.get(item.line_id) !== item.quantity) return `requisition line ${item.line_id} is not quoted at the requested quantity`;
  }
  if (covered.size !== x.items.length) return "quote covers a line the requisition does not have";
  const t = p.totals as Record<string, unknown> | null;
  if (typeof t !== "object" || t === null || Object.keys(t).some((k) => !["subtotal", "shipping", "tax", "total"].includes(k))) return "totals";
  if (!isMoney(t.subtotal, x.currency) || !isMoney(t.shipping, x.currency) || !isMoney(t.tax, x.currency) || !isMoney(t.total, x.currency)) return "totals money";
  if (t.subtotal.amount_minor !== subtotal) return "subtotal is not the sum of the lines";
  if (t.total.amount_minor !== t.subtotal.amount_minor + t.shipping.amount_minor + t.tax.amount_minor) return "total is not subtotal + shipping + tax";
  if (!Number.isSafeInteger(t.total.amount_minor)) return "total overflow";
  return null;
}

/** Verify one compact JWS against the supplier's pinned keys and what was asked. */
export async function verifySignedQuote(jws: unknown, keys: readonly PublicJwk[], x: QuoteExpectation): Promise<QuoteVerdict> {
  const checks: ReceiptCheck[] = [];
  const fail = (reason_code: ReasonCode, check: string, detail: string, quote_hash: string | null): QuoteVerdict => {
    checks.push({ check, result: "fail", reason_code });
    return { ok: false, reason_code, detail, quote_hash, checks };
  };
  const signed = await verifyCompact(jws, "spendwrit-quote+jws", keys);
  if (!signed.ok) {
    return fail("QUOTE_SIGNATURE_INVALID", `quote.${signed.at}`, signed.detail, signed.at === "format" ? null : await sha256b64uOf(jws as string));
  }
  const quote_hash = await sha256b64uOf(jws as string);
  checks.push({ check: "quote.signature", result: "pass" });
  const payload = parseJsonObject(signed.payload);
  if (!payload) {
    return fail("QUOTE_SIGNATURE_INVALID", "quote.payload", "payload is not a JSON object", quote_hash);
  }
  const problem = checkPayload(payload, x);
  if (problem !== null) {
    // No dedicated catalogue code for a malformed signed quote yet (proposal P3: QUOTE_INVALID).
    return fail("QUOTE_SIGNATURE_INVALID", "quote.payload", problem, quote_hash);
  }
  checks.push({ check: "quote.payload", result: "pass" });
  if (Date.parse(payload.valid_until as string) <= x.now_ms) {
    return fail("QUOTE_EXPIRED", "quote.valid_until", "quote expired", quote_hash);
  }
  checks.push({ check: "quote.valid_until", result: "pass" });
  return { ok: true, payload: payload as unknown as SignedQuotePayload, quote_hash, kid: signed.kid, checks };
}

/** The delivery date in a stored quote, for display. Only for a quote that verifySignedQuote accepted. */
export function signedDeliveryDate(jws: string): string | null {
  const bytes = decodeSegment(jws.split(".")[1] ?? "");
  const date = (bytes && parseJsonObject(bytes))?.delivery_by;
  return isIsoDate(date) ? (date as string) : null;
}

/** When a stored quote ends. Only for a quote that verifySignedQuote accepted. */
export function signedValidUntil(jws: string): string | null {
  const bytes = decodeSegment(jws.split(".")[1] ?? "");
  const until = (bytes && parseJsonObject(bytes))?.valid_until;
  return typeof until === "string" && !Number.isNaN(Date.parse(until)) ? until : null;
}

/** The best published volume rule a line qualifies for by its own quantity, as the supplier's checkout prices it (highest discount; ties: lower threshold). */
export function applicableVolumeRule(rules: readonly VolumeRule[] | undefined, lines: readonly QuoteLine[]): VolumeRule | null {
  const quantity = Math.max(0, ...lines.map((l) => l.quantity));
  const eligible = (rules ?? []).filter((r) => quantity >= r.min_quantity);
  eligible.sort((a, b) => b.discount_bp - a.discount_bp || a.min_quantity - b.min_quantity);
  return eligible[0] ?? null;
}

/** The counter-offer the rule implies: on each line that qualifies, unit price × (10000 − bp) / 10000, rounded down. */
export function counteredLines(lines: readonly QuoteLine[], rule: VolumeRule): QuoteLine[] {
  return lines.map((l) => {
    if (l.quantity < rule.min_quantity) return l;
    const unit = Math.floor((l.unit_amount.amount_minor * (10000 - rule.discount_bp)) / 10000);
    return { ...l, unit_amount: { ...l.unit_amount, amount_minor: unit }, line_total: { ...l.line_total, amount_minor: unit * l.quantity } };
  });
}

/**
 * Accept a revised quote only if it is the same offer with lower prices: every unit price at or
 * below the counter, the total no higher, and nothing else changed. Titles, attributes and
 * dates were screened on the original quote and are what the approver reads, so a revision
 * may not touch them.
 */
export function revisionHonoursCounter(original: SignedQuotePayload, revised: SignedQuotePayload, expected: readonly QuoteLine[]): boolean {
  const kept = (q: SignedQuotePayload) => jcs({ valid_until: q.valid_until, delivery_by: q.delivery_by, note: q.supplier_note ?? null, shipping: q.totals.shipping.amount_minor, tax: q.totals.tax.amount_minor, lines: q.lines.map((l) => ({ line_id: l.line_id, requisition_line_id: l.requisition_line_id, sku: l.sku, title: l.title, attributes: l.attributes ?? null, quantity: l.quantity })) });
  if (kept(revised) !== kept(original) || revised.lines.length !== expected.length || revised.totals.total.amount_minor > original.totals.total.amount_minor) {
    return false;
  }
  return expected.every((e, i) => revised.lines[i]!.unit_amount.amount_minor <= e.unit_amount.amount_minor);
}

export { sha256b64uOf };
export type { Totals };
