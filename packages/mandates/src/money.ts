/**
 * Money checks: integer minor units, ISO 4217 currency from the contracts exponent table, and the
 * "JPY × 100" detector. Amounts are compared as BigInt so no float ever enters a comparison.
 */
import { CURRENCY_EXPONENTS, type CurrencyCode, type Money } from "@spendwrit/contracts";
import { reject, type MandateReasonCode } from "./result.js";

export { CURRENCY_EXPONENTS };

export function isCurrency(value: unknown): value is CurrencyCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, value);
}

export function exponentOf(currency: CurrencyCode): number {
  return CURRENCY_EXPONENTS[currency];
}

/** A non-negative integer count of minor units within 2^53 − 1. */
export function isMinorUnits(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a Money object. Float or non-integer amount → MANDATE_FLOAT_AMOUNT; unknown currency
 * → MANDATE_CURRENCY_MISMATCH; an `exponent` echo that disagrees with the table →
 * MANDATE_AMOUNT_EXPONENT_ERROR.
 */
export function checkMoney(value: unknown, what: string): Money {
  if (!isRecord(value)) reject("MANDATE_FLOAT_AMOUNT", `${what} is not a Money object`);
  const money = value as Record<string, unknown>;
  for (const key of Object.keys(money)) {
    if (key !== "amount_minor" && key !== "currency" && key !== "exponent") reject("MANDATE_FLOAT_AMOUNT", `${what} has unexpected member ${key}`);
  }
  if (!isMinorUnits(money.amount_minor)) reject("MANDATE_FLOAT_AMOUNT", `${what}.amount_minor is not a non-negative integer in minor units`);
  if (!isCurrency(money.currency)) reject("MANDATE_CURRENCY_MISMATCH", `${what}.currency ${JSON.stringify(money.currency)} is not in the exponent table`);
  if (money.exponent !== undefined && money.exponent !== exponentOf(money.currency as CurrencyCode)) {
    reject("MANDATE_AMOUNT_EXPONENT_ERROR", `${what}.exponent ${String(money.exponent)} disagrees with ${String(money.currency)} (${exponentOf(money.currency as CurrencyCode)})`);
  }
  return money as unknown as Money;
}

/**
 * Compare a claimed amount with the amount recomputed from signed data. Returns null when equal,
 * otherwise the reason code: different currency, a scaling by 10, 100, 1000 or 10000 (a wrong
 * exponent, e.g. JPY treated as having 2 decimals), or a plain mismatch.
 */
export function compareAmounts(claimed: Money, expected: Money): MandateReasonCode | null {
  if (claimed.currency !== expected.currency) return "MANDATE_CURRENCY_MISMATCH";
  const a = BigInt(claimed.amount_minor);
  const b = BigInt(expected.amount_minor);
  if (a === b) return null;
  if (a !== 0n && b !== 0n) {
    const [hi, lo] = a > b ? [a, b] : [b, a];
    if (hi % lo === 0n) {
      // 10^1 .. 10^4: the largest gap between two exponents in the table (0 and 4).
      const ratio = hi / lo;
      if (ratio === 10n || ratio === 100n || ratio === 1000n || ratio === 10000n) return "MANDATE_AMOUNT_EXPONENT_ERROR";
    }
  }
  return "MANDATE_AMOUNT_MISMATCH";
}

/** Sum of integers with an overflow guard (BigInt inside, safe integer out). */
export function sumMinor(values: readonly number[], what: string, code: MandateReasonCode): number {
  let total = 0n;
  for (const v of values) total += BigInt(v);
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < -BigInt(Number.MAX_SAFE_INTEGER)) reject(code, `${what} overflows 2^53 − 1`);
  return Number(total);
}

/** price × quantity with an overflow guard. */
export function mulMinor(price: number, quantity: number, what: string, code: MandateReasonCode): number {
  const product = BigInt(price) * BigInt(quantity);
  if (product > BigInt(Number.MAX_SAFE_INTEGER)) reject(code, `${what} overflows 2^53 − 1`);
  return Number(product);
}
