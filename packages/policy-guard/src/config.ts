/**
 * Policy configuration, held as data (design §4, Juniper Bakery default). Limits never appear
 * in agent instructions; the authority service (WS4) passes this to the engine. Amounts are
 * integer minor units of `currency`.
 */
import type { CurrencyCode } from "@spendwrit/contracts";

export interface PolicyConfig {
  /** Policy bundle version stamped on every outcome; input.policy_version must equal it. */
  policy_version: string;
  /** The organisation this configuration belongs to; input.org_id must equal it. */
  org_id: string;
  /** Every Money in the input must use this currency (no conversion happens here). */
  currency: CurrencyCode;
  /** Delegation of authority: staff ≤ staff_max, manager ≤ manager_max, owner above. */
  doa: { staff_max_minor: number; manager_max_minor: number };
  /** Above threshold_minor the purchase needs `count` compliant quotes. */
  quotes: { threshold_minor: number; count: number };
  /** Split aggregation window (the policy-input schema pins 14). */
  split: { window_days: 14 };
  /** Budget-relative step-up: amount > share × remaining → owner with passkey. */
  budget: { step_up_share: { numerator: number; denominator: number } };
}

export const JUNIPER_BAKERY_POLICY: Readonly<PolicyConfig> = Object.freeze({
  policy_version: "policy-1.0.0",
  org_id: "org_juniper_bakery",
  currency: "USD",
  doa: Object.freeze({ staff_max_minor: 50_000, manager_max_minor: 500_000 }),
  quotes: Object.freeze({ threshold_minor: 250_000, count: 3 }),
  split: Object.freeze({ window_days: 14 as const }),
  budget: Object.freeze({ step_up_share: Object.freeze({ numerator: 1, denominator: 2 }) })
});

/** Throws if the configuration is internally inconsistent. */
export function assertValidConfig(config: PolicyConfig): void {
  const ints = [config.doa.staff_max_minor, config.doa.manager_max_minor, config.quotes.threshold_minor, config.quotes.count, config.budget.step_up_share.numerator, config.budget.step_up_share.denominator];
  if (!ints.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("policy config: limits must be non-negative safe integers");
  }
  if (config.doa.staff_max_minor > config.doa.manager_max_minor) {
    throw new Error("policy config: staff limit above manager limit");
  }
  if (config.budget.step_up_share.denominator === 0) {
    throw new Error("policy config: step-up share denominator is zero");
  }
  if (config.split.window_days !== 14) {
    throw new Error("policy config: split window must be 14 days (policy-input schema)");
  }
}
