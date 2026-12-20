/**
 * UCP 2026-08-25 checkout signing and hashing (AP2 Mandates extension).
 *
 * - The supplier signs JCS(checkout without `ap2`) as a detached ES256 JWS and puts it in
 *   `ap2.merchant_authorization` (`header..signature`).
 * - AP2's `checkout_jwt` is that detached JWS with the JCS payload re-attached:
 *   `header.base64url(JCS(checkout without ap2)).signature` (SpendWrit's reading; unverified
 *   upstream, see the contracts SUMMARY).
 * - `checkout_hash` = base64url(SHA-256(checkout_jwt)).
 * - Line items and totals are only ever read from the signed payload and recomputed here.
 */
import type { Money, UcpCheckout } from "@spendwrit/contracts";
import { b64uEncodeText, sha256B64u } from "./encoding.js";
import { canonicalize } from "./jcs.js";
import { checkPinnedHeader, decodeJsonSegment, keyFromJwks, parseCompactJws, signEs256, verifyEs256, type Jwks } from "./jws.js";
import { isCurrency, isMinorUnits, mulMinor, sumMinor } from "./money.js";
import { reject, type MandateReasonCode } from "./result.js";

const DETACHED = /^([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)$/;
const SKU = /^[A-Z0-9][A-Z0-9-]{1,47}$/;
const TOTAL_TYPES = new Set(["subtotal", "items_discount", "discount", "fulfillment", "tax", "fee", "total"]);
const SUPPLIER_HEADER_MEMBERS = ["alg", "kid", "typ"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The checkout without `ap2`, as JCS text: the bytes the supplier signs. */
export function checkoutSigningPayload(checkout: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...checkout };
  delete copy.ap2;
  return canonicalize(copy);
}

/** Supplier side (WS6, tests): sign a checkout and return it with `ap2.merchant_authorization`. */
export async function signCheckout<T extends Record<string, unknown>>(checkout: T, signer: { kid: string; privateKey: CryptoKey }): Promise<T & { ap2: { merchant_authorization: string } }> {
  const headerB64 = b64uEncodeText(JSON.stringify({ alg: "ES256", kid: signer.kid }));
  const signingInput = `${headerB64}.${b64uEncodeText(checkoutSigningPayload(checkout))}`;
  const signature = await signEs256(signer.privateKey, signingInput);
  return { ...checkout, ap2: { merchant_authorization: `${headerB64}..${signature}` } };
}

/** Re-attach the JCS payload to the detached merchant_authorization: AP2 `checkout_jwt`. */
export function checkoutJwtFromCheckout(checkout: Record<string, unknown>): string {
  const ap2 = checkout.ap2;
  if (!isRecord(ap2) || typeof ap2.merchant_authorization !== "string") reject("MERCHANT_AUTHORIZATION_MISSING", "checkout has no ap2.merchant_authorization");
  const match = DETACHED.exec((ap2 as Record<string, unknown>).merchant_authorization as string);
  if (!match) reject("MERCHANT_AUTHORIZATION_INVALID", "ap2.merchant_authorization is not a detached JWS");
  const [, headerB64, signatureB64] = match as RegExpExecArray;
  return `${headerB64}.${b64uEncodeText(checkoutSigningPayload(checkout))}.${signatureB64}`;
}

/** AP2 v0.2 checkout_hash: base64url SHA-256 of the checkout_jwt string. */
export function checkoutHash(checkoutJwt: string): Promise<string> {
  return sha256B64u(checkoutJwt);
}

/**
 * Verify a checkout_jwt against the supplier's pinned JWKS (alg pinned to ES256, kid only) and
 * return the signed checkout payload. Non-integer numbers anywhere → MANDATE_FLOAT_AMOUNT.
 */
export async function verifyCheckoutJwt(checkoutJwt: string, supplierJwks: Jwks): Promise<Record<string, unknown>> {
  const jws = parseCompactJws(checkoutJwt, "checkout_jwt", "MERCHANT_AUTHORIZATION_INVALID");
  checkPinnedHeader(jws.header, SUPPLIER_HEADER_MEMBERS, "checkout_jwt", "MERCHANT_AUTHORIZATION_INVALID");
  const key = await keyFromJwks(supplierJwks, jws.header.kid, "checkout_jwt", "MERCHANT_AUTHORIZATION_INVALID");
  if (!(await verifyEs256(key, `${jws.headerB64}.${jws.payloadB64}`, jws.signatureB64))) {
    reject("MERCHANT_AUTHORIZATION_INVALID", "checkout_jwt signature does not verify against the supplier JWKS");
  }
  const payload = decodeJsonSegment(jws.payloadB64, "checkout_jwt payload", "MERCHANT_AUTHORIZATION_INVALID", true);
  if ("ap2" in payload) reject("MERCHANT_AUTHORIZATION_INVALID", "signed checkout payload must not contain ap2");
  return payload;
}

/** Verify a checkout's detached merchant_authorization; returns its checkout_jwt and signed payload. */
export async function verifyMerchantAuthorization(checkout: UcpCheckout | Record<string, unknown>, supplierJwks: Jwks): Promise<{ checkoutJwt: string; payload: Record<string, unknown> }> {
  const checkoutJwt = checkoutJwtFromCheckout(checkout as Record<string, unknown>);
  return { checkoutJwt, payload: await verifyCheckoutJwt(checkoutJwt, supplierJwks) };
}

export interface SignedLine {
  sku: string;
  quantity: number;
  unit_amount: Money;
}

export interface SignedCheckoutSummary {
  id: string;
  currency: Money["currency"];
  lines: SignedLine[];
  /** The checkout total, recomputed from the signed entries and equal to the signed `total`. */
  total: Money;
}

function totalsOf(entries: unknown, what: string, code: MandateReasonCode): { byType: Map<string, number[]>; total: number } {
  if (!Array.isArray(entries) || entries.length === 0) reject(code, `${what} totals missing`);
  const byType = new Map<string, number[]>();
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry) || typeof entry.type !== "string" || !TOTAL_TYPES.has(entry.type)) reject(code, `${what} has an unknown totals entry`);
    const { type, amount } = entry as { type: string; amount: unknown };
    if (typeof amount !== "number" || !Number.isSafeInteger(amount)) reject("MANDATE_FLOAT_AMOUNT", `${what} ${type} is not an integer amount`);
    if ((type === "discount" || type === "items_discount") && amount >= 0) reject(code, `${what} ${type} must be negative`);
    if (type !== "discount" && type !== "items_discount" && type !== "total" && amount < 0) reject(code, `${what} ${type} must not be negative`);
    byType.set(type, [...(byType.get(type) ?? []), amount]);
  }
  const subtotal = byType.get("subtotal") ?? [];
  const total = byType.get("total") ?? [];
  if (subtotal.length !== 1 || total.length !== 1) reject(code, `${what} needs exactly one subtotal and one total`);
  const parts: number[] = [];
  for (const [type, amounts] of byType) if (type !== "total") parts.push(...amounts);
  const recomputed = sumMinor(parts, `${what} total`, code);
  if (recomputed !== total[0] || recomputed < 0) reject(code, `${what} total ${String(total[0])} is not the sum of its entries (${recomputed})`);
  return { byType, total: recomputed };
}

/**
 * Recompute line items and totals from a signed checkout payload. Line subtotal = price ×
 * quantity; checkout subtotal = Σ line subtotals; each total = Σ its other entries (discounts
 * negative, the sign is intrinsic as in UCP signed_amount).
 */
export function summarizeSignedCheckout(payload: Record<string, unknown>): SignedCheckoutSummary {
  if (typeof payload.id !== "string" || payload.id.length === 0) reject("MANDATE_CHECKOUT_UNBOUND", "signed checkout has no id");
  if (!isCurrency(payload.currency)) reject("MANDATE_CURRENCY_MISMATCH", `signed checkout currency ${JSON.stringify(payload.currency)} is not in the exponent table`);
  const currency = payload.currency as Money["currency"];
  if (!Array.isArray(payload.line_items) || payload.line_items.length === 0) reject("MANDATE_LINE_ITEMS_MISMATCH", "signed checkout has no line items");
  const lines: SignedLine[] = [];
  const lineSubtotals: number[] = [];
  (payload.line_items as unknown[]).forEach((raw, i) => {
    const what = `signed line ${i}`;
    if (!isRecord(raw) || !isRecord(raw.item)) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} is malformed`);
    const line = raw as { item: Record<string, unknown>; quantity: unknown; totals: unknown };
    const sku = line.item.id;
    const price = line.item.price;
    if (typeof sku !== "string" || !SKU.test(sku)) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} has a malformed item id`);
    if (!isMinorUnits(price)) reject("MANDATE_FLOAT_AMOUNT", `${what} price is not integer minor units`);
    if (typeof line.quantity !== "number" || !Number.isSafeInteger(line.quantity) || line.quantity < 1) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} quantity is not a positive integer`);
    const quantity = line.quantity as number;
    const expectedSubtotal = mulMinor(price as number, quantity, `${what} subtotal`, "MANDATE_LINE_ITEMS_MISMATCH");
    const totals = totalsOf(line.totals, what, "MANDATE_LINE_ITEMS_MISMATCH");
    if (totals.byType.get("subtotal")?.[0] !== expectedSubtotal) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} subtotal is not price × quantity`);
    lineSubtotals.push(expectedSubtotal);
    lines.push({ sku: sku as string, quantity, unit_amount: { amount_minor: price as number, currency } });
  });
  const totals = totalsOf(payload.totals, "signed checkout", "MANDATE_AMOUNT_MISMATCH");
  const linesSubtotal = sumMinor(lineSubtotals, "line subtotals", "MANDATE_AMOUNT_MISMATCH");
  if (totals.byType.get("subtotal")?.[0] !== linesSubtotal) reject("MANDATE_AMOUNT_MISMATCH", "signed checkout subtotal is not the sum of its line subtotals");
  return { id: payload.id as string, currency, lines, total: { amount_minor: totals.total, currency } };
}
