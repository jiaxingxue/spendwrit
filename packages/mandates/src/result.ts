import type { ReasonCode } from "@spendwrit/contracts";

/** The catalogue codes this library returns (all kind "mandate", owner WS2 unless noted). */
export type MandateReasonCode = Extract<
  ReasonCode,
  | "MANDATE_REQUIRED"
  | "MANDATE_APPROVER_REQUIRED"
  | "MANDATE_FLOAT_AMOUNT"
  | "MANDATE_MERCHANT_ID_EMPTY"
  | "MANDATE_MERCHANT_MISMATCH"
  | "MANDATE_CHECKOUT_UNBOUND"
  | "MANDATE_CALLER_SUPPLIED_TOTALS"
  | "MANDATE_NONCE_REPLAYED"
  | "MANDATE_AMOUNT_EXPONENT_ERROR"
  | "MANDATE_AMOUNT_MISMATCH"
  | "MANDATE_EXPIRED"
  | "MANDATE_LIFETIME_TOO_LONG"
  | "MANDATE_CURRENCY_MISMATCH"
  | "MANDATE_LINE_ITEMS_MISMATCH"
  | "MANDATE_KEY_BINDING_MISSING"
  | "MANDATE_SIGNATURE_INVALID"
  | "MANDATE_ALG_NOT_ALLOWED"
  | "MANDATE_KB_NONCE_MISMATCH"
  | "MERCHANT_AUTHORIZATION_INVALID"
  | "MERCHANT_AUTHORIZATION_MISSING"
>;

export interface Rejection {
  ok: false;
  reason_code: MandateReasonCode;
  /** Human-readable detail for logs. Never shown as a decision input. */
  detail: string;
}

export type Result<T> = { ok: true; value: T } | Rejection;

/** Thrown inside the library and turned into a Rejection at the API boundary. */
export class MandateError extends Error {
  constructor(
    readonly reason_code: MandateReasonCode,
    detail: string
  ) {
    super(detail);
    this.name = "MandateError";
  }
}

export function reject(reason_code: MandateReasonCode, detail: string): never {
  throw new MandateError(reason_code, detail);
}

/**
 * Run a check and turn a thrown MandateError into a Rejection. Any other error (a bug, a crypto
 * failure) becomes MANDATE_SIGNATURE_INVALID: verification fails closed, never open.
 */
export async function asResult<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    if (err instanceof MandateError) return { ok: false, reason_code: err.reason_code, detail: err.message };
    return { ok: false, reason_code: "MANDATE_SIGNATURE_INVALID", detail: `verification error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
