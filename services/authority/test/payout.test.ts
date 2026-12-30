/** A supplier's signed payout details: what is accepted as an answer, and what a change does before an award. Synthetic data only. */
import type { ApprovalCard } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { signCompactJcs, signerFromJwk } from "../../supplier-kit/src/keys.js";
import { newPreviewQuoteKey } from "../../supplier-kit/src/preview.js";
import { payoutDigest, readPayout } from "../src/payout.js";
import type { Persona } from "../src/session.js";
import { FixtureSupplierClient, SUPPLIER_DIRECTORY } from "../src/suppliers.js";
import { CHAIRS, harness, MANAGER, REQUESTER, requestId, STAPLER, T0, type HarnessOptions } from "./harness.js";
import { PasskeyDevice } from "./passkey-device.js";
import { loadList } from "./sanctions-support.js";
import { expectSchema } from "./schemas.js";

const A = SUPPLIER_DIRECTORY["spendwrit-supplier-a"];
const KNOWN = "SYNTHETIC-PAYOUT-A-0001";
const NEW = "SYNTHETIC-PAYOUT-A-CHANGED-9999";
const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
const ALL = { supplier_ids: Object.keys(SUPPLIER_DIRECTORY) };
type Asked = { challenge_id: string; challenge: string };

describe("an answer", () => {
  async function read(change: Record<string, unknown> = {}, options: { typ?: string; known?: string | null; otherKey?: boolean } = {}) {
    const s = await signerFromJwk(await newPreviewQuoteKey("a"));
    const read_id = crypto.randomUUID();
    const payload = { merchant_id: A.merchant_id, account_ref: KNOWN, changed_at: "2026-12-01T00:00:00Z", read_id, iat: T0 / 1000, contract_version: "1.0.0", synthetic: true, ...change };
    const jws = await signCompactJcs({ alg: "ES256", kid: s.kid, typ: options.typ ?? "spendwrit-payout+jws" }, payload, s.privateKey);
    return readPayout({ jws, read_id }, [s.publicJwk], A, options.otherKey ? "another-key" : s.kid, options.known === undefined ? KNOWN : options.known, T0);
  }
  it("is the same or changed only by comparison with what was accepted", async () => {
    expect(await read()).toMatchObject({ result: "same", details: { account_ref: KNOWN } });
    expect(await read({ account_ref: NEW })).toMatchObject({ result: "changed", details: { account_ref: NEW, known_ref: KNOWN }, checks: expect.arrayContaining([{ check: "payout.unchanged", result: "fail", reason_code: "PAYEE_CHANGE_HOLD" }]) as unknown });
  });
  it.each([
    ["for another reading", { read_id: "6f1c1f2e-3b0a-4b52-9a51-3f7f2f0f9a10" }],
    ["about another supplier", { merchant_id: "spendwrit-supplier-b" }],
    ["too old", { iat: T0 / 1000 - 301 }],
    ["from the future", { iat: T0 / 1000 + 61 }],
    ["without a time", { iat: undefined }],
    ["with text in place of a reference", { account_ref: "pay me <b>here</b>" }],
    ["with a date that is none", { changed_at: "yesterday" }],
    ["not labelled synthetic", { synthetic: false }]
  ])("%s is refused", async (_, change) => {
    expect(await read(change)).toMatchObject({ result: "wrong_details", details: null });
  });
  it("is refused under another type label, with another key than the quote's, unread, or with nothing on record to compare", async () => {
    for (const typ of ["spendwrit-quote+jws", "spendwrit-agentfacts+jws"]) expect(await read({}, { typ })).toMatchObject({ result: "bad_signature", details: null });
    expect(await read({}, { otherKey: true })).toMatchObject({ result: "bad_signature" });
    expect(await read({}, { known: null })).toMatchObject({ result: "wrong_details" });
    expect(await readPayout(null, [], A, "k", KNOWN, T0)).toMatchObject({ result: "unreadable", checks: [{ check: "payout.read", result: "fail", reason_code: "PAYOUT_DETAILS_UNVERIFIED" }] });
  });
});

async function bought(options: HarnessOptions = {}) {
  const h = harness(options);
  const device = await PasskeyDevice.make();
  const registered = new Set<string>();
  const owner = (run?: string): Persona => ({ ...OWNER, ...(run ? { demo_run: run } : {}) });
  const buy = async (body: object = CHAIRS, run?: string, headers?: Record<string, string>) => {
    const persona = { ...REQUESTER, ...(run ? { demo_run: run } : {}) };
    const requisition_id = (await h.call("POST", "/api/requisitions", { persona, key: requestId(), body, ...(headers ? { headers } : {}) })).json!.requisition_id as string;
    const round = requestId();
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { persona, key: round, body: ALL });
    await h.settle();
    return { requisition_id, round, card: (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))?.card as ApprovalCard, summary: (await h.call("GET", `/api/requests/${round}/purchase`, { persona })).json! };
  };
  const answer = async (card: ApprovalCard, run?: string) => {
    if (!registered.has(run ?? "")) {
      await h.call("POST", "/api/passkeys", { persona: owner(run), body: await device.registration((await h.call("GET", "/api/passkeys/challenge", { persona: owner(run) })).json as unknown as Asked) });
      registered.add(run ?? "");
    }
    return device.answer((await h.call("GET", `/api/approvals/${card.card_id}/step-up-challenge`, { persona: owner(run) })).json as unknown as Asked);
  };
  const decide = (card: ApprovalCard, extra: object, persona: Persona = OWNER) => h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona, key: requestId(), body: { decision: "approve", decision_digest: card.gate.decision_digest, ...extra } });
  return { h, buy, answer, decide, owner };
}

describe("details that changed before the award", () => {
  it("hold a purchase a manager could approve until the owner confirms the change with a passkey", async () => {
    const t = await bought({ faults: "spendwrit-supplier-a:changed_payout" });
    const { card, summary } = await t.buy();
    expectSchema("approval-card", { ...card, status: "pending" });
    expect(card.gate).toMatchObject({ outcome: "ESCALATE_REVIEW", required_approver_role: "reviewer", step_up_required: true, reason_codes: expect.arrayContaining(["PAYEE_CHANGE_HOLD"]) as unknown });
    expect(card.payout_change).toEqual({ before: KNOWN, now: NEW, changed_at: "2026-12-01T00:00:00Z", test: false });
    expectSchema("purchase-summary", summary);
    expect((summary.quotes as { payout_check: string }[]).map((q) => q.payout_check)).toEqual(["changed", "same", "same"]);
    const asked = t.h.receipts.records.find((r) => r.event === "approval_requested")!;
    expect(asked).toMatchObject({ payout_details_digest: await payoutDigest(A.merchant_id, NEW), checks: expect.arrayContaining([{ check: "payout.unchanged", result: "fail", reason_code: "PAYEE_CHANGE_HOLD" }]) as unknown });

    expect((await t.decide(card, { payout_change_confirmed: true }, MANAGER)).status).toBe(403);
    const step_up = await t.answer(card);
    expect((await t.decide(card, { step_up })).json).toMatchObject({ status: 409, reason_code: "PAYEE_CHANGE_HOLD" });
    expect((await t.decide(card, { payout_change_confirmed: true })).json).toMatchObject({ status: 403, reason_code: "STEP_UP_PASSKEY_REQUIRED" });
    expect((await t.decide(card, { step_up, payout_change_confirmed: false })).status).toBe(400);
    expect(await t.h.count("payout_confirmations")).toBe(0);
    expect((await t.decide(card, { step_up, payout_change_confirmed: true })).status).toBe(201);
    const receipt = t.h.receipts.records.at(-1)!;
    expectSchema("receipt", receipt);
    expect(receipt).toMatchObject({ event: "approval_decided", payout_details_digest: await payoutDigest(A.merchant_id, NEW), sanctions_list: { status: "current" }, checks: expect.arrayContaining([{ check: "payout.change_confirmed", result: "pass" }, { check: "vendor.sanctions_list", result: "pass", reason_code: "OFAC_CLEAR" }]) as unknown });
    expect(await t.h.d1.prepare("SELECT account_ref, is_test, actor_id, receipt_id FROM payout_confirmations").first()).toEqual({ account_ref: NEW, is_test: 0, actor_id: OWNER.actor_id, receipt_id: receipt.receipt_id });
  });

  it("a supplier on the sanctions list since then is refused, with the change confirmed and the passkey given", async () => {
    const t = await bought({ faults: "spendwrit-supplier-a:changed_payout" });
    const { card } = await t.buy();
    const step_up = await t.answer(card);
    await loadList(t.h.d1, t.h.clock.now, ["SUPPLIER A OFFICE FURNITURE"]);
    expect((await t.decide(card, { step_up, payout_change_confirmed: true })).json).toMatchObject({ status: 409, reason_code: "OFAC_MATCH" });
    expect(await t.h.count("payout_confirmations")).toBe(0);
  });

  it("the passkey answers for the details on the card: the same card with others needs a new answer", async () => {
    const t = await bought({ faults: "spendwrit-supplier-a:changed_payout" });
    const { card } = await t.buy();
    const step_up = await t.answer(card);
    t.h.d1.db.exec("UPDATE approval_cards SET card_json = json_set(card_json, '$.payout_change.now', 'SYNTHETIC-PAYOUT-A-OTHER-0002')");
    expect((await t.decide(card, { step_up, payout_change_confirmed: true })).json).toMatchObject({ status: 403, detail: expect.stringContaining("another approval") as unknown });
  });

  it("once confirmed, are known in that demo run and in no other; the old ones are then the change", async () => {
    const t = await bought({ faults: "spendwrit-supplier-a:changed_payout" });
    const first = await t.buy(CHAIRS, "one");
    expect((await t.decide(first.card, { step_up: await t.answer(first.card, "one"), payout_change_confirmed: true }, t.owner("one"))).status).toBe(201);
    const wants = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, description: "Ergonomic office chairs, second floor" }] };
    const known = async (run: string) => ((await t.buy(wants, run)).summary.quotes as { supplier: { merchant_id: string }; payout_check: string }[]).find((q) => q.supplier.merchant_id === A.merchant_id)?.payout_check;
    const scope = (demo_run: string) => ({ org_id: OWNER.org_id, demo_run });
    const payouts = new (await import("../src/payout.js")).Payouts(t.h.d1);
    expect(await payouts.accepted(scope("one"), "req_other", A.merchant_id)).toBe(NEW);
    expect(await payouts.accepted(scope("two"), "req_other", A.merchant_id)).toBe(KNOWN);
    expect(await known("two")).toBe("changed");
  });

  it("a purchase that saw no change can still be approved after the owner confirmed one on another purchase", async () => {
    const faults: ReturnType<typeof FixtureSupplierClient.parseFaults> = {};
    const t = await bought({ suppliers: new FixtureSupplierClient(() => T0, faults) });
    const { card } = await t.buy();
    Object.assign(faults, { "spendwrit-supplier-a": "changed_payout", "spendwrit-supplier-b": "deny", "spendwrit-supplier-c": "deny" });
    const other = await t.buy(STAPLER);
    expect(other.card.payout_change).toMatchObject({ before: KNOWN, now: NEW });
    expect((await t.decide(other.card, { step_up: await t.answer(other.card), payout_change_confirmed: true })).status).toBe(201);
    // Before payment the supplier is asked again, and that answer is compared with the newer details.
    expect((await t.decide(card, {}, MANAGER)).status).toBe(201);
  });

  it("a denial works without confirming anything, and records nothing as known", async () => {
    const t = await bought({ faults: "spendwrit-supplier-a:changed_payout" });
    const { card } = await t.buy();
    expect((await t.h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: OWNER, key: requestId(), body: { decision: "deny", decision_digest: card.gate.decision_digest } })).status).toBe(201);
    expect(await t.h.count("payout_confirmations")).toBe(0);
  });

  it("a card without a change has nothing to confirm", async () => {
    const t = await bought();
    const { card } = await t.buy();
    expect(card.payout_change).toBeUndefined();
    expect((await t.decide(card, { payout_change_confirmed: true }, MANAGER)).status).toBe(400);
    expect((await t.decide(card, {}, MANAGER)).status).toBe(201);
  });

  it.each(["no_payout", "bad_payout"])("a supplier whose details can't be used is left out (%s)", async (fault) => {
    const t = await bought({ faults: `spendwrit-supplier-b:${fault}` });
    const { summary } = await t.buy(STAPLER);
    expect((summary.quotes as { status: string; payout_check: string; reason_codes: string[] }[]).at(-1)).toMatchObject({ status: "excluded", payout_check: fault === "no_payout" ? "unreadable" : "bad_signature", reason_codes: expect.arrayContaining(["PAYOUT_DETAILS_UNVERIFIED"]) as unknown });
  });
});
