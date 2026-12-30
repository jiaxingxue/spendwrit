/**
 * The rule table as test cases: every rule has a positive and a negative case with the exact
 * reason codes (in reporting order) and outcome. Shared by the rule tests, the Cedar agreement
 * test and the coverage-by-reason-code test.
 */
import type { OutcomeLevel, PolicyInput, ReasonCode } from "@spendwrit/contracts";
import { awardInput, GOLDEN_INPUTS, precheckInput, usd } from "./test-support.js";

export interface RuleCase {
  rule: string;
  name: string;
  input: PolicyInput;
  codes: ReasonCode[];
  outcome: OutcomeLevel;
  step_up?: boolean;
  quotes_required?: number;
  linked?: string[];
}

const PAYEE_A = { merchant_id: "spendwrit-supplier-a", verified_vendor: true, agentfacts_valid: true, ofac: "clear" as const, payout_details_changed: false };
const REQUESTER = { actor_id: "usr_requester_rowan" as const, role: "requester" as const };
const MANAGER = { actor_id: "usr_manager_mara" as const, role: "manager" as const };
const RECEIVER = { actor_id: "usr_receiver_kim" as const, role: "receiver" as const };
const OWNER_SOLO = { actor_id: "usr_owner_june" as const, role: "solo_owner" as const };
const OTHER_ID = "11111111-2222-4333-8444-555555555555";

/** Award-stage chairs ($4,780.80, three quotes, verified Supplier A): NEEDS_MANAGER. */
const BASE_TAIL: ReasonCode[] = ["VENDOR_VERIFIED", "OFAC_CLEAR", "PRICE_REASONABLE", "BUDGET_WITHIN"];
const small = (amount: number, extra: Partial<PolicyInput> = {}) => awardInput({ amount: usd(amount), quotes: { required_count: 1, compliant_count: 1 }, ...extra });
const flour = (extra: Partial<PolicyInput> = {}): PolicyInput => ({ ...structuredClone(GOLDEN_INPUTS.flourAutonomous), ...structuredClone(extra) });
const mandate = (per: number, period: number, spent: number) => ({ mandate_id: "mdo_flour_weekly_01" as const, per_order_max: usd(per), period_max: usd(period), period_spent: usd(spent) });

export const RULE_CASES: RuleCase[] = [
  // Kill switch (Cedar kill-switch)
  { rule: "kill-switch", name: "on: blocks", input: awardInput({ flags: { kill_switch_active: true, solo_mode: false, strict_owner: false } }), codes: ["KILL_SWITCH_ACTIVE", ...BASE_TAIL], outcome: "BLOCK" },
  { rule: "kill-switch", name: "off: no code", input: awardInput(), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER", quotes_required: 3 },

  // DoA tiers (Cedar doa-*)
  { rule: "doa", name: "staff at $500.00", input: small(50_000), codes: ["DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "APPROVE_WITHIN_LIMIT", quotes_required: 1 },
  { rule: "doa", name: "manager at $500.01", input: small(50_001), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },
  { rule: "doa", name: "manager at $5,000.00", input: awardInput({ amount: usd(500_000) }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER", step_up: false },
  { rule: "doa", name: "owner at $5,000.01 (award: passkey)", input: awardInput({ amount: usd(500_001) }), codes: ["DOA_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "doa", name: "owner at precheck: provisional, no passkey yet", input: precheckInput(), codes: ["DOA_NEEDS_OWNER", "QUOTES_THREE_REQUIRED", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: false, quotes_required: 3 },

  // Gift cards and other cash-like items
  { rule: "cash-like", name: "$450.00, within the staff limit: owner with passkey", input: small(45_000, { cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "cash-like", name: "one cent: still the owner", input: small(1, { cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "cash-like", name: "manager tier: the owner, not the manager", input: awardInput({ cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "cash-like", name: "a manager approving: still the owner", input: small(45_000, { stage: "approval", approver: MANAGER, cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "cash-like", name: "at precheck: provisional, no passkey yet", input: precheckInput({ amount: usd(45_000), cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "DOA_WITHIN_STAFF_LIMIT", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: false },
  { rule: "cash-like", name: "inside an open mandate: still the owner", input: flour({ cash_like_item: true }), codes: ["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED", "OPEN_MANDATE_WITHIN_ENVELOPE", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "cash-like", name: "never softens a block", input: small(45_000, { cash_like_item: true, payee: { ...PAYEE_A, ofac: "match" } }), codes: ["OFAC_MATCH", "CASH_LIKE_NEEDS_OWNER", "VENDOR_VERIFIED", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "BLOCK" },
  { rule: "cash-like", name: "none in the purchase", input: small(45_000, { cash_like_item: false }), codes: ["DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "APPROVE_WITHIN_LIMIT", step_up: false },

  // Three quotes
  { rule: "quotes", name: "precheck above $2,500: three required", input: precheckInput({ amount: usd(250_001), quotes: { required_count: 0, compliant_count: 0 } }), codes: ["DOA_NEEDS_MANAGER", "QUOTES_THREE_REQUIRED", "BUDGET_WITHIN"], outcome: "NEEDS_MANAGER", quotes_required: 3 },
  { rule: "quotes", name: "precheck at $2,500: not required", input: precheckInput({ amount: usd(250_000), quotes: { required_count: 0, compliant_count: 0 } }), codes: ["DOA_NEEDS_MANAGER", "BUDGET_WITHIN"], outcome: "NEEDS_MANAGER", quotes_required: 0 },
  { rule: "quotes", name: "award with two compliant quotes: insufficient", input: awardInput({ quotes: { required_count: 3, compliant_count: 2 } }), codes: ["QUOTES_INSUFFICIENT", "DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "BLOCK", quotes_required: 3 },
  { rule: "quotes", name: "award with three: sufficient", input: awardInput({ quotes: { required_count: 0, compliant_count: 3 } }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER", quotes_required: 3 },

  // Verified vendor (Cedar vendor-unverified, vendor-agentfacts-invalid)
  { rule: "vendor", name: "not on the verified list", input: awardInput({ payee: { ...PAYEE_A, verified_vendor: false } }), codes: ["VENDOR_UNVERIFIED", "OFAC_CLEAR", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "BLOCK" },
  { rule: "vendor", name: "no payee after precheck", input: (() => { const i = awardInput(); delete i.payee; return i; })(), codes: ["VENDOR_UNVERIFIED", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "BLOCK" },
  { rule: "vendor", name: "AgentFacts signature invalid", input: awardInput({ payee: { ...PAYEE_A, agentfacts_valid: false } }), codes: ["VENDOR_AGENTFACTS_INVALID", "OFAC_CLEAR", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "BLOCK" },
  { rule: "vendor", name: "verified with valid AgentFacts", input: awardInput({ payee: PAYEE_A }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },

  // OFAC (Cedar ofac-match; grey band in TS)
  { rule: "ofac", name: "match blocks", input: awardInput({ payee: { ...PAYEE_A, ofac: "match" } }), codes: ["OFAC_MATCH", "VENDOR_VERIFIED", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "BLOCK" },
  { rule: "ofac", name: "grey band goes to review", input: awardInput({ payee: { ...PAYEE_A, ofac: "grey_band" } }), codes: ["OFAC_GREY_BAND", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "ESCALATE_REVIEW" },
  { rule: "ofac", name: "no usable list goes to review", input: awardInput({ payee: { ...PAYEE_A, ofac: "unavailable" } }), codes: ["OFAC_LIST_UNAVAILABLE", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "PRICE_REASONABLE", "BUDGET_WITHIN"], outcome: "ESCALATE_REVIEW" },
  { rule: "ofac", name: "clear", input: awardInput(), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },

  // Separation of duties (Cedar sod-*)
  { rule: "sod", name: "requester approves own request", input: awardInput({ stage: "approval", approver: { ...REQUESTER, role: "manager" } }), codes: ["SOD_SELF_APPROVAL", ...BASE_TAIL], outcome: "BLOCK" },
  { rule: "sod", name: "different approver", input: awardInput({ stage: "approval", approver: MANAGER, receiver: RECEIVER }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },
  { rule: "sod", name: "receiver is the requester", input: awardInput({ stage: "approval", approver: MANAGER, receiver: { ...REQUESTER, role: "receiver" } }), codes: ["SOD_RECEIVER_CONFLICT", ...BASE_TAIL], outcome: "BLOCK" },
  { rule: "sod", name: "receiver is the approver", input: awardInput({ stage: "approval", approver: MANAGER, receiver: { ...MANAGER, role: "receiver" } }), codes: ["SOD_RECEIVER_CONFLICT", ...BASE_TAIL], outcome: "BLOCK" },
  {
    rule: "sod",
    name: "solo mode: the solo owner may approve and receive, with cooling-off and passkey",
    input: awardInput({ stage: "approval", requester: OWNER_SOLO, approver: OWNER_SOLO, receiver: OWNER_SOLO, flags: { kill_switch_active: false, solo_mode: true, strict_owner: false } }),
    codes: ["SOLO_COOLING_OFF", "STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", ...BASE_TAIL],
    outcome: "NEEDS_OWNER",
    step_up: true
  },
  {
    rule: "sod",
    name: "solo mode does not let a manager approve their own request",
    input: awardInput({ stage: "approval", requester: MANAGER, approver: MANAGER, flags: { kill_switch_active: false, solo_mode: true, strict_owner: false } }),
    codes: ["SOD_SELF_APPROVAL", "SOLO_COOLING_OFF", ...BASE_TAIL],
    outcome: "BLOCK"
  },

  // Aggregated split (TS)
  { rule: "split", name: "two $2,400 orders in the window cross the three-quote threshold", input: precheckInput({ request_id: "66666666-7777-4888-9999-aaaaaaaaaaaa", amount: usd(240_000), quotes: { required_count: 0, compliant_count: 0 }, history: { window_days: 14, aggregated_amount: usd(240_000), related_request_ids: [OTHER_ID] } }), codes: ["SPLIT_AGGREGATED", "DOA_NEEDS_MANAGER", "QUOTES_THREE_REQUIRED", "BUDGET_WITHIN"], outcome: "BLOCK", quotes_required: 3, linked: [OTHER_ID] },
  { rule: "split", name: "aggregate crosses the staff limit", input: small(40_000, { history: { window_days: 14, aggregated_amount: usd(20_000), related_request_ids: [OTHER_ID] } }), codes: ["SPLIT_AGGREGATED", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "BLOCK", linked: [OTHER_ID] },
  { rule: "split", name: "aggregate stays in the same tier", input: small(20_000, { history: { window_days: 14, aggregated_amount: usd(20_000), related_request_ids: [OTHER_ID] } }), codes: ["DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "APPROVE_WITHIN_LIMIT" },
  { rule: "split", name: "no history", input: precheckInput({ amount: usd(240_000), quotes: { required_count: 0, compliant_count: 0 } }), codes: ["DOA_NEEDS_MANAGER", "BUDGET_WITHIN"], outcome: "NEEDS_MANAGER", quotes_required: 0 },

  // Payee or bank-detail change
  { rule: "payee-change", name: "changed, not confirmed: hold", input: awardInput({ payee: { ...PAYEE_A, payout_details_changed: true } }), codes: ["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "ESCALATE_REVIEW", step_up: true },
  { rule: "payee-change", name: "changed and confirmed out of band: owner with passkey", input: awardInput({ payee: { ...PAYEE_A, payout_details_changed: true, payout_change_confirmed_out_of_band: true } }), codes: ["STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "payee-change", name: "unchanged", input: awardInput(), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER", step_up: false },

  // Price reasonableness
  { rule: "price", name: "above the band", input: awardInput({ price_reference: { unit_amount: usd(36_001), band_low: usd(18_000), band_high: usd(36_000) } }), codes: ["PRICE_UNREASONABLE", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "ESCALATE_REVIEW" },
  { rule: "price", name: "below the band", input: awardInput({ price_reference: { unit_amount: usd(17_999), band_low: usd(18_000), band_high: usd(36_000) } }), codes: ["PRICE_UNREASONABLE", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "ESCALATE_REVIEW" },
  { rule: "price", name: "at the band edge", input: awardInput({ price_reference: { unit_amount: usd(36_000), band_low: usd(18_000), band_high: usd(36_000) } }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },

  // Re-confirm on price rise
  { rule: "price-rise", name: "rose after approval", input: small(45_000, { stage: "reconfirm", previously_approved_amount: usd(40_000) }), codes: ["PRICE_RISE_RECONFIRM", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },
  { rule: "price-rise", name: "reconfirm without the approved amount fails closed", input: small(45_000, { stage: "reconfirm" }), codes: ["PRICE_RISE_RECONFIRM", "DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "NEEDS_MANAGER" },
  { rule: "price-rise", name: "same or lower price", input: small(40_000, { stage: "reconfirm", previously_approved_amount: usd(40_000) }), codes: ["DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "APPROVE_WITHIN_LIMIT" },

  // Budget
  { rule: "budget", name: "exceeded blocks", input: awardInput({ budget: { period: "2027-Q1", remaining: usd(478_079) } }), codes: ["BUDGET_EXCEEDED", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "OFAC_CLEAR", "PRICE_REASONABLE"], outcome: "BLOCK", step_up: false },
  { rule: "budget", name: "more than half of what remains: owner with passkey", input: awardInput({ budget: { period: "2027-Q1", remaining: usd(956_159) } }), codes: ["BUDGET_STEP_UP", "STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "OFAC_CLEAR", "PRICE_REASONABLE"], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "budget", name: "exactly half: within", input: awardInput({ budget: { period: "2027-Q1", remaining: usd(956_160) } }), codes: ["DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_MANAGER", step_up: false },

  // Open mandate (autonomous)
  { rule: "open-mandate", name: "within the envelope", input: flour(), codes: ["OPEN_MANDATE_WITHIN_ENVELOPE", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "APPROVE_WITHIN_LIMIT", quotes_required: 0 },
  { rule: "open-mandate", name: "over the per-order cap", input: flour({ amount: usd(20_001) }), codes: ["OPEN_MANDATE_OUTSIDE_ENVELOPE", "STEP_UP_PASSKEY_REQUIRED", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "open-mandate", name: "over the weekly cap", input: flour({ open_mandate: mandate(20_000, 20_000, 4_401) }), codes: ["OPEN_MANDATE_OUTSIDE_ENVELOPE", "STEP_UP_PASSKEY_REQUIRED", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "open-mandate", name: "no open mandate", input: (() => { const i = flour(); delete i.open_mandate; return i; })(), codes: ["OPEN_MANDATE_OUTSIDE_ENVELOPE", "STEP_UP_PASSKEY_REQUIRED", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "open-mandate", name: "unverified vendor still blocks inside the envelope", input: flour({ payee: { merchant_id: "spendwrit-supplier-c", verified_vendor: false, agentfacts_valid: true, ofac: "clear", payout_details_changed: false } }), codes: ["VENDOR_UNVERIFIED", "OPEN_MANDATE_WITHIN_ENVELOPE", "OFAC_CLEAR", "BUDGET_WITHIN"], outcome: "BLOCK" },

  // Solo mode
  { rule: "solo", name: "needs approval: owner, cooling-off, passkey", input: awardInput({ flags: { kill_switch_active: false, solo_mode: true, strict_owner: false } }), codes: ["SOLO_COOLING_OFF", "STEP_UP_PASSKEY_REQUIRED", "DOA_NEEDS_MANAGER", ...BASE_TAIL], outcome: "NEEDS_OWNER", step_up: true },
  { rule: "solo", name: "within the staff limit: no cooling-off", input: small(10_000, { flags: { kill_switch_active: false, solo_mode: true, strict_owner: false } }), codes: ["DOA_WITHIN_STAFF_LIMIT", ...BASE_TAIL], outcome: "APPROVE_WITHIN_LIMIT", step_up: false }
];
