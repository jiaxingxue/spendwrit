/**
 * Strict validators for the write bodies (OpenAPI components CreateRequisitionBody and
 * RequestQuotesBody). Hand-written rather than ajv because Workers forbid `new Function`; a unit
 * test checks them against ajv and the contract's own schemas so they cannot drift.
 */
import { CURRENCY_EXPONENTS, type ApprovalAction, type CurrencyCode, type IsoDate, type Money } from "@spendwrit/contracts";
import { ID_PATTERN } from "./ids.js";
import { PASSKEY_ALGS, type PasskeyAlg, type Registration } from "./webauthn.js";

export const SUPPLIER_IDS = ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] as const;
export type SupplierId = (typeof SUPPLIER_IDS)[number];

export interface CreateRequisitionBody {
  items: { description: string; quantity: number; requirements: string[] }[];
  budget_cap: Money;
  need_by: IsoDate;
  delivery_postcode?: string;
}

export interface RequestQuotesBody {
  supplier_ids: SupplierId[];
}

export type Validation<T> = { ok: true; value: T } | { ok: false; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      return `${where}: unexpected member ${JSON.stringify(key).slice(0, 40)}`;
    }
  }
  return null;
}

function isIntIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isStringIn(value: unknown, min: number, max: number): value is string {
  // Length in code points, as JSON Schema counts it.
  return typeof value === "string" && [...value].length >= min && [...value].length <= max;
}

/** RFC 3339 full-date that exists on the calendar (format: date). */
export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** contracts money.json: integer minor units, ISO 4217 code from the table, optional matching exponent. */
export function validateMoney(value: unknown, where: string): Validation<Money> {
  if (!isRecord(value)) {
    return { ok: false, detail: `${where}: must be an object` };
  }
  const extra = onlyKeys(value, ["amount_minor", "currency", "exponent"], where);
  if (extra) {
    return { ok: false, detail: extra };
  }
  if (!isIntIn(value.amount_minor, 0, Number.MAX_SAFE_INTEGER)) {
    return { ok: false, detail: `${where}.amount_minor: must be a non-negative integer (minor units, never a decimal)` };
  }
  if (typeof value.currency !== "string" || !Object.hasOwn(CURRENCY_EXPONENTS, value.currency)) {
    return { ok: false, detail: `${where}.currency: must be an ISO 4217 code` };
  }
  const currency = value.currency as CurrencyCode;
  if (value.exponent !== undefined && value.exponent !== CURRENCY_EXPONENTS[currency]) {
    return { ok: false, detail: `${where}.exponent: does not match ${currency}` };
  }
  const money: Money = { amount_minor: value.amount_minor, currency };
  if (value.exponent !== undefined) {
    money.exponent = CURRENCY_EXPONENTS[currency];
  }
  return { ok: true, value: money };
}

export function validateCreateRequisition(value: unknown): Validation<CreateRequisitionBody> {
  if (!isRecord(value)) {
    return { ok: false, detail: "body: must be a JSON object" };
  }
  const extra = onlyKeys(value, ["items", "budget_cap", "need_by", "delivery_postcode"], "body");
  if (extra) {
    return { ok: false, detail: extra };
  }
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 20) {
    return { ok: false, detail: "items: 1 to 20 entries" };
  }
  const items: CreateRequisitionBody["items"] = [];
  for (const [index, raw] of value.items.entries()) {
    const where = `items[${index}]`;
    if (!isRecord(raw)) {
      return { ok: false, detail: `${where}: must be an object` };
    }
    const itemExtra = onlyKeys(raw, ["description", "quantity", "requirements"], where);
    if (itemExtra) {
      return { ok: false, detail: itemExtra };
    }
    if (!isStringIn(raw.description, 1, 200)) {
      return { ok: false, detail: `${where}.description: 1 to 200 characters` };
    }
    if (!isIntIn(raw.quantity, 1, 10000)) {
      return { ok: false, detail: `${where}.quantity: integer 1 to 10000` };
    }
    if (!Array.isArray(raw.requirements) || raw.requirements.length > 10 || !raw.requirements.every((r) => isStringIn(r, 1, 80))) {
      return { ok: false, detail: `${where}.requirements: up to 10 strings of 1 to 80 characters` };
    }
    items.push({ description: raw.description, quantity: raw.quantity, requirements: [...(raw.requirements as string[])] });
  }
  const cap = validateMoney(value.budget_cap, "budget_cap");
  if (!cap.ok) {
    return cap;
  }
  if (!isIsoDate(value.need_by)) {
    return { ok: false, detail: "need_by: must be a date (YYYY-MM-DD)" };
  }
  const body: CreateRequisitionBody = { items, budget_cap: cap.value, need_by: value.need_by };
  if (value.delivery_postcode !== undefined) {
    if (!isStringIn(value.delivery_postcode, 3, 10)) {
      return { ok: false, detail: "delivery_postcode: 3 to 10 characters" };
    }
    body.delivery_postcode = value.delivery_postcode;
  }
  return { ok: true, value: body };
}

export function validateRequestQuotes(value: unknown): Validation<RequestQuotesBody> {
  if (!isRecord(value)) {
    return { ok: false, detail: "body: must be a JSON object" };
  }
  const extra = onlyKeys(value, ["supplier_ids"], "body");
  if (extra) {
    return { ok: false, detail: extra };
  }
  const ids = value.supplier_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3 || new Set(ids).size !== ids.length || !ids.every((id) => (SUPPLIER_IDS as readonly unknown[]).includes(id))) {
    return { ok: false, detail: "supplier_ids: 1 to 3 distinct values of spendwrit-supplier-a, -b, -c" };
  }
  return { ok: true, value: { supplier_ids: [...(ids as SupplierId[])] } };
}

/** Body of POST /api/requisitions/{requisition_id}/goods-received: exactly {"received": true}. */
export function validateGoodsReceived(value: unknown): Validation<{ received: true }> {
  if (!isRecord(value)) return { ok: false, detail: "body: must be a JSON object" };
  const extra = onlyKeys(value, ["received"], "body");
  if (extra) return { ok: false, detail: extra };
  return value.received === true ? { ok: true, value: { received: true } } : { ok: false, detail: "received: must be true" };
}

const B64U = /^[A-Za-z0-9_-]+$/;

/** Body of POST /api/approvals/{card_id}/decision (contracts approval-action.json). */
export function validateApprovalAction(value: unknown): Validation<ApprovalAction> {
  const fail = (detail: string) => ({ ok: false as const, detail });
  if (!isRecord(value)) return fail("body must be a JSON object");
  const extra = onlyKeys(value, ["decision", "decision_digest", "step_up", "payout_change_confirmed", "comment"], "body");
  if (extra) return fail(extra);
  if (value.decision !== "approve" && value.decision !== "deny") return fail("decision must be approve or deny");
  if (typeof value.decision_digest !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.decision_digest)) return fail("decision_digest must be a base64url SHA-256");
  if (value.comment !== undefined && (typeof value.comment !== "string" || [...value.comment].length > 500)) return fail("comment must be at most 500 characters");
  if (value.payout_change_confirmed !== undefined && value.payout_change_confirmed !== true) return fail("payout_change_confirmed must be true, or left out");
  if (value.step_up !== undefined) {
    const s = value.step_up;
    if (!isRecord(s) || onlyKeys(s, ["method", "credential_id", "challenge_id", "assertion"], "step_up")) return fail("step_up is malformed");
    const a = s.assertion;
    if (s.method !== "webauthn_passkey" || typeof s.credential_id !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(s.credential_id) || typeof s.challenge_id !== "string" || !ID_PATTERN.test(s.challenge_id)) return fail("step_up is malformed");
    if (!isRecord(a) || onlyKeys(a, ["client_data_json", "authenticator_data", "signature"], "step_up.assertion") || ![a.client_data_json, a.authenticator_data, a.signature].every((v) => typeof v === "string" && B64U.test(v))) return fail("step_up.assertion is malformed");
  }
  return { ok: true, value: value as unknown as ApprovalAction };
}

/** Body of POST /api/passkeys (contracts openapi/authority.yaml PasskeyRegistration). */
export function validatePasskeyRegistration(value: unknown): Validation<Registration & { challenge_id: string }> {
  const fields = ["challenge_id", "credential_id", "public_key", "alg", "client_data_json", "authenticator_data"];
  if (!isRecord(value)) return { ok: false, detail: "body must be a JSON object" };
  const extra = onlyKeys(value, fields, "body");
  if (extra) return { ok: false, detail: extra };
  const { challenge_id, credential_id, alg } = value;
  const text = (v: unknown) => typeof v === "string" && v.length <= 8192 && B64U.test(v);
  if (typeof challenge_id !== "string" || !ID_PATTERN.test(challenge_id) || typeof credential_id !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(credential_id)) return { ok: false, detail: "challenge_id or credential_id is malformed" };
  if (!PASSKEY_ALGS.includes(alg as PasskeyAlg)) return { ok: false, detail: "alg must be -7 or -257" };
  if (![value.public_key, value.client_data_json, value.authenticator_data].every(text)) return { ok: false, detail: "the passkey is malformed" };
  return { ok: true, value: value as unknown as Registration & { challenge_id: string } };
}
