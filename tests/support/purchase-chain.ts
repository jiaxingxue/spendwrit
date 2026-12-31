// A synthetic signed receipt chain of one purchase, with throwaway keys made at test time, for the
// Verifier's unit and browser tests. The shape follows what the authority records.
import type { Receipt } from "@spendwrit/contracts";
import { exportPublicJwk, generateEs256KeyPair } from "@spendwrit/mandates";
import { ReceiptChainWriter, buildJwks, exportChain, signApproval, type ReceiptDraft } from "@spendwrit/receipts";

export const CREATE_ID = "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60";
export const QUOTE_ID = "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d";
export const GOODS_ID = "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
const DIGEST = "6omp9Qpo2cP9ryrQqlFLFm2VIOg9VY7ZzdryvHWB-5k";
export type Ending = "paid" | "stopped" | "declined" | "denied" | "unknown" | "charged twice" | "no quotes" | "within limit" | "received" | "received by the approver" | "received twice" | "gift card, owner" | "gift card, manager" | "gift card, nobody" | "gift card, waiting";

const NEW_PAYOUT = "b7J0k2mQ1xYcV9sT4uW8zA3dE6fG5hI7jK0lM2nO4pQ";
/** After the first approval the payout details changed: how the owner dealt with that. */
export type Held = "confirmed" | "waiting" | "skipped" | "not confirmed" | "other details" | "by a manager" | "paid by others";
/** The supplier's payout details differ between the award and the payment, and the purchase itself was never held. */
export type Unheld = "never confirmed" | "confirmed on another purchase" | "confirmed there by a manager" | "reason only" | "nothing changed";

export async function purchaseChain(issuer: `https://${string}`, ending: Ending = "paid", prefix = "preview-buyer", method: "inbox" | "slack" | "inbox_passkey" = "inbox", test?: string, passkeyNeeded = false, held?: Held, unheld?: Unheld, earlier = false, later = false) {
  const [receipt, approval, mandate] = await Promise.all([generateEs256KeyPair(), generateEs256KeyPair(), generateEs256KeyPair()]);
  const kid = { receipt: `${prefix}-receipt-test`, approval: `${prefix}-approval-test`, mandate: `${prefix}-mandate-test` };
  const jwks = buildJwks([await exportPublicJwk(mandate.publicKey, { kid: kid.mandate }), await exportPublicJwk(receipt.publicKey, { kid: kid.receipt }), await exportPublicJwk(approval.publicKey, { kid: kid.approval })]);
  const writer = new ReceiptChainWriter("chn_synthetic_purchase", { kid: kid.receipt, privateKey: receipt.privateKey });
  let n = 0;
  const add = async (event: Receipt["event"], x: Partial<ReceiptDraft> = {}) => {
    const recorded_at = `2027-01-12T17:00:${String(n).padStart(2, "0")}Z`;
    await writer.append({
      receipt_id: `rcpt_synthetic_${String(n++).padStart(4, "0")}`, request_id: QUOTE_ID, event, actor: { actor_id: "svc_authority", role: "system" },
      amount: { amount_minor: 478080, currency: "USD" }, checks: [{ check: `test.${event}`, result: "pass" }],
      versions: { policy_version: "policy-1.0.0", model_version: "jev-prompts-1.0.0", runtime_version: "authority-0.1.0+0000000", contract_version: "1.0.0" },
      recorded_at, synthetic: true, ...x, subject: { requisition_id: "req_chairs_0001", ...x.subject },
    } as ReceiptDraft);
  };
  const fail = [{ check: "test.refused", result: "fail" as const }];
  const mandated = { subject: { mandate_id: "mdc_chairs_0001" }, approved_action_digest: DIGEST } as Partial<ReceiptDraft>;
  const network = { card_network: "simulated", card_network_label: "Simulated card network" } as Partial<ReceiptDraft>;

  // Another purchase of the same demo run, before this one or while it was still going on.
  const another = async () => { for (const event of ["requisition_created", "precheck_decided"] as const) await add(event, { request_id: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e", subject: { requisition_id: "req_other_0002" } }); };
  if (earlier) await another();
  await add("requisition_created", { request_id: CREATE_ID, amount: { amount_minor: 600000, currency: "USD" }, ...(test ? { checks: [{ check: test, result: "pass" }] } : {}) });
  await add("precheck_decided", { request_id: CREATE_ID });
  if (later) await another();
  await add("quotes_requested");
  if (ending === "no quotes") {
    await add("outcome_unknown", { checks: fail });
    return { chain: exportChain({ issuer, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), jwks };
  }
  await add("quote_received");
  const received = ending.startsWith("received");
  const alone = ending === "within limit" || ending === "gift card, nobody";
  const giftCard = ending.startsWith("gift card") ? { reason_codes: ["CASH_LIKE_NEEDS_OWNER"] } as Partial<ReceiptDraft> : {};
  await add("award_made", alone ? { outcome: "APPROVE_WITHIN_LIMIT", approved_action_digest: DIGEST, checks: [{ check: "policy.within_requester_limit", result: "pass", reason_code: "DOA_WITHIN_STAFF_LIMIT" }], ...giftCard } : { ...giftCard, ...(unheld ? { payout_details_digest: DIGEST } : {}), ...(unheld === "reason only" ? { reason_codes: ["PAYEE_CHANGE_HOLD"] } : {}) });
  if (!alone) await add("approval_requested", passkeyNeeded ? { outcome: "NEEDS_OWNER", reason_codes: ["DOA_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED"] } : {});
  if (ending === "gift card, waiting") return { chain: exportChain({ issuer, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), jwks };
  if (!alone) await add("approval_decided", { actor: passkeyNeeded || ending === "gift card, owner" ? { actor_id: "usr_owner_june", role: "owner" } : { actor_id: "usr_manager_mara", role: "manager" }, outcome: passkeyNeeded ? "NEEDS_OWNER" : "NEEDS_MANAGER", ...(passkeyNeeded && method === "inbox_passkey" ? { checks: [{ check: "approval.step_up", result: "pass", reason_code: "STEP_UP_PASSKEY_REQUIRED" }] } : {}), approved_action_digest: DIGEST, approver_signature: await signApproval(DIGEST, { kid: kid.approval, privateKey: approval.privateKey }, method, "2027-01-12T17:00:06Z"), ...(ending === "denied" ? { outcome: "BLOCK", checks: fail } : {}) });
  if (held) {
    const card = { subject: { card_id: "apc_held_0002" } };
    await add("approval_requested", { ...card, outcome: "ESCALATE_REVIEW", reason_codes: ["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED"], checks: [{ check: "payout.unchanged", result: "fail", reason_code: "PAYEE_CHANGE_HOLD" }], payout_details_digest: NEW_PAYOUT });
    if (held === "waiting") return { chain: exportChain({ issuer, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), jwks };
    if (held !== "skipped") await add("approval_decided", {
      ...card, actor: held === "by a manager" ? { actor_id: "usr_manager_mara", role: "manager" } : { actor_id: "usr_owner_june", role: "owner" }, outcome: "ESCALATE_REVIEW",
      checks: [{ check: "approval.step_up", result: "pass", reason_code: "STEP_UP_PASSKEY_REQUIRED" }, ...(held === "not confirmed" ? [] : [{ check: "payout.change_confirmed", result: "pass" as const }])],
      payout_details_digest: held === "other details" ? DIGEST : NEW_PAYOUT, approved_action_digest: DIGEST, approver_signature: await signApproval(DIGEST, { kid: kid.approval, privateKey: approval.privateKey }, "inbox_passkey", "2027-01-12T17:00:08Z")
    });
  }
  if (unheld?.startsWith("confirmed")) await add("approval_decided", {
    subject: { requisition_id: "req_other_0002", card_id: "apc_other_0002" }, outcome: "ESCALATE_REVIEW", payout_details_digest: NEW_PAYOUT,
    actor: unheld === "confirmed there by a manager" ? { actor_id: "usr_manager_mara", role: "manager" } : { actor_id: "usr_owner_june", role: "owner" }, checks: [{ check: "payout.change_confirmed", result: "pass" }],
    approved_action_digest: DIGEST, approver_signature: await signApproval(DIGEST, { kid: kid.approval, privateKey: approval.privateKey }, "inbox_passkey", "2027-01-12T17:00:08Z")
  });
  if (ending === "stopped") await add("checkout_signed", { outcome: "BLOCK", checks: fail });
  if (ending !== "stopped" && ending !== "denied") {
    await add("checkout_signed", held ? { checks: [{ check: "payout.unchanged", result: "pass" }], payout_details_digest: held === "paid by others" ? DIGEST : NEW_PAYOUT } : unheld ? { payout_details_digest: unheld === "nothing changed" || unheld === "reason only" ? DIGEST : NEW_PAYOUT } : {});
    await add("mandate_issued", mandated);
    await add("card_minted", { ...mandated, ...network });
    if (ending === "unknown") await add("outcome_unknown", { ...mandated, checks: fail });
    else await add("authorization_decided", { ...mandated, ...network, ...(ending === "declined" ? { checks: fail } : {}) });
    if (ending === "charged twice") await add("authorization_decided", { ...mandated, ...network, checks: fail });
    if (ending === "paid" || alone || received || ending.startsWith("gift card")) await add("order_confirmed", { ...mandated, ...network });
    const goods = { actor: ending === "received by the approver" ? { actor_id: "usr_manager_mara", role: "receiver" } : { actor_id: "usr_receiver_kim", role: "receiver" }, request_id: GOODS_ID } as Partial<ReceiptDraft>;
    if (received) await add("goods_received", goods);
    if (ending === "received twice") await add("goods_received", goods);
  }
  return { chain: exportChain({ issuer, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z" }), jwks };
}
