/**
 * Purchases the policy allows within the requester's own limit ($500), with nobody's approval.
 *
 *   - What was allowed is on the signed award_made receipt: the policy's outcome, the check
 *     policy.within_requester_limit and the digest of exactly this award. A checkout starts only from
 *     that receipt, once it is sealed, and the mandate points to it. No approver is ever named.
 *   - An award made before this existed has no such receipt, so it is never bought afterwards.
 */
import { POLICY_ALLOWANCE_LIMIT, type Money, type PolicyOutcome, type Receipt, type ReceiptCheck, type Supplier } from "@spendwrit/contracts";
import { approvedActionDigest } from "@spendwrit/receipts";
import { APPROVAL_TTL_MS } from "./approvals.js";
import { signedValidUntil } from "./quotes.js";
import type { ReceiptLog, ReceiptScope } from "./receipts.js";
import type { Store } from "./store.js";

export const WITHIN_LIMIT: ReceiptCheck = { check: "policy.within_requester_limit", result: "pass", reason_code: "DOA_WITHIN_STAFF_LIMIT" };

export interface AwardFacts {
  award_id: string;
  request_id: string;
  supplier: Supplier;
  total: Money;
  lines: readonly { sku: string; title: string; quantity: number; unit_amount: Money }[];
  quote_hash: string;
  policy_decision_digest: string;
}

/** The digest of exactly this award: what an approver would sign for a larger purchase. */
export function awardDigest(a: AwardFacts): Promise<string> {
  return approvedActionDigest({
    merchant_id: a.supplier.merchant_id,
    amount: a.total,
    lines: a.lines.map(({ sku, title, quantity, unit_amount }) => ({ sku, title, quantity, unit_amount })),
    quote_hash: a.quote_hash,
    decision_digest: a.policy_decision_digest
  });
}

/** Is this an award the policy lets the requester make alone, inside the limit suppliers accept? */
export function withinLimit(decision: Pick<PolicyOutcome, "outcome">, total: Money): boolean {
  return decision.outcome === "APPROVE_WITHIN_LIMIT" && total.currency === POLICY_ALLOWANCE_LIMIT.currency && total.amount_minor <= POLICY_ALLOWANCE_LIMIT.amount_minor;
}

export interface Allowance {
  award: AwardFacts;
  scope: ReceiptScope;
  decision: PolicyOutcome;
  /** The signed award_made receipt. */
  receipt_id: string;
  /** From that receipt. */
  approved_action_digest: string;
  expires_at: string;
}

/** The allowance a purchase may be paid under, or null when there is none to act on. */
export async function loadAllowance(store: Store, receipts: ReceiptLog, requisition_id: string): Promise<Allowance | null> {
  const found = await store.getRequisition(requisition_id);
  const award = (await store.getAward(requisition_id)) as AwardFacts | null;
  const decision = await store.latestDecision(requisition_id);
  if (!found || !award || !decision || decision.stage !== "award" || decision.decision_digest !== award.policy_decision_digest || !withinLimit(decision, award.total)) return null;
  const scope: ReceiptScope = { org_id: found.requisition.org_id, demo_run: await store.demoRunOf(requisition_id) };
  await receipts.flush(scope);
  const row = await store.db
    .prepare("SELECT receipt_json FROM receipts WHERE request_id = ? AND event = 'award_made' AND org_id = ? AND demo_run = ?")
    .bind(award.request_id, scope.org_id, scope.demo_run)
    .first<{ receipt_json: string }>();
  const receipt = row ? (JSON.parse(row.receipt_json) as Receipt) : null;
  if (!receipt?.approved_action_digest || receipt.outcome !== "APPROVE_WITHIN_LIMIT" || receipt.subject.award_id !== award.award_id || !receipt.checks.some((c) => c.check === WITHIN_LIMIT.check && c.result === "pass")) return null;
  const quote = await store.db
    .prepare("SELECT jws, revised_jws FROM quotes WHERE requisition_id = ? AND merchant_id = ? AND compliant = 1 AND COALESCE(revised_quote_hash, quote_hash) = ?")
    .bind(requisition_id, award.supplier.merchant_id, award.quote_hash)
    .first<{ jws: string; revised_jws: string | null }>();
  const valid_until = quote && signedValidUntil(quote.revised_jws ?? quote.jws);
  if (!valid_until) return null;
  const expires = Math.min(Date.parse(receipt.recorded_at) + APPROVAL_TTL_MS, Date.parse(valid_until));
  return { award, scope, decision, receipt_id: receipt.receipt_id, approved_action_digest: receipt.approved_action_digest, expires_at: new Date(expires).toISOString() };
}
