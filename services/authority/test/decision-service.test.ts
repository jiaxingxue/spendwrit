/**
 * The outside check in the purchase: the switch, the spending cap, categories and splits, and the
 * pre-check's result at the award. The service is a stand-in; no network and no real key.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Category, DecisionClient, DecisionRequest, DecisionResponse } from "@spendwrit/contracts";
import { MODEL_VERSION, PROVIDER_MODEL } from "@spendwrit/decisions";
import { D1SpendGuard, decisionClientFor, type DecisionServiceEnv } from "../src/decision-service.js";
import { NoOpinionDecisionClient } from "../src/decisions.js";
import { CHAIRS, harness, requestId } from "./harness.js";
import { migratedDb } from "./sqlite-d1.js";

const SUPPLIERS = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };
const KEY = "synthetic-key-for-tests";
type Harness = ReturnType<typeof harness>;

const wants = (description: string, amount_minor: number, quantity = 8) => ({ items: [{ description, quantity, requirements: [] }], budget_cap: { amount_minor, currency: "USD" }, need_by: "2027-01-30" });

/** The service, answering each description with `choose`. */
function service(choose: (description: string) => Category | null) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const { state } = JSON.parse(init.body as string) as { state: { item_description: string } };
    const choice = choose(state.item_description);
    if (choice === null) return new Response("{}", { status: 503 });
    return Response.json({ model: PROVIDER_MODEL, answers: { category: { type: "choice", choice, confidence: 1, probabilities: { [choice]: 0.98 } } }, usage: { input_tokens: 400, output_tokens: 5 } });
  });
}

/** A harness whose client is built as the Worker builds it. */
function deployed(env: DecisionServiceEnv, send = service(() => "office_furniture"), deployment = "production") {
  let client: DecisionClient = new NoOpinionDecisionClient();
  const h = harness({ decisions: { isAvailable: () => client.isAvailable(), decide: (r) => client.decide(r) } });
  client = decisionClientFor(env, deployment, h.d1, send);
  return { h, send };
}

async function create(h: Harness, body: unknown) {
  const res = await h.call("POST", "/api/requisitions", { key: requestId(), body });
  expect(res.status).toBe(201);
  const id = res.json!.requisition_id as string;
  return { id, decision: (await h.call("GET", `/api/requisitions/${id}/decision`)).json! };
}

async function award(h: Harness, id: string) {
  await h.call("POST", `/api/requisitions/${id}/quote-requests`, { key: requestId(), body: SUPPLIERS });
  await h.settle();
  return (await h.call("GET", `/api/requisitions/${id}/decision`)).json!;
}

afterEach(() => vi.unstubAllGlobals());

describe("JEV_MODE", () => {
  it.each([undefined, "", "off"])("%s: asks nothing, records the checks as skipped, and the chair purchase passes", async (JEV_MODE) => {
    const { h, send } = deployed({ JEV_MODE, JEV_API_KEY: KEY });
    const { id, decision } = await create(h, CHAIRS);
    expect(decision).not.toHaveProperty("jev_outcome");
    const final = await award(h, id);
    expect(final).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER", versions: { model_version: "none" } });
    expect(final).not.toHaveProperty("jev_outcome");
    expect(final.reason_codes).toContain("PRICE_REASONABLE");
    expect((final.reason_codes as string[]).filter((c) => /^J\d|^JEV/.test(c))).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("live: the chair purchase passes, with J1's code and the pinned version on the final decision", async () => {
    const { h, send } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY });
    const { id } = await create(h, CHAIRS);
    const final = await award(h, id);
    expect(final).toMatchObject({ outcome: "NEEDS_MANAGER", jev_outcome: "APPROVE_WITHIN_LIMIT", versions: { model_version: MODEL_VERSION } });
    expect(final.reason_codes).toEqual(expect.arrayContaining(["J1_CATEGORY_ASSIGNED", "PRICE_REASONABLE"]));
    // Only J1 is connected: one item, one call.
    expect(send).toHaveBeenCalledTimes(1);
    expect(await new D1SpendGuard(h.d1).spent()).toBe(400 * 42);
  });

  it("recorded: answers from recordings on a preview, and never in production", async () => {
    const body = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, description: "Ergonomic office chairs" }] };
    const preview = deployed({ JEV_MODE: "recorded" }, undefined, "preview");
    expect((await create(preview.h, body)).decision.reason_codes).toContain("J1_CATEGORY_ASSIGNED");
    const production = deployed({ JEV_MODE: "recorded" });
    expect((await create(production.h, body)).decision.reason_codes).toContain("JEV_UNAVAILABLE");
    expect(preview.send).not.toHaveBeenCalled();
    expect(production.send).not.toHaveBeenCalled();
  });

  it.each<[string, DecisionServiceEnv]>([
    ["a mode that doesn't exist", { JEV_MODE: "on", JEV_API_KEY: KEY }],
    ["live without a key", { JEV_MODE: "live" }]
  ])("%s: a person must approve", async (_name, env) => {
    const { h, send } = deployed(env);
    expect((await create(h, wants("Desk stapler", 3000, 1))).decision).toMatchObject({ rules_outcome: "APPROVE_WITHIN_LIMIT", outcome: "NEEDS_MANAGER" });
    expect(send).not.toHaveBeenCalled();
  });

  it("live but failing: a person must approve, also after the supplier is chosen, and no supplier is excluded", async () => {
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY }, service(() => null));
    const { id, decision } = await create(h, wants("Desk stapler", 30000, 1));
    expect(decision).toMatchObject({ rules_outcome: "APPROVE_WITHIN_LIMIT", outcome: "NEEDS_MANAGER" });
    const final = await award(h, id);
    expect(final).toMatchObject({ stage: "award", rules_outcome: "APPROVE_WITHIN_LIMIT", jev_outcome: "NEEDS_MANAGER", outcome: "NEEDS_MANAGER", required_approver_role: "manager" });
    expect(final.reason_codes).toContain("JEV_UNAVAILABLE");
  });

  it("the key and the request text stay out of the logs", async () => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY }, service(() => null));
    await create(h, wants("Desk stapler", 3000, 1));
    for (const spy of logged) {
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/synthetic-key|stapler/i);
      spy.mockRestore();
    }
  });
});

describe("strict owner", () => {
  it("blocks when the check is on but can't answer", async () => {
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY }, service(() => null));
    await h.d1.prepare("UPDATE org_settings SET strict_owner = 1").run();
    expect((await create(h, wants("Desk stapler", 3000, 1))).decision).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["JEV_UNAVAILABLE_STRICT_OWNER"]) });
  });
});

describe("the spending cap", () => {
  it("lets calls made together through only while they fit, then refuses", async () => {
    const guard = new D1SpendGuard(migratedDb(), 1000);
    const allowed = await Promise.all(Array.from({ length: 5 }, () => guard.reserve(300)));
    expect(allowed.filter(Boolean)).toHaveLength(3);
    expect(await guard.spent()).toBe(900);
    await guard.settle(300, 50);
    expect(await guard.spent()).toBe(650);
    expect(await guard.reserve(351)).toBe(false);
    expect(await guard.reserve(350)).toBe(true);
  });

  it("once it is reached, nothing is sent and a person must approve", async () => {
    const { h, send } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY });
    await h.d1.prepare("UPDATE decision_service_spend SET spent_nanos = ?").bind(19_000_000_000).run();
    expect((await create(h, wants("Desk stapler", 3000, 1))).decision).toMatchObject({ outcome: "NEEDS_MANAGER", jev_outcome: "NEEDS_MANAGER" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("categories and the split rule", () => {
  it("with the check off, an unrelated second purchase is not linked, and a second chair purchase is", async () => {
    const { h } = deployed({});
    await create(h, wants("Ergonomic office chairs", 240000));
    expect((await create(h, wants("Laptops for the office", 240000, 2))).decision.reason_codes).not.toContain("SPLIT_AGGREGATED");
    expect((await create(h, wants("Office stools", 240000))).decision).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
  });

  it("with the check off, unusual wording slips past the split rule (documented limit)", async () => {
    const { h } = deployed({});
    await create(h, wants("Ergonomic office chairs", 240000));
    expect((await create(h, wants("Perches for the front counter", 240000))).decision.reason_codes).not.toContain("SPLIT_AGGREGATED");
  });

  it("with the check on, J1 catches that wording", async () => {
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY });
    await create(h, wants("Ergonomic office chairs", 240000));
    expect((await create(h, wants("Perches for the front counter", 240000))).decision).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
  });

  it("a wrong J1 answer can't hide a split that the keywords show", async () => {
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY }, service((d) => (d.startsWith("Office") ? "services" : "office_furniture")));
    await create(h, wants("Ergonomic office chairs", 240000));
    expect((await create(h, wants("Office stools", 240000))).decision).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
  });

  it("purchases that the plain rule links stay linked, whatever J1 answers", async () => {
    const first = "Perches for the front counter";
    const second = "Somewhere to lean, for staff";
    const answers: (Category | null)[] = ["office_furniture", "it_equipment", "general_supplies", "baking_ingredients", "packaging", "services", "other", null];
    for (const mode of ["off", "live"]) {
      for (const a of mode === "off" ? [null] : answers) for (const b of mode === "off" ? [null] : answers) {
        const { h } = deployed({ JEV_MODE: mode, JEV_API_KEY: KEY }, service((d) => (d === first ? a : b)));
        await create(h, wants(first, 240000));
        expect((await create(h, wants(second, 240000))).decision, `${mode}: ${a}, ${b}`).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
      }
    }
  });

  it("shows J1's category where no keyword matches", async () => {
    const { h } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY });
    const { id } = await create(h, wants("Perches for the front counter", 240000));
    expect((await h.store.getRequisition(id))!.requisition.category).toBe("office_furniture");
  });

  it("a purchase from before migration 0010 still counts, by its description", async () => {
    const { h } = deployed({});
    await create(h, wants("Ergonomic office chairs", 240000));
    await h.d1.prepare("UPDATE spend_records SET category = 'other', categories = NULL").run();
    expect((await create(h, wants("Office stools", 240000))).decision.reason_codes).toContain("SPLIT_AGGREGATED");
    const { id } = await create(h, { ...wants("", 100000), items: [...wants("Desk stapler", 1, 1).items, ...wants("Office chair", 1, 1).items] });
    await h.d1.prepare("UPDATE spend_records SET category = 'other', categories = NULL").run();
    expect(await h.store.categoriesOf((await h.store.getRequisition(id))!.requisition)).toEqual(["general_supplies", "office_furniture"]);
  });

  it("looks at every item, not only the first", async () => {
    const { h, send } = deployed({ JEV_MODE: "live", JEV_API_KEY: KEY }, service((d) => (d.includes("stapler") ? "general_supplies" : "office_furniture")));
    await create(h, wants("Ergonomic office chairs", 240000));
    const body = { ...wants("Desk stapler", 240000, 1), items: [...wants("Desk stapler", 1, 1).items, ...wants("Office stools", 1).items] };
    expect((await create(h, body)).decision).toMatchObject({ outcome: "BLOCK", reason_codes: expect.arrayContaining(["SPLIT_AGGREGATED"]) });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("checks the price band for chairs, which it was drawn from, and for nothing else", async () => {
    const { h } = deployed({});
    const chair = { description: "Office chair", quantity: 1, requirements: [] };
    const desk = { description: "Standing desk", quantity: 1, requirements: [] };
    const priced = async (items: object[]) => (await award(h, (await create(h, { ...wants("", 100000), items })).id)).reason_codes;
    expect(await priced([desk])).not.toContain("PRICE_REASONABLE");
    expect(await priced([chair, desk])).toContain("PRICE_REASONABLE");
  });
});

describe("the pre-check's result at the award", () => {
  it("a split flagged by J2 still needs the owner after a supplier is chosen", async () => {
    const stub = new NoOpinionDecisionClient();
    const client: DecisionClient = {
      isAvailable: async () => true,
      decide: async (r: DecisionRequest) => (r.kind === "J2" ? ({ ...(await stub.decide(r)), model_version: "jev-test", label: "split_intent", outcome_floor: "NEEDS_OWNER", reason_code: "SPLIT_DISGUISED_J2" } as DecisionResponse) : stub.decide(r))
    };
    const h = harness({ decisions: client });
    const { id } = await create(h, CHAIRS);
    const final = await award(h, id);
    expect(final).toMatchObject({ stage: "award", rules_outcome: "NEEDS_MANAGER", jev_outcome: "NEEDS_OWNER", outcome: "NEEDS_OWNER", required_approver_role: "owner", step_up_required: true, versions: { model_version: "jev-test" } });
    expect(final.reason_codes).toEqual(expect.arrayContaining(["SPLIT_DISGUISED_J2", "STEP_UP_PASSKEY_REQUIRED"]));
  });
});
