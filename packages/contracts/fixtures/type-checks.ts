/**
 * Negative type checks: each line below must FAIL to type-check (tsc reports an unused
 * @ts-expect-error otherwise). Proves the TypeScript contracts reject what the schemas reject.
 */
import type { ApprovalCard, DecisionResponse, Money, PolicyOutcome, WebhookDecision } from "../src/index.js";
import { approvalCardChairs, decisionResponseJ3Match, policyOutcomeChairsAward, webhookApproved, webhookTimeoutDeclined } from "./golden.js";

// @ts-expect-error currency must come from the ISO 4217 exponent table
export const badCurrency = { amount_minor: 100, currency: "XXX" } satisfies Money;

// @ts-expect-error JPY exponent is 0..4 literal, not any number
export const badExponent = { amount_minor: 100, currency: "JPY", exponent: 7 } satisfies Money;

// @ts-expect-error APPROVE is not a lattice level
export const badOutcome = { ...policyOutcomeChairsAward, outcome: "APPROVE" } satisfies PolicyOutcome;

// @ts-expect-error reason codes come from the catalogue
export const badReason = { ...policyOutcomeChairsAward, reason_codes: ["MADE_UP"] } satisfies PolicyOutcome;

// @ts-expect-error the agent's note is always collapsed
export const expandedNote = { ...approvalCardChairs, agent_note: { ...approvalCardChairs.agent_note, collapsed: false } } satisfies ApprovalCard;

// @ts-expect-error an approval needs every check to pass
export const approveWithFail = { ...webhookApproved, checks: { ...webhookApproved.checks, amount: "fail" } } satisfies WebhookDecision;

// @ts-expect-error a J3 label cannot be a J5 label
export const wrongLabel = { ...decisionResponseJ3Match, label: "clean" } satisfies DecisionResponse;

// @ts-expect-error an approval names its mandate (never null)
export const approveWithoutMandate = { ...webhookApproved, mandate_id: null } satisfies WebhookDecision;

// @ts-expect-error a timeout decline is always the default (default_applied true)
export const timeoutNotDefault = { ...webhookTimeoutDeclined, default_applied: false } satisfies WebhookDecision;
