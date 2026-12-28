/** The live call, against a stand-in for the service. No network; the key here is synthetic. */
import { describe, expect, it, vi } from "vitest";
import { createJevClient } from "./jev-client.js";
import { MODEL_VERSION, PROVIDER_MODEL, PROVIDER_URL } from "./provider.js";
import { createProviderTransport, type SpendGuard } from "./transport.js";
import { schemaErrors } from "./test-support.js";
import type { DecisionRequest } from "@spendwrit/contracts";

const KEY = "synthetic-key-for-tests";
const j1 = (description = "Ergonomic office chairs"): DecisionRequest => ({ decision_id: "dec_transport1", request_id: "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d", kind: "J1", input: { description, quantity: 20 }, deadline_ms: 100, requested_at: "2027-01-12T17:05:00Z", synthetic: true });
const answer = (choice: unknown = "office_furniture", probability: unknown = 0.97, extra: object = {}) => ({ model: PROVIDER_MODEL, answers: { category: { type: "choice", choice, confidence: 0.2, probabilities: { [String(choice)]: probability } } }, usage: { input_tokens: 400, output_tokens: 5 }, ...extra });

function setup(reply: () => Promise<Response> | Response, allow = true) {
  const spend = { reserve: vi.fn<SpendGuard["reserve"]>(async () => allow), settle: vi.fn<SpendGuard["settle"]>(async () => {}) };
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => reply());
  return { spend, send, client: createJevClient({ transport: createProviderTransport({ apiKey: KEY, fetch: send, spend }) }) };
}

describe("the live call", () => {
  it("sends only the description, to the pinned model, and reads the category and its probability", async () => {
    const { client, send, spend } = setup(() => Response.json(answer()));
    const response = await client.decide(j1());
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject({ status: "ok", category: "office_furniture", confidence: 0.97, ledger_account: "Office Furniture and Equipment", model_version: MODEL_VERSION, replayed: false });
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe(PROVIDER_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { authorization: `Bearer ${KEY}` } });
    const body = JSON.parse(init.body as string) as { model: string; state: unknown };
    expect(body.model).toBe(PROVIDER_MODEL);
    expect(body.state).toEqual({ item_description: "Ergonomic office chairs" });
    expect(init.body).not.toMatch(/7a1c2e3d|dec_transport1|quantity/);
    expect(init.body).not.toContain(KEY);
    // Reserved first, at more than it cost.
    const reserved = spend.reserve.mock.calls[0]![0];
    expect(spend.settle).toHaveBeenCalledWith(reserved, 400 * 42);
    expect(reserved).toBeGreaterThan(400 * 42);
  });

  it.each<[string, () => Promise<Response> | Response]>([
    ["credit is out (402)", () => new Response("{}", { status: 402 })],
    ["too many requests (429)", () => new Response("{}", { status: 429 })],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })],
    ["the network fails", () => Promise.reject(new Error("down"))],
    ["it isn't JSON", () => new Response("<html>")],
    ["the reply is null", () => Response.json(null)],
    ["another model answered", () => Response.json(answer("office_furniture", 0.97, { model: "jev-latest" }))],
    ["an unknown category", () => Response.json(answer("yachts"))],
    ["a name every object has", () => Response.json(answer("constructor"))],
    ["no probability", () => Response.json(answer("office_furniture", null))],
    ["an unsure answer", () => Response.json(answer("office_furniture", 0.4))],
    ["no answer in time", () => new Promise<Response>(() => {})]
  ])("is unavailable when %s, after one try", async (_name, reply) => {
    const { client, send } = setup(reply);
    const response = await client.decide(j1());
    expect(response).toMatchObject({ status: "unavailable", reason_code: "JEV_UNAVAILABLE" });
    expect(JSON.stringify(response)).not.toContain(KEY);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the whole reservation when a call fails or doesn't report its usage", async () => {
    for (const reply of [() => new Response("{}", { status: 500 }), () => Response.json(answer("office_furniture", 0.97, { usage: undefined }))]) {
      const { client, spend } = setup(reply);
      await client.decide(j1());
      expect(spend.reserve).toHaveBeenCalledTimes(1);
      expect(spend.settle).not.toHaveBeenCalled();
    }
  });

  it("calls nothing once the spending cap is reached, or when the count can't be read", async () => {
    const capped = setup(() => Response.json(answer()), false);
    expect((await capped.client.decide(j1())).status).toBe("unavailable");
    expect(capped.send).not.toHaveBeenCalled();
    const broken = setup(() => Response.json(answer()));
    broken.spend.reserve.mockRejectedValue(new Error("no database"));
    expect((await broken.client.decide(j1())).status).toBe("unavailable");
    expect(broken.send).not.toHaveBeenCalled();
  });

  it("doesn't connect J6", async () => {
    const { client, send, spend } = setup(() => Response.json(answer()));
    const j6 = { ...j1(), kind: "J6", input: {} } as unknown as DecisionRequest;
    expect((await client.decide(j6)).status).toBe("unavailable");
    expect(send).not.toHaveBeenCalled();
    expect(spend.reserve).not.toHaveBeenCalled();
  });
});

describe("J2 and J3 answers", () => {
  const ids = ["11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa"];
  const past = (request_id: string, description: string) => ({ request_id, description, category: "other", amount: { amount_minor: 100, currency: "USD" }, requester_id: "usr_requester_rowan", created_at: "2027-01-12T17:05:00Z" });
  const j2 = (current = "Stools") => ({ ...j1(), kind: "J2", input: { current: past("7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d", current), recent: [past(ids[0]!, "Office chairs"), past(ids[1]!, "Flour")] } }) as DecisionRequest;
  const j3 = { ...j1(), kind: "J3", input: { requested: { description: "Ergonomic chair", requirements: ["lumbar support"] }, quoted: { sku: "A-1", title: "Basic chair", attributes: [] } } } as DecisionRequest;
  const reply = (answers: Record<string, [string, number]>) => () => Response.json({ model: PROVIDER_MODEL, answers: Object.fromEntries(Object.entries(answers).map(([k, [choice, p]]) => [k, { type: "choice", choice, probabilities: { [choice]: p } }])), usage: { input_tokens: 500 } });

  it.each<[string, Record<string, [string, number]>, object]>([
    ["one link", { p1: ["same_need", 0.9], p2: ["different_need", 0.99] }, { status: "ok", label: "split_intent", linked_request_ids: [ids[0]], outcome_floor: "NEEDS_OWNER" }],
    ["no link", { p1: ["different_need", 0.9], p2: ["different_need", 0.99] }, { status: "ok", label: "no_split_intent", confidence: 0.9, outcome_floor: "APPROVE_WITHIN_LIMIT" }],
    ["one unsure no", { p1: ["different_need", 0.55], p2: ["different_need", 0.99] }, { status: "ok", outcome_floor: "ESCALATE_REVIEW" }],
    ["a missing answer", { p1: ["different_need", 0.9] }, { status: "unavailable" }],
    ["another label", { p1: ["approve", 0.9], p2: ["different_need", 0.9] }, { status: "unavailable" }]
  ])("J2, %s", async (_name, answers, expected) => {
    const response = await setup(reply(answers)).client.decide(j2());
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject(expected);
  });

  it.each<[string, number, object]>([
    ["match", 0.95, { status: "ok", outcome_floor: "APPROVE_WITHIN_LIMIT" }],
    ["match", 0.6, { status: "ok", outcome_floor: "ESCALATE_REVIEW" }],
    ["substitute", 0.95, { status: "ok", reason_code: "J3_SUBSTITUTE" }],
    ["fine", 0.95, { status: "unavailable" }]
  ])("J3, %s at %d", async (label, p, expected) => {
    const { client, send } = setup(reply({ item: [label, p] }));
    expect(await client.decide(j3)).toMatchObject(expected);
    expect((JSON.parse(send.mock.calls[0]![1].body as string) as { state: unknown }).state).toEqual({ requested: { description: "Ergonomic chair", requirements: ["lumbar support"] }, quoted: { title: "Basic chair", attributes: [] } });
  });

  it.each<[string, number, object]>([
    ["clean", 0.95, { status: "ok", reason_code: "J5_CLEAN", outcome_floor: "APPROVE_WITHIN_LIMIT" }],
    ["clean", 0.6, { status: "ok", outcome_floor: "ESCALATE_REVIEW" }],
    ["suspicious", 0.95, { status: "ok", reason_code: "J5_INJECTION_QUARANTINED", outcome_floor: "APPROVE_WITHIN_LIMIT" }],
    ["approve", 0.95, { status: "unavailable" }]
  ])("J5, %s at %d", async (label, p, expected) => {
    const { client, send } = setup(reply({ note: [label, p] }));
    expect(await client.decide({ ...j1(), kind: "J5", input: { text: "Free delivery", source: "supplier_note" } } as DecisionRequest)).toMatchObject(expected);
    expect((JSON.parse(send.mock.calls[0]![1].body as string) as { state: unknown }).state).toEqual({ supplier_text: "Free delivery" });
  });
});
