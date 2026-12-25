/**
 * Kill switch (build plan WS5: "kill switch < 5 s"): engaging freezes open cards, revokes open
 * mandates and makes the webhook decline at once. SYNTHETIC data throughout.
 */
import { describe, expect, it } from "vitest";
import { expectSchema } from "../../test/schemas.js";
import { authEvent, chairsMandate, newRequestId, OWNER, paymentsHarness, REQUESTER, STEP_UP } from "./helpers.js";

const ENGAGE = { action: "engage", step_up: STEP_UP, drill: true };

async function withTwoCards(options: Parameters<typeof paymentsHarness>[0] = {}) {
  const h = paymentsHarness(options);
  const chairs = await h.payments.mintCard(chairsMandate());
  const desk = await h.payments.mintCard(chairsMandate({ mandate_id: "mdc_desk_0002", nonce: "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtZGVzay0wMDAy", amount: { amount_minor: 12999, currency: "USD" } }));
  return { ...h, chairs, desk };
}

describe("kill switch", () => {
  it("engages in under 5 s: freezes every open card at Stripe, revokes every open mandate, then the webhook declines", async () => {
    const h = await withTwoCards();
    const initial = await h.call("GET", "/api/kill-switch");
    expect(initial.status).toBe(200);
    expectSchema("kill-switch", initial.json);
    expect(initial.json?.active).toBe(false);

    const started = Date.now();
    const key = newRequestId();
    const res = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.status).toBe(201);
    expectSchema("write-ack", res.json);
    expect(res.json).toMatchObject({ request_id: key, action: "kill_switch", state: "frozen", replayed: false });

    const state = await h.call("GET", "/api/kill-switch");
    expectSchema("kill-switch", state.json);
    expect(state.json).toMatchObject({ active: true, changed_by: OWNER.actor_id, frozen_cards: 2, revoked_mandates: 2, receipt_id: res.json?.receipt_id });
    expect(state.json?.elapsed_ms as number).toBeLessThan(5000);

    expect(h.stripe.calls.filter((c) => c.op === "setCardStatus").map((c) => c.args)).toEqual(
      expect.arrayContaining([
        [h.chairs.card_ref, "inactive"],
        [h.desk.card_ref, "inactive"]
      ])
    );
    for (const ref of [h.chairs.card_ref, h.desk.card_ref]) {
      expect(await h.payments.store.card(ref)).toMatchObject({ state: "revoked", stripe_status: "inactive" });
    }

    const auth = await h.deliver(authEvent({ card: h.chairs.card_ref }));
    expect(auth.json).toEqual({ approved: false });
    await h.settle();
    const [record] = await h.payments.store.decisions("iauth_SYNTHETIC_0001");
    expectSchema("webhook-decision", record);
    expect(record).toMatchObject({ reason_code: "WEBHOOK_DECLINE_KILL_SWITCH", checks: { kill_switch: "fail", nonce: "not_run" } });

    const receipt = h.receipts.records.find((r) => r.event === "kill_switch_changed");
    expect(receipt).toMatchObject({ receipt_id: res.json?.receipt_id, request_id: key, actor: { actor_id: OWNER.actor_id, role: "owner" } });
  });

  it("still revokes and the webhook still declines when Stripe cannot freeze in time", async () => {
    const h = await withTwoCards({ freezeTimeoutMs: 50 });
    h.stripe.fault = "hang";
    const res = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: ENGAGE });
    expect(res.status).toBe(201);
    const state = await h.call("GET", "/api/kill-switch");
    expect(state.json).toMatchObject({ active: true, frozen_cards: 0, revoked_mandates: 2 });
    expect((await h.deliver(authEvent({ card: h.chairs.card_ref }))).json).toEqual({ approved: false });
  });

  it("records each card's freeze outcome in the receipt, says fail when any freeze fails, and a replay retries the failed ones", async () => {
    const h = await withTwoCards({ freezeTimeoutMs: 50 });
    const setCardStatus = h.stripe.setCardStatus.bind(h.stripe);
    h.stripe.setCardStatus = async (ref, status) => {
      if (ref === h.desk.card_ref) throw new Error("synthetic Stripe outage");
      return setCardStatus(ref, status);
    };
    const key = newRequestId();
    const res = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    expect(res.status).toBe(201);
    expect((await h.call("GET", "/api/kill-switch")).json).toMatchObject({ active: true, frozen_cards: 1, revoked_mandates: 2 });
    expect(await h.payments.store.card(h.chairs.card_ref)).toMatchObject({ stripe_status: "inactive" });
    expect(await h.payments.store.card(h.desk.card_ref)).toMatchObject({ state: "revoked", stripe_status: "active" });

    const receipt = h.receipts.records.find((r) => r.event === "kill_switch_changed");
    const checks = receipt?.checks ?? [];
    expect(checks.filter((c) => c.check === "kill_switch.card_frozen").map((c) => c.result).sort()).toEqual(["fail", "pass"]);
    expect(checks.find((c) => c.check === "kill_switch.cards_frozen")?.result).toBe("fail");
    expect((await h.deliver(authEvent({ card: h.desk.card_ref }))).json).toEqual({ approved: false });

    h.stripe.setCardStatus = setCardStatus;
    const again = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    expect(again.status).toBe(200);
    expect(await h.payments.store.card(h.desk.card_ref)).toMatchObject({ stripe_status: "inactive" });
    expect((await h.call("GET", "/api/kill-switch")).json).toMatchObject({ frozen_cards: 2 });
  });

  it("records cards_frozen as fail, not pass, when every freeze times out", async () => {
    const h = await withTwoCards({ freezeTimeoutMs: 50 });
    h.stripe.fault = "hang";
    await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: ENGAGE });
    const receipt = h.receipts.records.find((r) => r.event === "kill_switch_changed");
    expect(receipt?.checks.filter((c) => c.check.startsWith("kill_switch.card")).map((c) => c.result)).toEqual(["fail", "fail", "fail"]);
  });

  it("stays engaged for mandates after release: revoked mandates are never reopened", async () => {
    const h = await withTwoCards({ stepUp: { verify: async () => true } });
    await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: ENGAGE });
    const released = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { action: "release", step_up: STEP_UP } });
    expect(released.status).toBe(201);
    expect((await h.call("GET", "/api/kill-switch")).json?.active).toBe(false);
    expect((await h.deliver(authEvent({ card: h.chairs.card_ref }))).json).toEqual({ approved: false });
    await h.settle();
    expect((await h.payments.store.decisions("iauth_SYNTHETIC_0001"))[0]?.reason_code).toBe("WEBHOOK_DECLINE_MANDATE_INVALID");
  });

  it("is owner only, and release needs a verified passkey (refused until Day 11 step-up)", async () => {
    const h = await withTwoCards();
    const asRequester = await h.call("POST", "/api/kill-switch", { persona: REQUESTER, key: newRequestId(), body: ENGAGE });
    expect(asRequester.status).toBe(403);
    const release = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { action: "release", step_up: STEP_UP } });
    expect(release.status).toBe(403);
    expect(release.json?.reason_code).toBe("STEP_UP_PASSKEY_REQUIRED");
    const noStepUp = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { action: "engage" } });
    expect(noStepUp.status).toBe(400);
    const noKey = await h.call("POST", "/api/kill-switch", { body: ENGAGE });
    expect(noKey.status).toBe(400);
    expect((await h.call("GET", "/api/kill-switch")).json?.active).toBe(false);
  });

  it("replays the same request ID and refuses it for a different body", async () => {
    const h = await withTwoCards();
    const key = newRequestId();
    const first = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    const again = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ ...first.json, replayed: true });
    const other = await h.call("POST", "/api/kill-switch", { key, body: { ...ENGAGE, drill: false } });
    expect(other.status).toBe(409);
    expect(h.stripe.calls.filter((c) => c.op === "setCardStatus")).toHaveLength(2);
  });
});

describe("kill switch scoped to a judge-mode demo run (PR #33 review)", () => {
  const OWNER_A = { ...OWNER, demo_run: "run_visitorA" };
  const OWNER_B = { ...OWNER, demo_run: "run_visitorB" };
  const NONCE_B = "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtcnVuQi0wMDAx";

  async function twoRuns() {
    const h = paymentsHarness();
    const a = await h.payments.mintCard(chairsMandate({ demo_run: OWNER_A.demo_run }));
    const b = await h.payments.mintCard(chairsMandate({ mandate_id: "mdc_runb_0001", nonce: NONCE_B, demo_run: OWNER_B.demo_run }));
    return { ...h, a, b };
  }

  it("A's engage revokes and freezes only A's run; the webhook declines A's card and approves B's", async () => {
    const h = await twoRuns();
    const res = await h.call("POST", "/api/kill-switch", { persona: OWNER_A, key: newRequestId(), body: ENGAGE });
    expect(res.status).toBe(201);
    expect(h.stripe.calls.filter((c) => c.op === "setCardStatus").map((c) => c.args)).toEqual([[h.a.card_ref, "inactive"]]);
    expect(await h.payments.store.card(h.b.card_ref)).toMatchObject({ state: "open", stripe_status: "active" });
    const stateA = await h.call("GET", "/api/kill-switch", { persona: OWNER_A });
    expectSchema("kill-switch", stateA.json);
    expect(stateA.json).toMatchObject({ active: true, frozen_cards: 1, revoked_mandates: 1, receipt_id: res.json?.receipt_id });
    const stateB = await h.call("GET", "/api/kill-switch", { persona: OWNER_B });
    expectSchema("kill-switch", stateB.json);
    expect(stateB.json?.active).toBe(false);
    // The org-wide switch (sessions with no run) is untouched.
    expect((await h.call("GET", "/api/kill-switch")).json?.active).toBe(false);

    expect((await h.deliver(authEvent({ card: h.a.card_ref, authorization: "iauth_SYNTHETIC_runA" }))).json).toEqual({ approved: false });
    expect((await h.deliver(authEvent({ card: h.b.card_ref, authorization: "iauth_SYNTHETIC_runB" }))).json).toEqual({ approved: true });
    await h.settle();
    expect((await h.payments.store.decisions("iauth_SYNTHETIC_runA"))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_KILL_SWITCH" });
    expect((await h.payments.store.decisions("iauth_SYNTHETIC_runB"))[0]).toMatchObject({ reason_code: "WEBHOOK_APPROVED" });
  });

  it("a run's release is its own: it never releases the org-wide switch, which every run obeys", async () => {
    const h = await twoRuns();
    expect((await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: ENGAGE })).status).toBe(201);
    // The org-wide switch revoked both runs' cards and applies to every run.
    expect((await h.call("GET", "/api/kill-switch", { persona: OWNER_B })).json?.active).toBe(true);
    expect((await h.payments.store.cardForAuthorization(h.b.card_ref))?.kill_switch_active).toBe(true);
    // B's release answers for B's run only; the org-wide switch stays on.
    expect((await h.call("POST", "/api/kill-switch", { persona: OWNER_B, key: newRequestId(), body: { ...ENGAGE, action: "release" } })).status).toBe(201);
    expect((await h.call("GET", "/api/kill-switch", { persona: OWNER_B })).json?.active).toBe(true);
    expect((await h.call("GET", "/api/kill-switch")).json?.active).toBe(true);
    await expect(h.payments.mintCard(chairsMandate({ mandate_id: "mdc_runb_0002", nonce: "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtcnVuQi0wMDAy", demo_run: OWNER_B.demo_run }))).rejects.toThrow(/kill switch is engaged/);
    // The org-wide release still needs a verified passkey.
    const release = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { ...ENGAGE, action: "release" } });
    expect(release.status).toBe(403);
    expect(release.json?.reason_code).toBe("STEP_UP_PASSKEY_REQUIRED");
  });

  it("refuses a malformed demo_run on a mandate", async () => {
    const h = paymentsHarness();
    await expect(h.payments.mintCard(chairsMandate({ demo_run: "run with spaces" }))).rejects.toThrow(/demo_run/);
  });

  it("refuses a mandate with no demo_run (a JS caller that skips the type), without calling Stripe", async () => {
    const h = paymentsHarness();
    const noRun: Partial<ReturnType<typeof chairsMandate>> = chairsMandate();
    delete noRun.demo_run;
    await expect(h.payments.mintCard(noRun as never)).rejects.toThrow(/demo_run is missing/);
    expect(h.stripe.calls).toHaveLength(0);
  });

  it("refuses to mint in a run whose switch is engaged without calling Stripe (the run goes to the pre-check), and still mints in another run", async () => {
    const h = paymentsHarness();
    expect((await h.call("POST", "/api/kill-switch", { persona: OWNER_A, key: newRequestId(), body: ENGAGE })).status).toBe(201);
    await expect(h.payments.mintCard(chairsMandate({ demo_run: OWNER_A.demo_run }))).rejects.toThrow(/kill switch is engaged/);
    expect(h.stripe.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    await expect(h.payments.mintCard(chairsMandate({ mandate_id: "mdc_runb_0001", nonce: NONCE_B, demo_run: OWNER_B.demo_run }))).resolves.toMatchObject({ mandate_id: "mdc_runb_0001" });
  });

  it("writes no row and freezes the new card when the mandate's run switch is engaged while Stripe mints it (RUN_NOT_KILLED on the insert)", async () => {
    const h = paymentsHarness();
    const createCard = h.stripe.createCard.bind(h.stripe);
    h.stripe.createCard = async (params, key) => {
      const card = await createCard(params, key);
      expect((await h.call("POST", "/api/kill-switch", { persona: OWNER_A, key: newRequestId(), body: ENGAGE })).status).toBe(201);
      return card;
    };
    await expect(h.payments.mintCard(chairsMandate({ demo_run: OWNER_A.demo_run }))).rejects.toThrow(/kill switch is engaged/);
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
    expect(h.stripe.calls.filter((c) => c.op === "setCardStatus").map((c) => c.args)).toEqual([["ic_SYNTHETIC_mock_0001", "inactive"]]);
    // The org-wide switch stayed off: only the run's own switch refused the insert.
    expect((await h.call("GET", "/api/kill-switch")).json?.active).toBe(false);
  });

  it("does not consume the nonce when the card's run switch turns on between the webhook's read and its consume (run clause in consumeNonce)", async () => {
    const h = await twoRuns();
    const consume = h.payments.store.consumeNonce.bind(h.payments.store);
    h.payments.store.consumeNonce = async (card, nowIso, nowSeconds) => {
      // The run's switch is on but the card row is still open: only consumeNonce's run clause stands.
      await h.d1
        .prepare("INSERT INTO payment_run_kill_switch (org_id, demo_run, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, ?, 1, ?, ?, 0, 0, 0)")
        .bind(OWNER_A.org_id, OWNER_A.demo_run, "2027-01-13T17:00:00Z", OWNER_A.actor_id)
        .run();
      return consume(card, nowIso, nowSeconds);
    };
    expect((await h.deliver(authEvent({ card: h.a.card_ref, authorization: "iauth_SYNTHETIC_raceA" }))).json).toEqual({ approved: false });
    await h.settle();
    expect((await h.payments.store.decisions("iauth_SYNTHETIC_raceA"))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_KILL_SWITCH" });
    expect(await h.payments.store.card(h.a.card_ref)).toMatchObject({ state: "open" });
  });
});
