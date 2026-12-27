/**
 * Jev seam: Jev can only raise; unavailable means at least NEEDS_MANAGER (strict owner: BLOCK);
 * the no-opinion stub changes nothing. Also separation of duties at the approval stage.
 */
import { describe, expect, it } from "vitest";
import type { DecisionClient, DecisionRequest, DecisionResponse, PolicyOutcome } from "@spendwrit/contracts";
import { applyJev, askJev, NoOpinionDecisionClient } from "../src/decisions.js";
import { CHAIRS, harness, MANAGER, RECEIVER, REQUESTER, requestId, STAPLER } from "./harness.js";
import { expectSchema } from "./schemas.js";

/** A scripted DecisionClient: per kind, an answer, an error, or a hang. */
function scripted(answers: Partial<Record<DecisionRequest["kind"], Partial<DecisionResponse> | "throw" | "hang">>, available = true): DecisionClient & { asked: DecisionRequest[] } {
  const asked: DecisionRequest[] = [];
  return {
    asked,
    async isAvailable() {
      return available;
    },
    async decide(request) {
      asked.push(request);
      const answer = answers[request.kind];
      if (answer === "throw") throw new Error("model error");
      if (answer === "hang") return new Promise<DecisionResponse>(() => {});
      return { ...(await new NoOpinionDecisionClient().decide(request)), model_version: "jev-prompts-test", ...(answer ?? {}) } as DecisionResponse;
    }
  };
}

const request = (kind: DecisionRequest["kind"]): DecisionRequest => ({ decision_id: "dec_jevtest01", request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60", kind, input: { description: "x", quantity: 1 }, deadline_ms: 100, requested_at: "2027-01-13T17:00:00Z", synthetic: true }) as DecisionRequest;

const RULES: PolicyOutcome = {
  decision_id: "dec_rules0001",
  request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60",
  requisition_id: "req_chairs_0001",
  stage: "award",
  outcome: "NEEDS_MANAGER",
  rules_outcome: "NEEDS_MANAGER",
  reason_codes: ["DOA_NEEDS_MANAGER"],
  required_approver_role: "manager",
  step_up_required: false,
  quotes_required: 3,
  versions: { policy_version: "policy-1.0.0", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" },
  evaluated_at: "2027-01-13T17:00:00Z",
  decision_digest: "A".repeat(43)
};

describe("askJev", () => {
  it("records the no-opinion stub as skipped and applies nothing", async () => {
    const v = await askJev(new NoOpinionDecisionClient(), request("J2"), false);
    expect(v).toMatchObject({ response: null, codes: [], check: { check: "jev.j2", result: "skipped" } });
  });

  it("treats unavailable, errors, timeouts and malformed answers as unavailable: NEEDS_MANAGER, or BLOCK for strict owner", async () => {
    const cases: [DecisionClient, string][] = [
      [scripted({}, false), "health check false"],
      [scripted({ J2: "throw" }), "throws"],
      [scripted({ J2: "hang" }), "misses the deadline"],
      [scripted({ J2: { decision_id: "dec_someoneelse" } }), "answers another decision"],
      [scripted({ J2: { outcome_floor: "LOWEST" as never } }), "unknown lattice level"],
      [scripted({ J2: { reason_code: "MADE_UP" as never } }), "unknown reason code"],
      [scripted({ J2: { status: "unavailable" } as never }), "says unavailable"]
    ];
    for (const [client, label] of cases) {
      for (const [strictOwner, outcome] of [[false, "NEEDS_MANAGER"], [true, "BLOCK"]] as const) {
        const decided = await applyJev({ ...RULES, outcome: "APPROVE_WITHIN_LIMIT", rules_outcome: "APPROVE_WITHIN_LIMIT" }, [await askJev(client, request("J2"), strictOwner)], { strictOwner });
        expect(decided.outcome, label).toBe(outcome);
      }
      expect(await askJev(client, request("J2"), false), label).toMatchObject({ codes: ["JEV_UNAVAILABLE"], check: { result: "fail" } });
      expect(await askJev(client, request("J2"), true), label).toMatchObject({ codes: ["JEV_UNAVAILABLE_STRICT_OWNER"], check: { result: "fail" } });
    }
  });
});

describe("applyJev: Jev can only raise", () => {
  it("never lowers the rules outcome, whatever Jev asks for", async () => {
    const lowering = await askJev(scripted({ J3: { outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J3_MATCH" } }), request("J3"), false);
    const out = await applyJev(RULES, [lowering], { strictOwner: false });
    expectSchema("policy-outcome", out);
    expect(out).toMatchObject({ outcome: "NEEDS_MANAGER", rules_outcome: "NEEDS_MANAGER", jev_outcome: "APPROVE_WITHIN_LIMIT", required_approver_role: "manager" });
    expect(out.decision_digest).not.toBe(RULES.decision_digest);
  });

  it("raises to the owner with a passkey step-up after pre-check, and to BLOCK", async () => {
    const owner = await askJev(scripted({ J2: { label: "split_intent", outcome_floor: "NEEDS_OWNER", reason_code: "SPLIT_DISGUISED_J2", linked_request_ids: ["7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d"] } }), request("J2"), false);
    const out = await applyJev(RULES, [owner], { strictOwner: false });
    expectSchema("policy-outcome", out);
    expect(out).toMatchObject({ outcome: "NEEDS_OWNER", jev_outcome: "NEEDS_OWNER", required_approver_role: "owner", step_up_required: true, linked_request_ids: ["7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d"] });
    expect(out.reason_codes).toEqual(expect.arrayContaining(["SPLIT_DISGUISED_J2", "STEP_UP_PASSKEY_REQUIRED"]));
    expect(out.versions.model_version).toBe("jev-prompts-test");
    const block = await askJev(scripted({ J3: { label: "mismatch", outcome_floor: "BLOCK", reason_code: "J3_MISMATCH" } }), request("J3"), false);
    const blocked = await applyJev(RULES, [owner, block], { strictOwner: false });
    expectSchema("policy-outcome", blocked);
    expect(blocked).toMatchObject({ outcome: "BLOCK", required_approver_role: "none", step_up_required: false });
  });
});

describe("Jev through the authority", () => {
  it("an unavailable Jev turns a within-limit purchase into NEEDS_MANAGER at pre-check", async () => {
    const h = harness({ decisions: scripted({}, false) });
    const res = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
    const decision = await h.call("GET", `/api/requisitions/${res.json!.requisition_id}/decision`);
    expectSchema("policy-outcome", decision.json);
    expect(decision.json).toMatchObject({ rules_outcome: "APPROVE_WITHIN_LIMIT", jev_outcome: "NEEDS_MANAGER", outcome: "NEEDS_MANAGER" });
  });

  it("J1 adds its category to the keyword one; J2 split intent raises to NEEDS_OWNER; Jev never sees the policy input", async () => {
    const answers: Parameters<typeof scripted>[0] = { J2: { label: "split_intent", outcome_floor: "NEEDS_OWNER", reason_code: "SPLIT_DISGUISED_J2" } };
    const client = scripted(answers);
    const h = harness({ decisions: client });
    // Something earlier that J2 can link to; the first purchase of all is never asked about.
    await h.call("POST", "/api/requisitions", { key: requestId(), body: { ...STAPLER, items: [{ description: "Laptops", quantity: 1, requirements: [] }] } });
    expect(client.asked.splice(0).map((r) => r.kind)).toEqual(["J1"]);
    answers.J1 = { category: "office_furniture", reason_code: "J1_CATEGORY_ASSIGNED" };
    const res = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
    const decision = await h.call("GET", `/api/requisitions/${res.json!.requisition_id}/decision`);
    expect(decision.json).toMatchObject({ rules_outcome: "APPROVE_WITHIN_LIMIT", outcome: "NEEDS_OWNER", step_up_required: false });
    const row = await h.store.getRequisition(res.json!.requisition_id as string);
    expect(row!.requisition.category).toBe("general_supplies");
    expect(await h.store.categoriesOf(row!.requisition)).toEqual(["general_supplies", "office_furniture"]);
    expect(client.asked.map((r) => r.kind)).toEqual(["J1", "J2"]);
    expectSchema("decision-request", client.asked[0]);
    expectSchema("decision-request", client.asked[1]);
  });

  it("with J1's category the award also checks the price band (PRICE_REASONABLE)", async () => {
    const h = harness({ decisions: scripted({ J1: { category: "office_furniture", reason_code: "J1_CATEGORY_ASSIGNED" } }) });
    const res = await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS });
    await h.call("POST", `/api/requisitions/${res.json!.requisition_id}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    const decision = await h.call("GET", `/api/requisitions/${res.json!.requisition_id}/decision`);
    expectSchema("policy-outcome", decision.json);
    expect(decision.json).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER", jev_outcome: "APPROVE_WITHIN_LIMIT" });
    expect(decision.json!.reason_codes).toEqual(expect.arrayContaining(["PRICE_REASONABLE", "J3_MATCH", "J5_CLEAN", "AWARD_BEST_COMPLIANT"]));
  });

  it("J3 mismatch excludes a quote; J5 screens the supplier note and only labels it", async () => {
    const client = scripted({ J3: { label: "mismatch", outcome_floor: "BLOCK", reason_code: "J3_MISMATCH" }, J5: { label: "suspicious", outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J5_INJECTION_QUARANTINED" } });
    const h = harness({ decisions: client });
    const res = await h.call("POST", "/api/requisitions", { key: requestId(), body: STAPLER });
    const key = requestId();
    await h.call("POST", `/api/requisitions/${res.json!.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b"] } });
    await h.settle();
    // Every quote mismatched: nothing compliant to award.
    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "blocked", reason_codes: ["QUOTES_INSUFFICIENT"] });
    const j5 = client.asked.filter((r) => r.kind === "J5");
    expect(j5).toHaveLength(1);
    expect(j5[0]!.input).toMatchObject({ source: "supplier_note" });
    const codes = (await h.d1.prepare("SELECT merchant_id, compliant, reason_codes FROM quotes ORDER BY merchant_id").all()).results;
    expect(codes).toEqual([
      { merchant_id: "spendwrit-supplier-a", compliant: 0, reason_codes: JSON.stringify(["VENDOR_VERIFIED", "J3_MISMATCH", "J5_INJECTION_QUARANTINED"]) },
      { merchant_id: "spendwrit-supplier-b", compliant: 0, reason_codes: JSON.stringify(["VENDOR_VERIFIED", "J3_MISMATCH"]) }
    ]);
  });
});

describe("J3 applies per quote (WS10 S15; contract for WS9 integration)", () => {
  // Contract for wiring WS9's DecisionClient and combine(): a J3 substitute or mismatch excludes
  // that quote only. Only the awarded quote's own Jev verdicts reach the request-level decision, so a
  // substitute from one supplier never makes the whole request BLOCK. Keep this passing when the
  // no-opinion stub and policy-guard's strictest are swapped for WS9's client and combiner.
  it("a substitute from the cheapest supplier is excluded and explained; the compliant quote wins at NEEDS_MANAGER", async () => {
    const base = scripted({ J1: { category: "office_furniture", reason_code: "J1_CATEGORY_ASSIGNED" } });
    const client: DecisionClient & { asked: DecisionRequest[] } = {
      asked: base.asked,
      isAvailable: () => base.isAvailable(),
      async decide(request) {
        const answer = await base.decide(request);
        if (request.kind === "J3" && (request.input as { quoted: { sku: string } }).quoted.sku.startsWith("A-")) {
          return { ...answer, label: "substitute", outcome_floor: "BLOCK", reason_code: "J3_SUBSTITUTE" } as DecisionResponse;
        }
        return answer;
      }
    };
    const h = harness({ decisions: client });
    // S15: 8 ergonomic chairs under $2,400 (one quote required below $2,500).
    const body = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 8, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" };
    const res = await h.call("POST", "/api/requisitions", { key: requestId(), body });
    const key = requestId();
    await h.call("POST", `/api/requisitions/${res.json!.requisition_id}/quote-requests`, { key, body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b"] } });
    await h.settle();

    expect((await h.call("GET", `/api/requests/${key}/status`)).json).toMatchObject({ state: "pending_approval", outcome: "NEEDS_MANAGER", next: "manager" });
    const decision = await h.call("GET", `/api/requisitions/${res.json!.requisition_id}/decision`);
    expectSchema("policy-outcome", decision.json);
    expect(decision.json).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER", jev_outcome: "APPROVE_WITHIN_LIMIT" });
    expect(decision.json!.reason_codes).toEqual(expect.arrayContaining(["J3_SUBSTITUTE", "AWARD_BEST_COMPLIANT", "DOA_NEEDS_MANAGER", "J3_MATCH"]));
    const award = (await h.store.getAward(res.json!.requisition_id as string)) as { supplier: { merchant_id: string }; considered: { merchant_id: string; compliant: boolean; reason_codes: string[] }[] };
    expect(award.supplier.merchant_id).toBe("spendwrit-supplier-b");
    expect(award.considered.find((c) => c.merchant_id === "spendwrit-supplier-a")).toMatchObject({ compliant: false, reason_codes: expect.arrayContaining(["J3_SUBSTITUTE"]) });
  });
});

describe("separation of duties at approval (requester ≠ approver ≠ receiver)", () => {
  async function awarded() {
    const h = harness();
    const created = await h.call("POST", "/api/requisitions", { key: requestId(), body: CHAIRS });
    const requisition_id = created.json!.requisition_id as string;
    await h.call("POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: requestId(), body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
    await h.settle();
    return { h, requisition_id };
  }
  const party = (p: { actor_id: string; role: string }) => ({ actor_id: p.actor_id, role: p.role }) as never;

  it("blocks the requester approving their own purchase", async () => {
    const { h, requisition_id } = await awarded();
    const out = await h.service.evaluateApproval(requisition_id, party({ ...REQUESTER, role: "manager" }));
    expectSchema("policy-outcome", out);
    expect(out.outcome).toBe("BLOCK");
    expect(out.reason_codes).toContain("SOD_SELF_APPROVAL");
  });

  it("blocks a receiver who is the requester or the approver", async () => {
    const { h, requisition_id } = await awarded();
    const asRequester = await h.service.evaluateApproval(requisition_id, party(MANAGER), party({ ...REQUESTER, role: "receiver" }));
    expect(asRequester.reason_codes).toContain("SOD_RECEIVER_CONFLICT");
    expect(asRequester.outcome).toBe("BLOCK");
    const asApprover = await h.service.evaluateApproval(requisition_id, party(MANAGER), party({ ...MANAGER, role: "receiver" }));
    expect(asApprover.reason_codes).toContain("SOD_RECEIVER_CONFLICT");
  });

  it("lets three different people through to the manager tier", async () => {
    const { h, requisition_id } = await awarded();
    const out = await h.service.evaluateApproval(requisition_id, party(MANAGER), party(RECEIVER));
    expect(out.outcome).toBe("NEEDS_MANAGER");
    expect(out.reason_codes).not.toContain("SOD_SELF_APPROVAL");
  });
});
