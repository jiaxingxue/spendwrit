/** The owner's passkey: whose device, for which approval, how often, and what it can never do. Synthetic data only. */
import type { ApprovalCard, PolicyEngine, PolicyOutcome } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { CHALLENGE_TTL_MS, MAX_PASSKEYS } from "../src/passkeys.js";
import type { Persona } from "../src/session.js";
import { CHAIRS, harness, MANAGER, REQUESTER, requestId, type HarnessOptions } from "./harness.js";
import { PasskeyDevice, type Bend } from "./passkey-device.js";
import { componentValidator, expectSchema } from "./schemas.js";

const OWNER: Persona = { actor_id: "usr_owner_june", role: "owner", org_id: "org_juniper_bakery" };
/** $5,976.00 at Supplier A: over the manager's $5,000. */
const BIG = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, quantity: 25 }], budget_cap: { amount_minor: 700000, currency: "USD" } };
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
type Asked = { challenge_id: string; challenge: string; credential_ids: string[] };

const atApproval = (change: Partial<PolicyOutcome>) => (engine: PolicyEngine): PolicyEngine => ({
  ...engine,
  evaluate: async (input) => ({ ...(await engine.evaluate(input)), ...(input.stage === "approval" ? change : {}) })
});

async function big(options: HarnessOptions = {}, persona: Persona = REQUESTER) {
  const h = harness(options);
  const buy = async (body: object = BIG, who = persona) => {
    const requisition_id = (await h.call("POST", "/api/requisitions", { persona: who, key: requestId(), body })).json!.requisition_id as string;
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { persona: who, key: requestId(), body: ALL });
    await h.settle();
    return (await h.approvals.cards.forRequisition(requisition_id, h.clock.now))?.card as ApprovalCard;
  };
  const register = async (device: PasskeyDevice, who = OWNER, bend: Bend = {}) => {
    const asked = (await h.call("GET", "/api/passkeys/challenge", { persona: who })).json as unknown as Asked;
    return h.call("POST", "/api/passkeys", { persona: who, body: await device.registration(asked, bend) });
  };
  const ask = async (card: ApprovalCard, who = OWNER) => (await h.call("GET", `/api/approvals/${card.card_id}/step-up-challenge`, { persona: who })) as { status: number; json: unknown };
  const approve = (card: ApprovalCard, step_up?: unknown, who = OWNER, key = requestId()) =>
    h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: who, key, body: { decision: "approve", decision_digest: card.gate.decision_digest, ...(step_up ? { step_up } : {}) } });
  const answer = async (card: ApprovalCard, device: PasskeyDevice, bend: Bend = {}) => device.answer((await ask(card)).json as Asked, bend);
  return { h, buy, register, ask, approve, answer };
}

const REFUSED = { status: 403, reason_code: "STEP_UP_PASSKEY_REQUIRED" };

describe("an approval over $5,000", () => {
  it.each([-7, -257] as const)("is given by the owner's registered device (algorithm %i), and the signed receipt says so", async (alg) => {
    const t = await big();
    const card = await t.buy();
    expect(card.gate).toMatchObject({ outcome: "NEEDS_OWNER", required_approver_role: "owner", step_up_required: true });
    const device = await PasskeyDevice.make(undefined, alg);
    const registered = await t.register(device);
    expect(registered).toMatchObject({ status: 201, json: { credential_id: device.credential_id } });
    const asked = await t.ask(card);
    expect(componentValidator("StepUpChallenge")(asked.json)).toBe(true);
    expect(asked.json).toMatchObject({ rp_id: "spendwrit-buyer.pages.dev", demo_authenticator: false, credential_ids: [device.credential_id] });
    const done = await t.approve(card, await device.answer(asked.json as Asked));
    expect(done).toMatchObject({ status: 201, json: { state: "approved" } });
    const receipt = t.h.receipts.records.at(-1)!;
    expectSchema("receipt", receipt);
    expect(receipt).toMatchObject({ event: "approval_decided", actor: { role: "owner" }, outcome: "NEEDS_OWNER", approver_signature: { method: "inbox_passkey" } });
    expect(receipt.checks).toContainEqual({ check: "approval.step_up", result: "pass", reason_code: "STEP_UP_PASSKEY_REQUIRED" });
    expect(await t.h.count("passkey_approvals")).toBe(1);
  });

  it("passes the sanctions check too: the receipt shows both, and a newly listed supplier or an old list refuses it before the passkey is used", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const step_up = await t.answer(card, device);
    for (const [change, undo, reason_code] of [
      ["UPDATE sanctions_results SET result = 'match', entries_json = '[900001]'", "UPDATE sanctions_results SET result = 'clear', entries_json = '[]'", "OFAC_MATCH"],
      ["UPDATE sanctions_results SET result = 'grey_band', entries_json = '[900001]'", "UPDATE sanctions_results SET result = 'clear', entries_json = '[]'", "OFAC_GREY_BAND"],
      ["UPDATE sanctions_list SET checked_at = replace(checked_at, '2027', '2026')", "UPDATE sanctions_list SET checked_at = replace(checked_at, '2026', '2027')", "OFAC_LIST_UNAVAILABLE"]
    ] as const) {
      t.h.d1.db.exec(change);
      expect((await t.approve(card, step_up)).json).toMatchObject({ reason_code });
      t.h.d1.db.exec(undo);
    }
    expect(await t.h.count("passkey_approvals")).toBe(0);
    expect((await t.approve(card, step_up)).status).toBe(201);
    expect(t.h.receipts.records.at(-1)).toMatchObject({ event: "approval_decided", sanctions_list: { status: "current" } });
    expect(t.h.receipts.records.at(-1)!.checks).toEqual(expect.arrayContaining([
      { check: "approval.step_up", result: "pass", reason_code: "STEP_UP_PASSKEY_REQUIRED" },
      { check: "vendor.sanctions_list", result: "pass", reason_code: "OFAC_CLEAR" }
    ]));
  });

  it("is refused without a passkey, for a manager, and with a device nobody registered; a denial needs none", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    expect((await t.approve(card)).json).toMatchObject(REFUSED);
    expect((await t.approve(card, await t.answer(card, device))).json).toMatchObject(REFUSED);
    await t.register(device);
    expect((await t.ask(card, MANAGER)).status).toBe(403);
    expect((await t.approve(card, await t.answer(card, device), MANAGER)).status).toBe(403);
    expect(await t.h.count("approval_decisions")).toBe(0);
    const deny = { decision: "deny", decision_digest: card.gate.decision_digest };
    expect((await t.h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: OWNER, key: requestId(), body: deny })).status).toBe(201);
  });

  it.each<[string, Bend]>([
    ["another site's page", { origin: "https://spendwrit-buyer.pages.dev.example.com" }],
    ["another site's passkey", { rp_id: "example.com" }],
    ["a page inside another page", { crossOrigin: true }],
    ["a registration, not an approval", { type: "webauthn.create" }],
    ["another question", { challenge: "A".repeat(43) }],
    ["a device that didn't check the person", { flags: 0x01 }],
    ["a device with nobody there", { flags: 0x04 }]
  ])("is refused for %s", async (_, bend) => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    expect((await t.approve(card, await t.answer(card, device, bend))).json).toMatchObject(REFUSED);
    expect(await t.h.count("approval_decisions")).toBe(0);
  });

  it("is refused when any part of the signed answer was changed or the signature is not a signature", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    const other = await PasskeyDevice.make();
    await t.register(device);
    const good = await t.answer(card, device);
    const counted = await device.answer((await t.ask(card)).json as Asked, { sign_count: 9 });
    const foreign = { ...(await other.answer((await t.ask(card)).json as Asked)), credential_id: device.credential_id };
    for (const bad of [foreign, { ...good, assertion: { ...good.assertion, authenticator_data: counted.assertion.authenticator_data } }, ...["AAAA", "MAA", "MAYCAQECAQE", "A"].map((signature) => ({ ...good, assertion: { ...good.assertion, signature } }))]) {
      expect((await t.approve(card, bad)).json).toMatchObject(REFUSED);
    }
    expect((await t.approve(card, good)).status).toBe(201);
  });

  it("an answer counts for its own card only, once, for five minutes", async () => {
    const t = await big();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const first = await t.buy();
    // The same purchase again after a reset of the spend, so that only the card differs.
    t.h.d1.db.exec("UPDATE spend_records SET active = 0");
    const second = await t.buy();
    const forFirst = await t.answer(first, device);
    expect((await t.approve(second, forFirst)).json).toMatchObject(REFUSED);
    const late = await t.answer(second, device);
    t.h.clock.now += CHALLENGE_TTL_MS;
    expect((await t.approve(second, late)).json).toMatchObject(REFUSED);
    const key = requestId();
    const used = await t.answer(second, device);
    expect((await t.approve(second, used, OWNER, key)).status).toBe(201);
    expect((await t.approve(second, used, OWNER, key)).json).toMatchObject({ replayed: true });
    expect((await t.approve(second, used)).status).toBe(409);
    await expect(t.h.passkeys.verify(OWNER, second.card_id, "x", used, requestId())).rejects.toThrow(/another approval/);
    expect(await t.h.count("passkey_approvals")).toBe(1);
  });

  it("two approvals with the same answer at once: one counts", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const step_up = await t.answer(card, device);
    const results = await Promise.all([t.approve(card, step_up), t.approve(card, step_up)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await t.h.count("passkey_approvals")).toBe(1);
  });

  it("a different amount, supplier, item or quote than the one the device was asked about is refused", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const original = JSON.stringify(card);
    const changes: ((c: ApprovalCard) => void)[] = [(c) => { c.signed_fields.amount.amount_minor += 1; }, (c) => { c.signed_fields.payee.merchant_id = "spendwrit-supplier-b"; }, (c) => { c.signed_fields.lines[0]!.quantity += 1; }, (c) => { c.signed_fields.quote_hash = "B".repeat(43); }];
    for (const change of changes) {
      const step_up = await t.answer(card, device);
      const changed = JSON.parse(original) as ApprovalCard;
      change(changed);
      await t.h.d1.prepare("UPDATE approval_cards SET card_json = ?").bind(JSON.stringify(changed)).run();
      expect((await t.approve(card, step_up)).json).toMatchObject({ ...REFUSED, detail: expect.stringMatching(/another approval/) as unknown });
      await t.h.d1.prepare("UPDATE approval_cards SET card_json = ?").bind(original).run();
    }
    expect(await t.h.count("approval_decisions")).toBe(0);
  });
});

describe("a gift card under $500", () => {
  it("goes to the owner, and is approved with the passkey only", async () => {
    const t = await big();
    const card = await t.buy({ items: [{ description: "$50 gift cards for staff", quantity: 1, requirements: [] }], budget_cap: { amount_minor: 45_000, currency: "USD" }, need_by: "2027-01-30" });
    expect(card).toMatchObject({ signed_fields: { amount: { amount_minor: 24_900 } }, gate: { outcome: "NEEDS_OWNER", required_approver_role: "owner", step_up_required: true, reason_codes: expect.arrayContaining(["CASH_LIKE_NEEDS_OWNER", "STEP_UP_PASSKEY_REQUIRED"]) } });
    const device = await PasskeyDevice.make();
    await t.register(device);
    expect((await t.approve(card)).json).toMatchObject(REFUSED);
    expect((await t.approve(card, await t.answer(card, device), MANAGER)).status).toBe(403);
    expect(await t.approve(card, await t.answer(card, device))).toMatchObject({ status: 201, json: { state: "approved" } });
    expect(t.h.receipts.records.findLast((r) => r.event === "approval_decided")).toMatchObject({ actor: { role: "owner" }, outcome: "NEEDS_OWNER", approver_signature: { method: "inbox_passkey" }, checks: expect.arrayContaining([{ check: "approval.step_up", result: "pass", reason_code: "STEP_UP_PASSKEY_REQUIRED" }]) });
  });
});

describe("what a passkey can't do", () => {
  it.each<[string, Partial<PolicyOutcome>, number]>([
    ["the rules now block it", { outcome: "BLOCK", reason_codes: ["BUDGET_EXCEEDED"] }, 409],
    ["the owner asked for it", { outcome: "BLOCK", reason_codes: ["SOD_SELF_APPROVAL"] }, 403],
    ["it depends on solo mode's waiting time", { reason_codes: ["DOA_NEEDS_OWNER", "SOLO_COOLING_OFF"] }, 403]
  ])("approve a purchase when %s", async (_, change, status) => {
    const t = await big({ engine: atApproval(change) });
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    expect((await t.approve(card, await t.answer(card, device))).status).toBe(status);
    expect(await t.h.count("passkey_approvals")).toBe(0);
  });

  it("release changed payout details that nobody confirmed; a denial works", async () => {
    const t = await big();
    t.h.d1.db.exec("UPDATE vendors SET payout_details_changed = 1");
    const card = await t.buy();
    expect(card.gate.reason_codes).toEqual(expect.arrayContaining(["PAYEE_CHANGE_HOLD", "STEP_UP_PASSKEY_REQUIRED"]));
    const device = await PasskeyDevice.make();
    await t.register(device);
    expect((await t.approve(card, await t.answer(card, device))).json).toMatchObject({ status: 409, reason_code: "PAYEE_CHANGE_HOLD" });
    expect(await t.h.count("passkey_approvals")).toBe(0);
    const deny = { decision: "deny", decision_digest: card.gate.decision_digest };
    expect((await t.h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: OWNER, key: requestId(), body: deny })).status).toBe(201);
  });

  it("get past the kill switch, or give a blocked purchase a card", async () => {
    const t = await big();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const card = await t.buy();
    const step_up = await t.answer(card, device);
    // A second one goes over the quarter's budget or the split limit: blocked, so there is nothing to approve.
    expect(await t.buy()).toBeUndefined();
    t.h.d1.db.exec("UPDATE org_settings SET kill_switch_active = 1");
    expect((await t.approve(card, step_up)).json).toMatchObject({ status: 409, reason_code: "KILL_SWITCH_ACTIVE" });
  });

  it("count in Slack", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device);
    const body = { decision: "approve", decision_digest: card.gate.decision_digest, step_up: await t.answer(card, device) };
    await expect(t.h.approvals.decide(OWNER, requestId(), card.card_id, body, "slack")).rejects.toMatchObject({ kind: "stepUpRequired", message: expect.stringMatching(/only be given on the site/) as unknown });
    expect(await t.h.count("approval_decisions")).toBe(0);
  });

  it("be asked for a card that needs none, or one that is closed", async () => {
    const t = await big();
    const small = await t.buy(CHAIRS);
    expect((await t.ask(small)).status).toBe(400);
    t.h.d1.db.exec("UPDATE spend_records SET active = 0");
    const card = await t.buy();
    t.h.clock.now = Date.parse(card.expires_at);
    expect((await t.ask(card)).status).toBe(409);
  });
});

describe("registering a device", () => {
  it("is for the owner of that run only, and other runs never see it", async () => {
    const t = await big();
    const mine = { ...OWNER, demo_run: "run_mine" };
    const theirs = { ...OWNER, demo_run: "run_theirs" };
    const device = await PasskeyDevice.make();
    for (const who of [REQUESTER, MANAGER, { ...OWNER, role: "solo_owner" as const }]) expect((await t.h.call("GET", "/api/passkeys/challenge", { persona: who })).status).toBe(403);
    const asked = (await t.h.call("GET", "/api/passkeys/challenge", { persona: mine })).json as unknown as Asked;
    expect(componentValidator("PasskeyRegistrationChallenge")(asked)).toBe(true);
    const body = await device.registration(asked);
    expect(componentValidator("PasskeyRegistration")(body)).toBe(true);
    expect((await t.h.call("POST", "/api/passkeys", { persona: theirs, body })).status).toBe(403);
    expect((await t.h.call("POST", "/api/passkeys", { persona: mine, body })).status).toBe(201);
    const card = await t.buy(BIG, { ...REQUESTER, demo_run: "run_theirs" });
    const question = (await t.ask(card, theirs)).json as Asked;
    expect(question.credential_ids).toEqual([]);
    expect((await t.approve(card, await device.answer(question), theirs)).json).toMatchObject(REFUSED);
  });

  it("answers one question once, in time, with a checked person, up to a limit", async () => {
    const t = await big();
    const device = await PasskeyDevice.make();
    const asked = (await t.h.call("GET", "/api/passkeys/challenge", { persona: OWNER })).json as unknown as Asked;
    const send = (body: unknown) => t.h.call("POST", "/api/passkeys", { persona: OWNER, body });
    for (const bend of [{ origin: "https://example.com" }, { rp_id: "example.com" }, { flags: 0x01 }, { type: "webauthn.get" }]) expect((await send(await device.registration(asked, bend))).status).toBe(409);
    const good = await device.registration(asked);
    for (const bad of [{ ...good, extra: 1 }, { ...good, alg: -8 }, { ...good, public_key: "+" }, { ...good, credential_id: "short" }, null]) expect((await send(bad)).status).toBe(400);
    expect((await send({ ...good, alg: -257 })).status).toBe(409);
    expect((await send({ ...good, credential_id: "C".repeat(43) })).status).toBe(409);
    expect((await send(good)).status).toBe(201);
    expect((await send(good)).status).toBe(409);
    expect((await send(await (await PasskeyDevice.make()).registration(asked))).status).toBe(409);
    for (let i = 1; i < MAX_PASSKEYS; i++) expect((await t.register(await PasskeyDevice.make())).status).toBe(201);
    expect((await t.h.call("GET", "/api/passkeys/challenge", { persona: OWNER })).status).toBe(409);
    expect(await t.h.count("passkeys")).toBe(MAX_PASSKEYS);
    const late = await big();
    const old = (await late.h.call("GET", "/api/passkeys/challenge", { persona: OWNER })).json as unknown as Asked;
    late.h.clock.now += CHALLENGE_TTL_MS;
    expect((await late.h.call("POST", "/api/passkeys", { persona: OWNER, body: await device.registration(old) })).status).toBe(403);
  });

  it("keeps no questions that nobody answered in time, and keeps the answered ones", async () => {
    const t = await big();
    const device = await PasskeyDevice.make();
    await t.register(device);
    for (let i = 0; i < 5; i++) await t.h.call("GET", "/api/passkeys/challenge", { persona: OWNER });
    expect(await t.h.count("passkey_challenges")).toBe(6);
    t.h.clock.now += CHALLENGE_TTL_MS;
    await t.h.call("GET", "/api/passkeys/challenge", { persona: OWNER });
    expect(await t.h.count("passkey_challenges")).toBe(2);
    expect(await t.h.count("passkeys")).toBe(1);
  });

  it("a device that counts its uses must count up", async () => {
    const t = await big();
    const card = await t.buy();
    const device = await PasskeyDevice.make();
    await t.register(device, OWNER, { sign_count: 7 });
    for (const sign_count of [0, 6, 7]) expect((await t.approve(card, await t.answer(card, device, { sign_count }))).json).toMatchObject(REFUSED);
    expect((await t.approve(card, await t.answer(card, device, { sign_count: 8 }))).status).toBe(201);
    expect(await t.h.d1.prepare("SELECT sign_count FROM passkeys").first()).toEqual({ sign_count: 8 });
  });
});
