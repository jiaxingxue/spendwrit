/**
 * Strict validators for the write bodies (OpenAPI components CreateRequisitionBody and
 * RequestQuotesBody). Hand-written rather than ajv because Workers forbid `new Function`; a unit
 * test checks them against ajv and the contract's own schemas so they cannot drift.
 */
import { CURRENCY_EXPONENTS, type CurrencyCode, type IsoDate, type Money } from "@spendwrit/contracts";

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
