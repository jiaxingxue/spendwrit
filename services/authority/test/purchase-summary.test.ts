/** GET /api/requests/{id}/purchase: what the purchase status and the approval card show in words. Synthetic data only. */
import { describe, expect, it } from "vitest";
import { CHAIRS, harness, MANAGER, RECEIVER, REQUESTER, requestId, type HarnessOptions } from "./harness.js";
import { expectSchema } from "./schemas.js";
import type { PurchaseSummary } from "@spendwrit/contracts";
import type { Persona } from "../src/session.js";

const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };

async function purchase(options: HarnessOptions = {}, body: object = CHAIRS) {
  const h = harness(options);
  const create = requestId();
  const round = requestId();
  const requisition_id = (await h.call("POST", "/api/requisitions", { key: create, body })).json!.requisition_id as string;
  const read = async (id: string, persona: Persona = REQUESTER) => {
    const res = await h.call("GET", `/api/requests/${id}/purchase`, { persona });
    expect(res.status).toBe(200);
    expectSchema("purchase-summary", res.json);
    return res.json as unknown as PurchaseSummary;
  };
  const ask = async () => {
    const res = await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL });
    expect(res.status).toBe(202);
  };
  return { h, create, round, requisition_id, read, ask };
}

describe("purchase summary", () => {
  it("before quotes: the items, the cap and the date needed, with no quotes", async () => {
    const { create, read } = await purchase();
    const s = await read(create);
    expect(s).toMatchObject({ request_id: create, items: CHAIRS.items, budget_cap: CHAIRS.budget_cap, need_by: "2027-01-30", quotes: [], newest_receipt: { event: "precheck_decided" } });
  });

  it("after the round: every supplier asked, the chosen quote first with its final price, and why the others lost", async () => {
    const { h, create, round, read, ask } = await purchase();
    await ask();
    await h.settle();
    const s = await read(round);
    expect(s.quotes).toHaveLength(3);
    expect(s.quotes[0]).toMatchObject({ status: "chosen", supplier: { merchant_id: "spendwrit-supplier-a" }, total: { amount_minor: 478080, currency: "USD" } });
    for (const q of s.quotes.slice(1)) {
      expect(["not_chosen", "excluded"]).toContain(q.status);
      expect(q.total!.amount_minor).toBeGreaterThan(478080);
      expect(q.delivery_by).toMatch(/^\d{4}-\d\d-\d\d$/);
    }
    // Any request of the purchase answers the same.
    expect(await read(create, MANAGER)).toEqual({ ...s, request_id: create });
  });

  it("names the newest signed receipt, which the status does not", async () => {
    const { h, round, read, ask } = await purchase();
    await ask();
    await h.settle();
    const card = (await h.approvals.list(MANAGER, "pending")).items[0]!;
    const newest = h.receipts.records.at(-1)!;
    expect((await read(round)).newest_receipt).toEqual({ receipt_id: newest.receipt_id, event: "approval_requested", recorded_at: newest.recorded_at });
    const decision = requestId();
    await h.call("POST", `/api/approvals/${card.card_id}/decision`, { persona: MANAGER, key: decision, body: { decision: "deny", decision_digest: card.gate.decision_digest } });
    expect((await read(round)).newest_receipt).toMatchObject({ event: "approval_decided" });
    expect((await read(decision, MANAGER)).newest_receipt).toMatchObject({ event: "approval_decided" });
  });

  it("shows no price or date from a quote whose signature is bad, and says who refused or did not answer", async () => {
    const { h, round, read, ask } = await purchase({ faults: "spendwrit-supplier-a:bad_signature,spendwrit-supplier-b:deny,spendwrit-supplier-c:timeout" });
    await ask();
    await h.settle();
    const by = Object.fromEntries((await read(round)).quotes.map((q) => [q.supplier.merchant_id, q]));
    expect(by["spendwrit-supplier-a"]).toEqual({ supplier: expect.anything(), status: "excluded", reason_codes: ["QUOTE_SIGNATURE_INVALID"] });
    expect(by["spendwrit-supplier-b"]).toMatchObject({ status: "refused", reason_codes: ["QUOTE_REQUEST_DENIED"] });
    expect(by["spendwrit-supplier-c"]).toMatchObject({ status: "no_answer", reason_codes: ["OUTCOME_UNKNOWN"] });
  });

  it("a round that stopped with no known outcome waits for no supplier", async () => {
    const { h, create, round, read, ask } = await purchase();
    await ask();
    await h.settle();
    await h.d1.prepare("UPDATE quote_requests SET state = 'sent' WHERE request_id = ?").bind(round).run();
    expect((await read(create)).quotes.map((q) => q.status)).toEqual(["waiting", "waiting", "waiting"]);
    await h.d1.prepare("UPDATE requests SET state = 'outcome_unknown' WHERE request_id = ?").bind(round).run();
    expect((await read(create)).quotes.map((q) => q.status)).toEqual(["no_answer", "no_answer", "no_answer"]);
  });

  it("another demo run, an unknown ID and no session get nothing", async () => {
    const { h, create } = await purchase();
    const path = `/api/requests/${create}/purchase`;
    expect((await h.call("GET", path, { persona: RECEIVER })).status).toBe(200);
    expect((await h.call("GET", path, { persona: { ...REQUESTER, demo_run: "run_someone_else" } })).status).toBe(404);
    expect((await h.call("GET", `/api/requests/${requestId()}/purchase`)).status).toBe(404);
    expect((await h.call("GET", "/api/requests/not-an-id/purchase")).status).toBe(404);
    expect((await h.call("GET", path, { persona: null })).status).toBe(401);
  });
});
