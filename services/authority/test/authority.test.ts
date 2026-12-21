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

  it("records outcome_unknown when a supplier never answers, never retries it, and allows a fresh round", async () => {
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

    // The requester may start a new round with a new request ID.
    const again = await h.call("POST", `/api/requisitions/${ack.requisition_id}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b"] } });
    expect(again.status).toBe(202);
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
    expect(h.receipts.forRequest(key).map((r) => r.event)).toEqual(["quotes_requested", "quote_received", "quote_received", "quote_received", "award_made"]);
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
  it("aggregates earlier requests by any requester in the window: two $2,400 orders → SPLIT_AGGREGATED", async () => {
    const h = harness();
    const order = { items: [{ description: "Office chairs", quantity: 10, requirements: [] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" };
    const first = await h.call("POST", "/api/requisitions", { key: requestId(), body: order });
    expect(first.json!.state).toBe("prechecked");
    h.clock.now += 3 * 86_400_000;
    const second = await h.call("POST", "/api/requisitions", { persona: OTHER_REQUESTER, key: requestId(), body: order });
    const decision = await h.call("GET", `/api/requisitions/${second.json!.requisition_id}/decision`);
    expect(decision.json).toMatchObject({ outcome: "BLOCK", linked_request_ids: [first.json!.request_id] });
    expect(decision.json!.reason_codes).toContain("SPLIT_AGGREGATED");
  });
});

describe("routing", () => {
  it("answers 404 for routes that are not built yet and sends no CORS headers on the API", async () => {
    const h = harness();
    for (const path of ["/api/approvals", "/api/kill-switch", "/api/receipts/chain", "/.well-known/jwks.json", "/mcp"]) {
      const res = await h.call("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
