/**
 * The arithmetic and aggregation rules (TypeScript), feeding the same outcome as the Cedar
 * rules. Each rule returns the exact catalogue reason codes it raises; the engine combines
 * everything with strictest-wins.
 */
import type { Money, PolicyInput, ReasonCode, RequestId } from "@spendwrit/contracts";
import type { PolicyConfig } from "./config.js";
import { quotesForTotal, splitCrossesLimit, tierIndex } from "./split.js";

export interface RuleFindings {
  codes: ReasonCode[];
  quotes_required: number;
  linked_request_ids?: RequestId[];
  /** A step-up trigger fired (owner tier, cash-like item, budget share, outside the open mandate, solo, payee change). */
  step_up_trigger: boolean;
}

/** Stages where quotes must already be in hand. */
const QUOTED_STAGES: ReadonlySet<PolicyInput["stage"]> = new Set(["award", "approval", "reconfirm", "autonomous"]);

/** amount > numerator/denominator × remaining, in exact integer arithmetic. */
function exceedsShare(amount: number, remaining: number, share: PolicyConfig["budget"]["step_up_share"]): boolean {
  return BigInt(amount) * BigInt(share.denominator) > BigInt(remaining) * BigInt(share.numerator);
}

function minor(money: Money): number {
  return money.amount_minor;
}

export function evaluateRules(input: PolicyInput, config: PolicyConfig): RuleFindings {
  const codes: ReasonCode[] = [];
  const amount = minor(input.amount);
  const autonomous = input.stage === "autonomous";
  let stepUp = false;
  let linked: RequestId[] | undefined;

  // Open mandate (autonomous stage): the owner-signed envelope replaces DoA, quotes and split.
  if (autonomous) {
    const mandate = input.open_mandate;
    const within = mandate !== undefined && amount <= minor(mandate.per_order_max) && minor(mandate.period_spent) + amount <= minor(mandate.period_max);
    codes.push(within ? "OPEN_MANDATE_WITHIN_ENVELOPE" : "OPEN_MANDATE_OUTSIDE_ENVELOPE");
    stepUp ||= !within;
  }

  // Gift cards and other cash-like items: always the owner, at every stage and amount, also inside an open mandate.
  if (input.cash_like_item === true) {
    codes.push("CASH_LIKE_NEEDS_OWNER");
    stepUp = true;
  }

  // Split (aggregated per org, payee and category over 14 days) and three quotes.
  const aggregated = minor(input.history.aggregated_amount);
  const total = amount + aggregated;
  let quotesRequired = input.quotes.required_count;
  if (!autonomous) {
    quotesRequired = Math.max(quotesRequired, quotesForTotal(total, config));
    if (input.stage === "precheck" && quotesForTotal(total, config) > 0) {
      codes.push("QUOTES_THREE_REQUIRED");
    }
    if (splitCrossesLimit(amount, aggregated, config)) {
      codes.push("SPLIT_AGGREGATED");
      linked = [...input.history.related_request_ids].sort();
    }
    stepUp ||= tierIndex(amount, config) === 2;
  }
  if (QUOTED_STAGES.has(input.stage) && input.quotes.compliant_count < quotesRequired) {
    codes.push("QUOTES_INSUFFICIENT");
  }

  // Vendor checks with block effect live in Cedar; the informational and grey-band codes here.
  const payee = input.payee;
  if (payee) {
    if (payee.verified_vendor && payee.agentfacts_valid) {
      codes.push("VENDOR_VERIFIED");
    }
    if (payee.ofac === "clear") {
      codes.push("OFAC_CLEAR");
    } else if (payee.ofac === "grey_band") {
      codes.push("OFAC_GREY_BAND");
    } else if (payee.ofac === "unavailable") {
      codes.push("OFAC_LIST_UNAVAILABLE");
    }
    // Payee or bank-detail change: hold until confirmed out of band, and always step up.
    if (payee.payout_details_changed) {
      stepUp = true;
      if (payee.payout_change_confirmed_out_of_band !== true) {
        codes.push("PAYEE_CHANGE_HOLD");
      }
    }
  }

  // Price reasonableness: unit price against the category's reference band (inclusive).
  const price = input.price_reference;
  if (price) {
    const unit = minor(price.unit_amount);
    codes.push(unit >= minor(price.band_low) && unit <= minor(price.band_high) ? "PRICE_REASONABLE" : "PRICE_UNREASONABLE");
  }

  // Re-confirm when the price rises after approval. At the reconfirm stage a missing
  // previously approved amount is treated as a rise (fail closed).
  const approved = input.previously_approved_amount;
  if ((approved !== undefined && amount > minor(approved)) || (input.stage === "reconfirm" && approved === undefined)) {
    codes.push("PRICE_RISE_RECONFIRM");
  }

  // Budget: exceeded blocks; a large share of what remains steps up to the owner.
  const remaining = minor(input.budget.remaining);
  if (amount > remaining) {
    codes.push("BUDGET_EXCEEDED");
  } else if (exceedsShare(amount, remaining, config.budget.step_up_share)) {
    codes.push("BUDGET_STEP_UP");
    stepUp = true;
  } else {
    codes.push("BUDGET_WITHIN");
  }

  // Solo mode: anything that needs approval goes to the owner with cooling-off and passkey.
  const needsApproval = autonomous ? codes.includes("OPEN_MANDATE_OUTSIDE_ENVELOPE") : tierIndex(amount, config) > 0;
  if (input.flags.solo_mode && needsApproval) {
    codes.push("SOLO_COOLING_OFF");
    stepUp = true;
  }

  const findings: RuleFindings = { codes, quotes_required: quotesRequired, step_up_trigger: stepUp };
  if (linked) {
    findings.linked_request_ids = linked;
  }
  return findings;
}
