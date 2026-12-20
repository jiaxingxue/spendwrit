/**
 * A realistic request for the benchmark: the judge path's chairs order at the approval stage
 * ($4,780.80, Supplier A verified, three quotes, manager approving, separate receiver).
 * Synthetic data.
 */
import type { PolicyInput } from "@spendwrit/contracts";

export const BENCH_INPUT: PolicyInput = {
  request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60",
  requisition_id: "req_chairs_0001",
  org_id: "org_juniper_bakery",
  stage: "approval",
  requester: { actor_id: "usr_requester_rowan", role: "requester" },
  approver: { actor_id: "usr_manager_mara", role: "manager" },
  receiver: { actor_id: "usr_receiver_kim", role: "receiver" },
  category: "office_furniture",
  amount: { amount_minor: 478080, currency: "USD" },
  payee: { merchant_id: "spendwrit-supplier-a", verified_vendor: true, agentfacts_valid: true, ofac: "clear", payout_details_changed: false },
  quotes: { required_count: 3, compliant_count: 3, awarded_quote_hash: "4dk0kZYBH0Af3LQH2XoClK9j2pMXWq0XflDdyZgydKo" },
  price_reference: { unit_amount: { amount_minor: 25500, currency: "USD" }, band_low: { amount_minor: 18000, currency: "USD" }, band_high: { amount_minor: 36000, currency: "USD" } },
  history: { window_days: 14, aggregated_amount: { amount_minor: 0, currency: "USD" }, related_request_ids: [] },
  budget: { period: "2027-Q1", remaining: { amount_minor: 1200000, currency: "USD" } },
  flags: { kill_switch_active: false, solo_mode: false, strict_owner: false },
  policy_version: "policy-1.0.0",
  evaluated_at: "2027-01-12T17:20:00Z"
};
