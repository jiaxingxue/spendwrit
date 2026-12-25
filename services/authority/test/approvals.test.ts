/** The approver inbox: cards, who may decide, exactly one decision, signed receipts. Synthetic data only. */
import type { ApprovalCard, ChainExport, PolicyEngine, PolicyOutcome } from "@spendwrit/contracts";
import { approvedActionDigest, approvedActionFromCard, verifyChain } from "@spendwrit/receipts";
import { describe, expect, it } from "vitest";
import { CHAIRS, harness, MANAGER, RECEIVER, REQUESTER, requestId, STAPLER, type HarnessOptions } from "./harness.js";
import { validatorFor } from "../../../packages/contracts/test/helpers.js";
import type { Persona } from "../src/session.js";
import { validateApprovalAction } from "../src/validate.js";
import { expectSchema } from "./schemas.js";

const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
const DIGEST = "A".repeat(43);

/** A pending chairs purchase: $4,780.80 at Supplier A, needs a manager. */
async function pending(options: HarnessOptions = {}, body: object = CHAIRS, persona: Persona = REQUESTER) {
  const h = harness(options);
  const created = await h.call("POST", "/api/requisitions", { persona, key: requestId(), body });
  const requisition_id = created.json!.requisition_id as string;
  const round = requestId();
  await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { persona, key: round, body: ALL });
  await h.settle();
  const row = await h.approvals.cards.forRequisition(requisition_id, h.clock.now);
  const card = row?.card as ApprovalCard;
  const decide = (who: Persona, decision: "approve" | "deny", extra: { key?: string; digest?: string; body?: object } = {}) =>
    h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: who, key: extra.key ?? requestId(), body: { decision, decision_digest: extra.digest ?? card.gate.decision_digest, ...extra.body } });
  const status = async () => (await h.call("GET", `/api/requests/${round}/status`, { persona })).json!;
  return { h, card, row, round, requisition_id, decide, status };
}

/** Changes what the rules say at the approval stage only. */
const atApproval = (change: Partial<PolicyOutcome>) => (engine: PolicyEngine): PolicyEngine => ({
  ...engine,
  evaluate: async (input) => {
    const real = await engine.evaluate(input);
    return input.stage === "approval" ? { ...real, ...change } : real;
  }
});

describe("approval cards", () => {
  it("an award that needs a manager makes one card from the signed quote and the decision", async () => {
    const { h, card, status } = await pending();
    const inbox = await h.call("GET", "/api/approvals", { persona: MANAGER });
    expect(inbox.status).toBe(200);
    expect(inbox.json!.items).toHaveLength(1);
    const shown = (inbox.json!.items as ApprovalCard[])[0]!;
    expectSchema("approval-card", shown);
    expect(shown).toMatchObject({
      status: "pending",
      signed_fields: { payee: { merchant_id: "spendwrit-supplier-a" }, amount: { amount_minor: 478080, currency: "USD" } },
      gate: { outcome: "NEEDS_MANAGER", required_approver_role: "manager", step_up_required: false, requester_id: "usr_requester_rowan" },
      agent_note: { label: "agent's note, not verified", collapsed: true }
    });
    const quote = await h.d1.prepare("SELECT revised_quote_hash FROM quotes WHERE merchant_id = 'spendwrit-supplier-a'").first<{ revised_quote_hash: string }>();
    expect(shown.signed_fields.quote_hash).toBe(quote!.revised_quote_hash);
    expect((await h.call("GET", `/api/approvals/${card.card_id}`)).json).toEqual(shown);
    expect(await status()).toMatchObject({ state: "pending_approval", next: "manager" });
    expect(h.receipts.records.at(-1)).toMatchObject({ event: "approval_requested", subject: { card_id: card.card_id } });
  });

  it("a purchase within the staff limit needs no card", async () => {
    const { h, row } = await pending({}, STAPLER);
    expect(row).toBeNull();
    expect((await h.call("GET", "/api/approvals", { persona: MANAGER })).json).toEqual({ items: [] });
  });

  it("lists only to people who may decide, in the same demo run", async () => {
    const { h, card } = await pending();
    const items = async (persona: Persona) => ((await h.call("GET", "/api/approvals", { persona })).json!.items as unknown[]).length;
    expect(await items(MANAGER)).toBe(1);
    expect(await items(OWNER)).toBe(1);
    expect(await items(REQUESTER)).toBe(0);
    expect(await items(RECEIVER)).toBe(0);
    const stranger = { ...MANAGER, demo_run: "run_someone_else" };
    expect(await items(stranger)).toBe(0);
    expect((await h.call("GET", `/api/approvals/${card.card_id}`, { persona: stranger })).status).toBe(404);
    expect((await h.call("GET", "/api/approvals?status=nope", { persona: MANAGER })).status).toBe(400);
    expect((await h.call("GET", "/api/approvals", { persona: null })).status).toBe(401);
  });
});

describe("deciding a card", () => {
  it("a manager approves: signed receipt, state approved, and the whole chain verifies", async () => {
    const { h, card, row, round, decide, status } = await pending();
    const res = await decide(MANAGER, "approve", { body: { comment: "Fine for the new office" } });
    expect(res.status).toBe(201);
    expectSchema("write-ack", res.json);
    expect(res.json).toMatchObject({ action: "approval_decision", state: "approved", replayed: false });
    expect(await status()).toMatchObject({ state: "approved", next: "system", outcome: "NEEDS_MANAGER" });

    const receipt = h.receipts.records.at(-1)!;
    expectSchema("receipt", receipt);
    expect(receipt).toMatchObject({ event: "approval_decided", actor: { actor_id: MANAGER.actor_id, role: "manager" }, outcome: "NEEDS_MANAGER", reason_codes: ["APPROVAL_GRANTED"], approver_signature: { method: "inbox" } });
    expect(receipt.approved_action_digest).toBe(await approvedActionDigest(approvedActionFromCard(card)));
    expect(receipt.approved_action_digest).toBe(row!.approved_action_digest);

    const keys = h.receipts.signingKeys;
    const chain = (await h.receipts.export({ org_id: "org_juniper_bakery", demo_run: "default" }, { issuer: "https://spendwrit-buyer.pages.dev", exported_at: "2027-01-13T17:10:00Z" })) as ChainExport;
    const report = await verifyChain(chain, { jwks: { keys: await keys.publicEs256() }, receiptKids: [(await keys.signer("receipt"))!.kid], approverKids: [(await keys.signer("approval"))!.kid] });
    expect(report.breaks).toEqual([]);
    expect(report.receipt_checks.filter((c) => c.check === "approver_signature" && c.result === "pass")).toHaveLength(1);
    expect((await h.call("GET", "/api/approvals?status=approved", { persona: MANAGER })).json!.items).toHaveLength(1);
    expect(round).toBe(card.request_id);
  });

  it("nobody approves or denies their own request, and only the right role decides", async () => {
    const { h, decide } = await pending();
    const promoted = { ...MANAGER, actor_id: REQUESTER.actor_id };
    for (const decision of ["approve", "deny"] as const) {
      expect((await decide(REQUESTER, decision)).json).toMatchObject({ status: 403, reason_code: "SOD_SELF_APPROVAL" });
      expect((await decide(promoted, decision)).json).toMatchObject({ status: 403, reason_code: "SOD_SELF_APPROVAL" });
      expect((await decide(RECEIVER, decision)).status).toBe(403);
      expect((await decide({ ...MANAGER, demo_run: "run_someone_else" }, decision)).status).toBe(404);
    }
    expect(await h.count("approval_decisions")).toBe(0);
  });

  it("Cedar's separation-of-duties answer at the approval stage is final", async () => {
    const { decide } = await pending({ engine: atApproval({ outcome: "BLOCK", reason_codes: ["SOD_SELF_APPROVAL"] }) });
    expect((await decide(MANAGER, "approve")).json).toMatchObject({ status: 403, reason_code: "SOD_SELF_APPROVAL" });
  });

  it("refuses a stale decision digest and a malformed body", async () => {
    const { h, card, decide } = await pending();
    expect((await decide(MANAGER, "approve", { digest: DIGEST })).json).toMatchObject({ status: 409, reason_code: "PRICE_RISE_RECONFIRM" });
    const ok = { decision: "approve", decision_digest: DIGEST };
    const schema = validatorFor("approval-action");
    const step_up = { method: "webauthn_passkey", credential_id: "c".repeat(16), challenge_id: "chl_test0001", assertion: { client_data_json: "aa", authenticator_data: "aa", signature: "aa" } };
    for (const body of [ok, { ...ok, step_up }, { ...ok, comment: "x".repeat(500) }, { ...ok, decision: "maybe" }, { ...ok, approver_id: "usr_owner_june" }, { ...ok, decision_digest: "x" }, { ...ok, comment: "x".repeat(501) }, { ...ok, step_up: {} }, { ...ok, step_up: { ...step_up, demo: true } }, { ...ok, step_up: { ...step_up, assertion: { ...step_up.assertion, signature: "+" } } }, {}, [], null]) {
      expect(validateApprovalAction(body).ok, JSON.stringify(body)).toBe(schema(body));
    }
    expect((await h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: MANAGER, key: requestId(), body: { ...ok, approver_id: "usr_owner_june" } })).status).toBe(400);
    expect((await h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: MANAGER, body: ok })).status).toBe(400);
    expect(await h.count("approval_decisions")).toBe(0);
  });

  it("replays the same request, refuses the key for anything else, and allows one decision only", async () => {
    const { h, decide } = await pending();
    const key = requestId();
    const first = await decide(MANAGER, "approve", { key });
    expect((await decide(MANAGER, "approve", { key })).json).toEqual({ ...first.json, replayed: true });
    expect((await decide(MANAGER, "deny", { key })).json).toMatchObject({ status: 409, reason_code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await decide(OWNER, "approve", { key })).json).toMatchObject({ status: 409, reason_code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await decide(OWNER, "deny")).json).toMatchObject({ status: 409, reason_code: "APPROVAL_GRANTED" });
    expect(h.receipts.records.filter((r) => r.event === "approval_decided")).toHaveLength(1);
  });

  it("two people deciding at once: one wins, the other is told, and only one receipt exists", async () => {
    const { h, decide } = await pending();
    const results = await Promise.all([decide(MANAGER, "approve"), decide(OWNER, "deny"), decide(OWNER, "approve"), decide(MANAGER, "deny")]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(h.receipts.records.filter((r) => r.event === "approval_decided")).toHaveLength(1);
    expect(await h.count("receipt_outbox")).toBe(0);
  });

  it("a denial stops the purchase, frees the budget and never signs the purchase itself", async () => {
    const { h, row, decide, status } = await pending();
    expect((await decide(MANAGER, "deny")).json).toMatchObject({ state: "denied" });
    expect(await status()).toMatchObject({ state: "denied", next: "requester" });
    const receipt = h.receipts.records.at(-1)!;
    expectSchema("receipt", receipt);
    expect(receipt).toMatchObject({ event: "approval_decided", outcome: "BLOCK", reason_codes: ["APPROVAL_DENIED"] });
    expect(receipt.approved_action_digest).not.toBe(row!.approved_action_digest);
    expect(await h.d1.prepare("SELECT approver_signature_json AS s FROM approval_decisions").first()).toEqual({ s: null });
    expect(await h.d1.prepare("SELECT active FROM spend_records").first()).toEqual({ active: 0 });
  });

  it("an expired card can't be approved, and its purchase ends", async () => {
    const { h, card, decide, status } = await pending();
    h.clock.now = Date.parse(card.expires_at);
    // The status read alone finds it.
    expect(await status()).toMatchObject({ state: "denied", next: "requester", reason_codes: expect.arrayContaining(["APPROVAL_EXPIRED"]) as unknown });
    expect((await decide(MANAGER, "approve")).json).toMatchObject({ status: 409, reason_code: "APPROVAL_EXPIRED" });
    expect((await h.call("GET", "/api/approvals?status=expired", { persona: MANAGER })).json!.items).toHaveLength(1);
    expect(await h.count("approval_decisions")).toBe(1);
  });

  it("a card that expires while the rules run is not approved", async () => {
    let late = () => {};
    const { h, card, decide } = await pending({ engine: (engine) => ({ ...engine, evaluate: async (input) => { if (input.stage === "approval") late(); return engine.evaluate(input); } }) });
    late = () => { h.clock.now = Date.parse(card.expires_at); };
    expect((await decide(MANAGER, "approve")).json).toMatchObject({ status: 409, reason_code: "APPROVAL_EXPIRED" });
    expect(h.receipts.records.filter((r) => r.event === "approval_decided")).toHaveLength(0);
  });

  it("an expired purchase stops counting as spend even if nobody opened its card", async () => {
    const { h, card } = await pending();
    h.clock.now = Date.parse(card.expires_at) + 1000;
    const next = await h.call("POST", "/api/requisitions", { key: requestId(), body: { ...CHAIRS, budget_cap: { amount_minor: 300000, currency: "USD" }, need_by: "2027-02-10" } });
    const decision = await h.call("GET", `/api/requisitions/${next.json!.requisition_id as string}/decision`);
    expect(decision.json).toMatchObject({ outcome: "NEEDS_MANAGER" });
    expect(await h.d1.prepare("SELECT COUNT(*) AS n FROM spend_records WHERE active = 1").first()).toEqual({ n: 1 });
  });

  it("a solo owner can't deny their own purchase while solo mode is off", async () => {
    const solo: Persona = { actor_id: "usr_owner_june", role: "solo_owner", org_id: "org_juniper_bakery" };
    const { h, decide } = await pending({}, CHAIRS, solo);
    expect((await decide(solo, "deny")).json).toMatchObject({ status: 403, reason_code: "SOD_SELF_APPROVAL" });
    expect((await h.call("GET", "/api/approvals", { persona: solo })).json).toEqual({ items: [] });
  });

  it("the card never outlives the supplier's quote", async () => {
    const { h, card } = await pending();
    const { jws } = (await h.d1.prepare("SELECT revised_jws AS jws FROM quotes WHERE merchant_id = 'spendwrit-supplier-a'").first<{ jws: string }>())!;
    const signed = JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()) as { valid_until: string };
    expect(card.expires_at).toBe(signed.valid_until);
  });

  it("the kill switch stops an approval but not a denial", async () => {
    const { h, decide } = await pending();
    h.d1.db.exec("UPDATE org_settings SET kill_switch_active = 1");
    expect((await decide(MANAGER, "approve")).json).toMatchObject({ status: 409, reason_code: "KILL_SWITCH_ACTIVE" });
    expect((await decide(MANAGER, "deny")).status).toBe(201);
  });

  it("refuses when the rules now ask for a higher role, or for a passkey", async () => {
    const higher = await pending({ engine: atApproval({ outcome: "NEEDS_OWNER", reason_codes: ["SPLIT_AGGREGATED"] }) });
    expect((await higher.decide(MANAGER, "approve")).json).toMatchObject({ status: 409, reason_code: "SPLIT_AGGREGATED" });
    const passkey = await pending({ engine: atApproval({ step_up_required: true }) });
    expect((await passkey.decide(MANAGER, "approve")).json).toMatchObject({ status: 403, reason_code: "STEP_UP_PASSKEY_REQUIRED" });
    const claimed = { step_up: { method: "webauthn_passkey", credential_id: "c".repeat(16), challenge_id: "chl_test0001", assertion: { client_data_json: "aa", authenticator_data: "aa", signature: "aa" } } };
    expect((await passkey.decide(MANAGER, "approve", { body: claimed })).json).toMatchObject({ status: 403, reason_code: "STEP_UP_PASSKEY_REQUIRED" });
    expect(await passkey.h.count("approval_decisions")).toBe(0);
  });

  it("decides nothing without an approval key", async () => {
    const { h, decide } = await pending({ approvalKeys: { signer: async () => null } });
    expect((await decide(MANAGER, "approve")).status).toBe(503);
    expect(await h.count("approval_decisions")).toBe(0);
  });
});
