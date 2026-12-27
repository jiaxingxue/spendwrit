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

  it("doesn't connect J2, J3 or J5", async () => {
    const { client, send, spend } = setup(() => Response.json(answer()));
    const j5 = { ...j1(), kind: "J5", input: { text: "hello", source: "supplier_note" } } as DecisionRequest;
    expect((await client.decide(j5)).status).toBe("unavailable");
    expect(send).not.toHaveBeenCalled();
    expect(spend.reserve).not.toHaveBeenCalled();
  });
});
