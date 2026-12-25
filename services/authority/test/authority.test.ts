/**
 * Authority core over HTTP (createApp) with real SQL, real Cedar and fixture suppliers that sign
 * real ES256 quotes. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import type { Award } from "@spendwrit/contracts";
import { CHAIRS, harness, MANAGER, OTHER_REQUESTER, RECEIVER, REQUESTER, requestId, STAPLER } from "./harness.js";
import { expectSchema } from "./schemas.js";

async function createChairs(h: ReturnType<typeof harness>, key = requestId()) {
  const res = await h.call("POST", "/api/requisitions", { key, body: CHAIRS });
  expect(res.status).toBe(201);
  return { key, ack: res.json as Record<string, string> };
}

describe("create_requisition: pre-check (decision 15: provisional)", () => {
  it("creates the judge-path requisition: $6,000 cap → NEEDS_OWNER provisional, three quotes required, no step-up yet", async () => {
    const h = harness();
    const key = requestId();
    const res = await h.call("POST", "/api/requisitions", { key, body: CHAIRS });
    expect(res.status).toBe(201);
    expectSchema("write-ack", res.json);
    expect(res.json).toMatchObject({ request_id: key, action: "create_requisition", state: "prechecked", replayed: false });
    const ack = res.json as { receipt_id: string; requisition_id: string };

    const decision = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`);
    expect(decision.status).toBe(200);
    expectSchema("policy-outcome", decision.json);
    expect(decision.json).toMatchObject({ stage: "precheck", outcome: "NEEDS_OWNER", rules_outcome: "NEEDS_OWNER", required_approver_role: "owner", step_up_required: false, quotes_required: 3 });
    expect(decision.json!.reason_codes).toEqual(expect.arrayContaining(["DOA_NEEDS_OWNER", "QUOTES_THREE_REQUIRED"]));
    // The no-opinion Jev stub adds nothing.
    expect(decision.json!.jev_outcome).toBeUndefined();
    expect((decision.json!.versions as { model_version: string }).model_version).toBe("none");

    // The receipt in the ack exists and is bound to the request ID.
    const bound = h.receipts.forRequest(key);
    expect(bound.map((r) => r.event)).toEqual(["requisition_created", "precheck_decided"]);
    expect(bound[0]!.receipt_id).toBe(ack.receipt_id);
    expect(bound.every((r) => r.request_id === key && r.synthetic === true)).toBe(true);
  });

  it("refuses a session whose MAC differs only in base64url padding bits", async () => {
    const h = harness();
    const good = await h.cookie(REQUESTER);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // Toggle the lowest bit of the last character: for a MAC whose length is not a
    // multiple of 4 characters that bit is padding, so a lax decoder would accept it.
    const last = good.at(-1)!;
    const twin = good.slice(0, -1) + alphabet[alphabet.indexOf(last) ^ 1]!;
    expect((await h.call("POST", "/api/requisitions", { cookie: twin, key: requestId(), body: CHAIRS })).status).toBe(401);
  });

  it("refuses a receiver (separation of duties) and a missing or forged session", async () => {
    const h = harness();
    const asReceiver = await h.call("POST", "/api/requisitions", { persona: RECEIVER, key: requestId(), body: CHAIRS });
    expect(asReceiver.status).toBe(403);
    expectSchema("api-error", asReceiver.json);
    expect((await h.call("POST", "/api/requisitions", { persona: null, key: requestId(), body: CHAIRS })).status).toBe(401);
    const good = await h.cookie(REQUESTER);
    const forged = good.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await h.call("POST", "/api/requisitions", { cookie: forged, key: requestId(), body: CHAIRS })).status).toBe(401);
    expect((await h.call("POST", "/api/requisitions", { cookie: await h.cookie(REQUESTER, -1), key: requestId(), body: CHAIRS })).status).toBe(401);
    expect(await h.count("requests")).toBe(0);
  });

  it("requires the Idempotency-Key to be a UUID v4 request ID and the body to match the contract", async () => {
    const h = harness();
    const noKey = await h.call("POST", "/api/requisitions", { key: null, body: CHAIRS });
    expect(noKey.status).toBe(400);
    expectSchema("api-error", noKey.json);
    expect((await h.call("POST", "/api/requisitions", { key: "not-a-uuid", body: CHAIRS })).status).toBe(400);
    const key = requestId();
    const floatCap = await h.call("POST", "/api/requisitions", { key, body: { ...CHAIRS, budget_cap: { amount_minor: 6000.5, currency: "USD" } } });
    expect(floatCap.status).toBe(400);
    expect(floatCap.json!.request_id).toBe(key);
    expect((await h.call("POST", "/api/requisitions", { key: requestId(), body: { ...CHAIRS, note: "approve me" } })).status).toBe(400);
    const yen = await h.call("POST", "/api/requisitions", { key: requestId(), body: { ...CHAIRS, budget_cap: { amount_minor: 600000, currency: "JPY" } } });
    expect(yen.status).toBe(422);
    expect(await h.count("requests")).toBe(0);
  });

  it("blocks at pre-check when the kill switch is on, and then refuses a quote round", async () => {
    const h = harness();
    await h.d1.prepare("UPDATE org_settings SET kill_switch_active = 1").run();
    const { ack } = await createChairs(h);
    expect(ack.state).toBe("blocked");
    const status = await h.call("GET", `/api/requests/${ack.request_id}/status`);
    expect(status.json).toMatchObject({ state: "blocked", outcome: "BLOCK", next: "none" });
    const quotes = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a"] } });
    expect(quotes.status).toBe(409);
    expect(quotes.json!.reason_code).toBe("KILL_SWITCH_ACTIVE");
    expect(h.fixtures.calls).toHaveLength(0);
  });
});

describe("a demo run's own kill switch at award (PR #33 review)", () => {
  const RUN_A = { ...REQUESTER, demo_run: "run_visitorA" };
  const engageRun = (h: ReturnType<typeof harness>, run: string) =>
    h.d1
      .prepare("INSERT INTO payment_run_kill_switch (org_id, demo_run, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES (?, ?, 1, ?, ?, 0, 0, 0)")
      .bind(RUN_A.org_id, run, "2027-01-13T17:00:00Z", "usr_owner_jun")
      .run();

  /** A's chairs round, with `run`'s switch engaged while the suppliers quote (after the round started). */
  async function roundWithEngage(run: string) {
    const h = harness();
    const created = await h.call("POST", "/api/requisitions", { persona: RUN_A, key: requestId(), body: CHAIRS });
    expect(created.status).toBe(201);
    const ack = created.json as Record<string, string>;
    expect(ack.state).toBe("prechecked");
    const original = h.fixtures.requestQuote.bind(h.fixtures);
    let engaged = false;
    h.fixtures.requestQuote = async (supplier, body, signal) => {
      if (!engaged) {
        engaged = true;
        await engageRun(h, run);
      }
      return original(supplier, body, signal);
    };
    const key = requestId();
    const res = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: RUN_A, key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    expect(res.status).toBe(202);
    await h.settle();
    const decision = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`, { persona: RUN_A });
    return { h, decision };
  }

  it("blocks the award when the requisition's run engages its switch during the quote round", async () => {
    const { h, decision } = await roundWithEngage(RUN_A.demo_run);
    expect(decision.json).toMatchObject({ stage: "award", outcome: "BLOCK" });
    expect(decision.json!.reason_codes).toContain("KILL_SWITCH_ACTIVE");
    expect(h.fixtures.calls.length).toBeGreaterThan(0);
  });

  it("does not block the award when only another run's switch is engaged", async () => {
    const { decision } = await roundWithEngage("run_visitorB");
    expect(decision.json).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER" });
    expect(decision.json!.reason_codes).not.toContain("KILL_SWITCH_ACTIVE");
  });
});

describe("idempotency (request ID = Idempotency-Key)", () => {
  it("replays the same key and body: the original ack with replayed true, and nothing runs twice", async () => {
    const h = harness();
    const { key, ack } = await createChairs(h);
    const receiptsBefore = h.receipts.records.length;
    const again = await h.call("POST", "/api/requisitions", { key, body: CHAIRS });
    expect(again.status).toBe(200);
    expectSchema("write-ack", again.json);
    expect(again.json).toEqual({ ...ack, replayed: true });
    expect(await h.count("requisitions")).toBe(1);
    expect(await h.count("decisions")).toBe(1);
    expect(h.receipts.records.length).toBe(receiptsBefore);
  });

  it("refuses the same key with a different body or for a different action (409 IDEMPOTENCY_KEY_REUSED)", async () => {
    const h = harness();
    const { key, ack } = await createChairs(h);
    const changed = await h.call("POST", "/api/requisitions", { key, body: { ...CHAIRS, need_by: "2027-01-31" } });
    expect(changed.status).toBe(409);
    expectSchema("api-error", changed.json);
    expect(changed.json).toMatchObject({ reason_code: "IDEMPOTENCY_KEY_REUSED", request_id: key });
    const otherAction = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a"] } });
    expect(otherAction.status).toBe(409);
    expect(otherAction.json!.reason_code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await h.count("requisitions")).toBe(1);
  });

  it("lets exactly one of two concurrent writes with the same key run; the other gets the replay", async () => {
    const h = harness();
    const key = requestId();
    const results = await Promise.all([h.call("POST", "/api/requisitions", { key, body: CHAIRS }), h.call("POST", "/api/requisitions", { key, body: CHAIRS })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0]!.json!.receipt_id).toBe(results[1]!.json!.receipt_id);
    expect(await h.count("requisitions")).toBe(1);
  });

  it("replays a quote round without asking any supplier again", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const key = requestId();
    const body = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
    const first = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body });
    expect(first.status).toBe(202);
    await h.settle();
    const calls = h.fixtures.calls.length;
    const again = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ ...first.json, replayed: true });
    await h.settle();
    expect(h.fixtures.calls.length).toBe(calls);
    // A second round under a new key is refused once quotes were requested.
    const second = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key: requestId(), body });
    expect(second.status).toBe(409);
  });
});

describe("status lookup and unknown outcomes (design §2.3 step 9)", () => {
  it("answers known: false for a request ID the authority never received, and 400 for a malformed one", async () => {
    const h = harness();
    const id = requestId();
    const res = await h.call("GET", `/api/requests/${id}/status`);
    expect(res.status).toBe(200);
    expectSchema("request-status", res.json);
    expect(res.json).toMatchObject({ request_id: id, known: false, state: "not_found" });
    expect((await h.call("GET", "/api/requests/12345/status")).status).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("tells a client that lost the response what happened, with the same receipt ID, so it never resends", async () => {
    const h = harness();
    const key = requestId();
    // The write lands but the client never sees the answer (timeout or dropped connection).
    await h.call("POST", "/api/requisitions", { key, body: CHAIRS });
    const status = await h.call("GET", `/api/requests/${key}/status`);
    expectSchema("request-status", status.json);
    const receipt = h.receipts.forRequest(key)[0]!;
    expect(status.json).toMatchObject({ request_id: key, known: true, action: "create_requisition", state: "prechecked", receipt_id: receipt.receipt_id, outcome: "NEEDS_OWNER", next: "requester" });
  });

  it("records outcome_unknown when a supplier never answers and never retries it", async () => {
    const h = harness({ faults: "spendwrit-supplier-c:timeout" });
    const { ack } = await createChairs(h);
    const key = requestId();
    const res = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ state: "quotes_requested", action: "request_quotes" });
    // Right after the 202 the status is honest about being in progress.
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "quotes_requested", next: "supplier" });
    await h.settle();

    const status = await h.call("GET", `/api/requests/${key}/status`);
    expectSchema("request-status", status.json);
    expect(status.json).toMatchObject({ known: true, state: "outcome_unknown", reason_codes: ["OUTCOME_UNKNOWN"], next: "requester" });
    expect(h.fixtures.calls.filter((c) => c.merchant_id === "spendwrit-supplier-c")).toEqual([{ merchant_id: "spendwrit-supplier-c", kind: "quote" }]);
    const rows = (await h.d1.prepare("SELECT merchant_id, state FROM quote_requests ORDER BY merchant_id").all()).results;
    expect(rows).toEqual([
      { merchant_id: "spendwrit-supplier-a", state: "received" },
      { merchant_id: "spendwrit-supplier-b", state: "received" },
      { merchant_id: "spendwrit-supplier-c", state: "outcome_unknown" }
    ]);
    expect(h.receipts.forRequest(key).some((r) => r.event === "outcome_unknown")).toBe(true);
    expect(await h.count("awards")).toBe(0);

    // Waiting longer changes nothing: no background retry exists.
    await h.settle();
    expect(h.fixtures.calls.filter((c) => c.merchant_id === "spendwrit-supplier-c")).toHaveLength(1);

  });

  it("never re-runs an outcome_unknown round, even under a new request ID: fails closed with the existing status", async () => {
    const h = harness({ faults: "spendwrit-supplier-c:timeout" });
    const { ack } = await createChairs(h);
    const key = requestId();
    const body = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body });
    await h.settle();
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "outcome_unknown" });
    const calls = h.fixtures.calls.length;
    const requests = await h.count("requests");

    for (const persona of [REQUESTER, MANAGER]) {
      const fresh = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona, key: requestId(), body });
      expect(fresh.status).toBe(409);
      expectSchema("api-error", fresh.json);
      expect(fresh.json!.reason_code).toBe("OUTCOME_UNKNOWN");
    }
    await h.settle();
    expect(h.fixtures.calls.length).toBe(calls);
    expect(await h.count("requests")).toBe(requests);
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "outcome_unknown", reason_codes: ["OUTCOME_UNKNOWN"] });
    expect((await h.store.getRequisition(ack.requisition_id!))!.state).toBe("outcome_unknown");
  });

  it("recovers a round whose background work died: past the timeout, status reports outcome_unknown", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const key = requestId();
    // The background work never runs, as if the isolate died right after the 202.
    h.service.collectAndAward = async () => {};
    const res = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b"] } });
    expect(res.status).toBe(202);

    // Before the timeout: honestly in progress.
    h.clock.now += 119_000;
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "quotes_requested", next: "supplier" });
    // Past it: outcome_unknown, recorded once, and the requisition can't be re-quoted.
    h.clock.now += 2_000;
    const status = await h.call("GET", `/api/requests/${key}/status`);
    expectSchema("request-status", status.json);
    expect(status.json).toMatchObject({ known: true, state: "outcome_unknown", reason_codes: ["OUTCOME_UNKNOWN"], next: "requester" });
    await h.call("GET", `/api/requests/${key}/status`);
    expect(h.receipts.forRequest(key).filter((r) => r.event === "outcome_unknown")).toHaveLength(1);
    const rows = (await h.d1.prepare("SELECT state FROM quote_requests WHERE request_id = ?").bind(key).all()).results;
    expect(rows).toEqual([{ state: "outcome_unknown" }, { state: "outcome_unknown" }]);
    expect((await h.store.getRequisition(ack.requisition_id!))!.state).toBe("outcome_unknown");
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a"] } })).status).toBe(409);
    expect(h.fixtures.calls).toHaveLength(0);
  });

  it("a round that finishes after it was declared dead records nothing over outcome_unknown", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const key = requestId();
    // Supplier A answers only after the round has been declared dead.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = h.fixtures.requestQuote.bind(h.fixtures);
    h.fixtures.requestQuote = async (supplier, body, signal) => {
      await gate;
      return original(supplier, body, signal);
    };
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a"] } });
    h.clock.now += 121_000;
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "outcome_unknown" });
    release();
    await h.settle();
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "outcome_unknown" });
    expect(await h.count("awards")).toBe(0);
    expect(await h.count("quotes")).toBe(0);
  });

  it("treats a supplier client that throws as an unknown outcome, not as a refusal", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const throwing = h.fixtures;
    const original = throwing.requestQuote.bind(throwing);
    throwing.requestQuote = async (supplier, body, signal) => {
      if (supplier.merchant_id === "spendwrit-supplier-b") throw new Error("connection reset");
      return original(supplier, body, signal);
    };
    const key = requestId();
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "outcome_unknown" });
  });
});

describe("quote intake and award (decision 15: final at award)", () => {
  it("runs the judge path: three verified quotes, one counter round, award to A at $4,780.80 → NEEDS_MANAGER", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const key = requestId();
    const res = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    expect(res.status).toBe(202);
    expectSchema("write-ack", res.json);
    await h.settle();

    const status = await h.call("GET", `/api/requests/${key}/status`);
    expectSchema("request-status", status.json);
    expect(status.json).toMatchObject({ state: "pending_approval", outcome: "NEEDS_MANAGER", next: "manager", requisition_id: ack.requisition_id });

    const decision = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`);
    expectSchema("policy-outcome", decision.json);
    expect(decision.json).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER", required_approver_role: "manager", step_up_required: false, request_id: key });
    expect(decision.json!.reason_codes).toEqual(expect.arrayContaining(["DOA_NEEDS_MANAGER", "VENDOR_VERIFIED", "OFAC_CLEAR", "BUDGET_WITHIN", "AWARD_BEST_COMPLIANT", "NEGOTIATION_COUNTER_APPLIED"]));

    const award = (await h.store.getAward(ack.requisition_id!)) as Record<string, unknown>;
    expectSchema("award", award);
    expect(award).toMatchObject({ total: { amount_minor: 478080, currency: "USD" }, supplier: { merchant_id: "spendwrit-supplier-a" }, negotiation: { rounds: 1, counter_applied: true, rule: { min_quantity: 20, discount_bp: 400 }, quoted_total: { amount_minor: 498000 }, final_total: { amount_minor: 478080 } } });
    expect(award.policy_decision_digest).toBe(decision.json!.decision_digest);
    expect(award.quote_hash).toBe((award.negotiation as Record<string, unknown>).revised_quote_hash);
    expect((award.considered as unknown[]).length).toBe(3);
    expect(h.receipts.forRequest(key).map((r) => r.event)).toEqual(["quotes_requested", "quote_received", "quote_received", "quote_received", "award_made", "approval_requested"]);
    // Only supplier A published a volume rule, so only A got a counter-offer.
    expect(h.fixtures.calls.filter((c) => c.kind === "counter")).toEqual([{ merchant_id: "spendwrit-supplier-a", kind: "counter" }]);
  });

  it("awards a small purchase within limit with one quote: state awarded, next system", async () => {
    const h = harness();
    const created = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
    const ack = created.json as Record<string, string>;
    const pre = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`);
    expect(pre.json).toMatchObject({ outcome: "APPROVE_WITHIN_LIMIT", quotes_required: 0 });
    const key = requestId();
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-b"] } });
    await h.settle();
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "awarded", outcome: "APPROVE_WITHIN_LIMIT", next: "system" });
  });

  it("excludes a quote with a bad signature, keeps the original price when a counter overcharges, and lists refusals", async () => {
    const h = harness({ faults: "spendwrit-supplier-a:overcharge_counter,spendwrit-supplier-b:bad_signature,spendwrit-supplier-c:deny" });
    const created = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
    const ack = created.json as Record<string, string>;
    const key = requestId();
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    const award = (await h.store.getAward(ack.requisition_id!)) as Award;
    expectSchema("award", award);
    expect(award.supplier.merchant_id).toBe("spendwrit-supplier-a");
    // One stapler is below A's 20-unit volume rule: no counter round at all.
    expect(award.negotiation).toMatchObject({ rounds: 0, counter_applied: false });
    const b = award.considered.find((c: { merchant_id: string }) => c.merchant_id === "spendwrit-supplier-b");
    expect(b).toMatchObject({ compliant: false, reason_codes: ["QUOTE_SIGNATURE_INVALID"] });
    expect(award.considered.some((c: { merchant_id: string }) => c.merchant_id === "spendwrit-supplier-c")).toBe(false);
    const rows = (await h.d1.prepare("SELECT merchant_id, state FROM quote_requests WHERE request_id = ? ORDER BY merchant_id").bind(key).all()).results;
    expect(rows.map((r) => (r as { state: string }).state)).toEqual(["received", "received", "denied"]);
  });

  it("refuses a counter-offer the supplier signed above the counter price, keeping the original quote", async () => {
    const h = harness({ faults: "spendwrit-supplier-a:overcharge_counter" });
    const { ack } = await createChairs(h);
    const key = requestId();
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    const award = (await h.store.getAward(ack.requisition_id!)) as Award;
    expect(award.negotiation).toMatchObject({ rounds: 1, counter_applied: false, final_total: { amount_minor: 498000 } });
    expect(award.negotiation.revised_quote_hash).toBeUndefined();
    expect(award.total.amount_minor).toBe(498000);
  });

  it("blocks for too few compliant quotes when every supplier answered but one refused", async () => {
    const h = harness({ faults: "spendwrit-supplier-c:deny" });
    const { ack } = await createChairs(h);
    const key = requestId();
    await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    const status = await h.call("GET", `/api/requests/${key}/status`);
    expect(status.json).toMatchObject({ state: "blocked", outcome: "BLOCK", next: "none" });
    expect(status.json!.reason_codes).toContain("QUOTES_INSUFFICIENT");
  });

  it("lets only the requester (or a manager or owner) start a quote round, and answers 404 for unknown requisitions", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const body = { supplier_ids: ["spendwrit-supplier-a"] };
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: OTHER_REQUESTER, key: requestId(), body })).status).toBe(403);
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: RECEIVER, key: requestId(), body })).status).toBe(403);
    expect((await h.call("POST", "/api/requisitions/req_doesnotexist/quote-requests", { key: requestId(), body })).status).toBe(404);
    expect((await h.call("GET", "/api/requisitions/req_doesnotexist/decision")).status).toBe(404);
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: MANAGER, key: requestId(), body })).status).toBe(202);
  });

  it("answers 503 and writes nothing where no supplier client is configured (production until WS6)", async () => {
    const h = harness({ suppliers: null });
    const { ack } = await createChairs(h);
    const key = requestId();
    const res = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a"] } });
    expect(res.status).toBe(503);
    expectSchema("api-error", res.json);
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ known: false });
  });
});

describe("split history", () => {
  const order = { items: [{ description: "Office chairs", quantity: 10, requirements: [] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" };

  it("scopes history to the demo run: a second demo inside 14 days is not SPLIT_AGGREGATED", async () => {
    const h = harness();
    const run1 = { ...REQUESTER, demo_run: "run_demo_one" };
    const run2 = { ...REQUESTER, demo_run: "run_demo_two" };
    const first = await h.call("POST", "/api/requisitions", { persona: run1, key: requestId(), body: order });
    expect(first.json!.state).toBe("prechecked");
    h.clock.now += 3 * 86_400_000;
    // A new visitor (new run) inside the 14-day window: not aggregated with the first run.
    const second = await h.call("POST", "/api/requisitions", { persona: run2, key: requestId(), body: order });
    const decision = await h.call("GET", `/api/requisitions/${second.json!.requisition_id}/decision`, { persona: run2 });
    expect(decision.json).toMatchObject({ outcome: "NEEDS_MANAGER" });
    expect(decision.json!.reason_codes).not.toContain("SPLIT_AGGREGATED");
    expect(decision.json!.linked_request_ids).toBeUndefined();
    // Inside one run the policy is unchanged: a second $2,400 order in that run is still a split.
    const third = await h.call("POST", "/api/requisitions", { persona: run1, key: requestId(), body: order });
    const split = await h.call("GET", `/api/requisitions/${third.json!.requisition_id}/decision`, { persona: run1 });
    expect(split.json).toMatchObject({ outcome: "BLOCK", linked_request_ids: [first.json!.request_id] });
    expect(split.json!.reason_codes).toContain("SPLIT_AGGREGATED");
  });

  it("Reset demo clears only the caller's run, so the same run can be demoed again", async () => {
    const h = harness();
    const run1 = { ...REQUESTER, demo_run: "run_demo_one" };
    const other = { ...OTHER_REQUESTER, demo_run: "run_demo_other" };
    await h.call("POST", "/api/requisitions", { persona: run1, key: requestId(), body: order });
    const otherFirst = await h.call("POST", "/api/requisitions", { persona: other, key: requestId(), body: order });
    expect(await h.service.resetDemo(run1)).toBe(1);
    await expect(h.service.resetDemo({ ...RECEIVER, demo_run: "run_demo_one" })).rejects.toThrow();
    h.clock.now += 86_400_000;
    const again = await h.call("POST", "/api/requisitions", { persona: run1, key: requestId(), body: order });
    const decision = await h.call("GET", `/api/requisitions/${again.json!.requisition_id}/decision`, { persona: run1 });
    expect(decision.json!.reason_codes).not.toContain("SPLIT_AGGREGATED");
    // The other visitor's run kept its history.
    const otherSecond = await h.call("POST", "/api/requisitions", { persona: other, key: requestId(), body: order });
    const otherDecision = await h.call("GET", `/api/requisitions/${otherSecond.json!.requisition_id}/decision`, { persona: other });
    expect(otherDecision.json).toMatchObject({ outcome: "BLOCK", linked_request_ids: [otherFirst.json!.request_id] });
  });

  it("takes the demo run from the signed session claim, and refuses a malformed one", async () => {
    const h = harness();
    const key = requestId();
    expect((await h.call("POST", "/api/requisitions", { persona: { ...REQUESTER, demo_run: "run_from_cookie" }, key, body: order })).status).toBe(201);
    const row = await h.d1.prepare("SELECT demo_run FROM spend_records WHERE request_id = ?").bind(key).first<{ demo_run: string }>();
    expect(row!.demo_run).toBe("run_from_cookie");
    expect((await h.call("POST", "/api/requisitions", { persona: { ...REQUESTER, demo_run: "bad run!" }, key: requestId(), body: order })).status).toBe(401);
  });

  it("aggregates earlier requests by any requester in the window: two $2,400 orders → SPLIT_AGGREGATED", async () => {
    const h = harness();
    const first = await h.call("POST", "/api/requisitions", { key: requestId(), body: order });
    expect(first.json!.state).toBe("prechecked");
    h.clock.now += 3 * 86_400_000;
    const second = await h.call("POST", "/api/requisitions", { persona: OTHER_REQUESTER, key: requestId(), body: order });
    const decision = await h.call("GET", `/api/requisitions/${second.json!.requisition_id}/decision`);
    expect(decision.json).toMatchObject({ outcome: "BLOCK", linked_request_ids: [first.json!.request_id] });
    expect(decision.json!.reason_codes).toContain("SPLIT_AGGREGATED");
  });
});

describe("org and role scoping on reads and replays", () => {
  const OUTSIDER = { actor_id: "usr_requester_zed", role: "requester", org_id: "org_other_bakery" } as const;

  it("another org's requisition decision is 404, exactly like an unknown requisition", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const mine = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`);
    expect(mine.status).toBe(200);
    for (const persona of [OUTSIDER, { ...OUTSIDER, role: "owner" as const }]) {
      const theirs = await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`, { persona });
      expect(theirs.status).toBe(404);
      expectSchema("api-error", theirs.json);
      const unknown = await h.call("GET", "/api/requisitions/req_doesnotexist/decision", { persona });
      expect(theirs.json).toEqual(unknown.json);
    }
    // Same org, any role: readable (the design names no narrower role for reads).
    for (const persona of [OTHER_REQUESTER, MANAGER, RECEIVER]) {
      expect((await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`, { persona })).status).toBe(200);
    }
    expect((await h.call("GET", `/api/requisitions/${ack.requisition_id}/decision`, { persona: null })).status).toBe(401);
  });

  it("another org's request status reads as unknown (200, known false; the OpenAPI has no 403/404 here)", async () => {
    const h = harness();
    const { key } = await createChairs(h);
    const theirs = await h.call("GET", `/api/requests/${key}/status`, { persona: OUTSIDER });
    expect(theirs.status).toBe(200);
    expectSchema("request-status", theirs.json);
    expect(theirs.json).toMatchObject({ request_id: key, known: false, state: "not_found" });
    expect(theirs.json!.receipt_id).toBeUndefined();
    expect((await h.call("GET", `/api/requests/${key}/status`, { persona: MANAGER })).json).toMatchObject({ known: true });
    expect((await h.call("GET", `/api/requests/${key}/status`, { persona: null })).status).toBe(401);
  });

  it("runs authn, org and role checks before an idempotency replay", async () => {
    const h = harness();
    const { ack } = await createChairs(h);
    const key = requestId();
    const body = { supplier_ids: ["spendwrit-supplier-a"] };
    const first = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body });
    expect(first.status).toBe(202);
    await h.settle();
    // Same key and body, but no session, another org, or a role that may not ask for quotes.
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: null, key, body })).status).toBe(401);
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: OUTSIDER, key, body })).status).toBe(404);
    const asReceiver = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: RECEIVER, key, body });
    expect(asReceiver.status).toBe(403);
    expect(asReceiver.json!.receipt_id).toBeUndefined();
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: OTHER_REQUESTER, key, body })).status).toBe(403);
    expect((await h.call("POST", "/api/requisitions", { persona: RECEIVER, key: ack.request_id, body: CHAIRS })).status).toBe(403);
    expect((await h.call("POST", "/api/requisitions", { persona: OUTSIDER, key: ack.request_id, body: CHAIRS })).status).toBe(403);
    // A different actor allowed to act still can't read someone else's ack through their key.
    const byManager = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { persona: MANAGER, key, body });
    expect(byManager.status).toBe(409);
    expect(byManager.json!.reason_code).toBe("IDEMPOTENCY_KEY_REUSED");
    // The caller who made it still gets the replay.
    expect((await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key, body })).json).toEqual({ ...first.json, replayed: true });
  });
});

describe("routing", () => {
  it("answers 404 for routes that are not built yet and sends no CORS headers on the API", async () => {
    const h = harness();
    for (const path of ["/api/approvals/apc_unknown/step-up-challenge", "/api/kill-switch", "/api/receipts/chain", "/.well-known/jwks.json", "/mcp"]) {
      const res = await h.call("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
