/** Patterns copied from packages/contracts/schemas/common.json (contract 1.0.0). */
export const PATTERNS = {
  merchant_id: /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
  https_origin: /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/,
  sha256_b64u: /^[A-Za-z0-9_-]{43}$/,
  nonce: /^[A-Za-z0-9_-]{22,86}$/,
  mandate_id: /^md[co]_[A-Za-z0-9_-]{4,64}$/,
  closed_mandate_id: /^mdc_[A-Za-z0-9_-]{4,64}$/,
  open_mandate_id: /^mdo_[A-Za-z0-9_-]{4,64}$/,
  request_id: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  receipt_id: /^rcpt_[A-Za-z0-9_-]{8,64}$/,
  actor_id: /^(usr|svc|agt)_[a-z0-9_]{2,48}$/,
  card_ref: /^ic_[A-Za-z0-9_]{6,64}$/,
  sku: /^[A-Z0-9][A-Z0-9-]{1,47}$/
} as const;

/** NumericDate bounds from common.json#/$defs/unix_seconds. */
export const UNIX_SECONDS_MIN = 1700000000;
export const UNIX_SECONDS_MAX = 4102444800;

export function isUnixSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= UNIX_SECONDS_MIN && value <= UNIX_SECONDS_MAX;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.test(value);
}
