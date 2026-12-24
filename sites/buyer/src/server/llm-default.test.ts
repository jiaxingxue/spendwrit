// /llm/default (functions/llm/): design §4 LLM spend, contracts llm/default-endpoint.md.
// Offline: the upstream router is a mock fetch and the budget Durable Object runs on a Map.
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { QUOTA_OUT_TEXT, SIMULATE_BUDGET_SPENT, SIMULATE_HEADER } from "../../../../packages/contracts/src/llm";
import { BudgetLedger, LlmBudget, RESERVE_OPENS_AT, budgetClient, limitsFrom, spendable, type BudgetNamespace, type LedgerStorage } from "../../functions/llm/lib/budget";
import { costMicros, configFrom, handleDefault, upstreamBody, visitorHash, type LlmEnv } from "../../functions/llm/lib/handler";
import { GUIDED_PROMPTS } from "../../functions/llm/lib/script";

const SITE_KEY = "sk-or-test-SITE-KEY-SERVER-ONLY";
const VISITOR_KEY = "sk-test-VISITOR-KEY-DO-NOT-SEND";
const ROUTER = "https://router.mock.test/api/v1";
const ENV: LlmEnv = { LLM_DEFAULT_BASE_URL: ROUTER, LLM_DEFAULT_KEY: SITE_KEY, LLM_DEFAULT_MODEL: "mock/small-model", LLM_CALL_RESERVE_MICROS: "1000" };
const BEFORE_RESERVE = Date.parse("2026-12-24T12:00:00Z");

const CONTRACTS = resolve(import.meta.dirname, "../../../../packages/contracts/schemas");
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync(resolve(CONTRACTS, "common.json"), "utf8")));
const validQuotaOut = ajv.compile(JSON.parse(readFileSync(resolve(CONTRACTS, "llm-quota-out-reply.json"), "utf8")));

class MemStorage implements LedgerStorage {
  m = new Map<string, unknown>();
  async get<T>(k: string) { return this.m.get(k) as T | undefined; }
  async put<T>(k: string, v: T) { this.m.set(k, v); }
  async delete(k: string) { return this.m.delete(k); }
  async list<T>({ prefix }: { prefix: string }) { return new Map([...this.m].filter(([k]) => k.startsWith(prefix))) as Map<string, T>; }
}

/** A budget Durable Object namespace backed by one in-memory LlmBudget. */
function namespace(env: Record<string, string> = {}, now = () => BEFORE_RESERVE) {
  const storage = new MemStorage();
  const obj = new LlmBudget({ storage }, env, now);
  const ns: BudgetNamespace = { idFromName: (n) => n, get: () => ({ fetch: (r) => obj.fetch(r) }) };
  return { ns, storage };
}

type Sent = { url: string; headers: Headers; body: Record<string, unknown> };
/** A mock OpenAI-compatible router: answers streamed or not, with a usage block carrying a cost. */
function mockRouter(opts: { status?: number; cost?: number } = {}) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url: String(input), headers: new Headers(init?.headers), body });
    if (opts.status && opts.status !== 200) return new Response("upstream says no", { status: opts.status });
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, ...(opts.cost !== undefined ? { cost: opts.cost } : {}) };
    if (body.stream) {
      const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
      const sse = chunk({ id: "u1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Hello from the mock router." }, finish_reason: null }] })
        + chunk({ id: "u1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
        + chunk({ id: "u1", object: "chat.completion.chunk", choices: [], usage }) + "data: [DONE]\n\n";
      // Split mid-line so the usage tap has to reassemble lines across chunks.
      const bytes = new TextEncoder().encode(sse);
      return new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 37)); c.enqueue(bytes.slice(37)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "u1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hello from the mock router." }, finish_reason: "stop" }], usage });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
}

const chatRequest = (body: object, headers: Record<string, string> = {}) => new Request("https://buyer.test/llm/default/chat/completions", {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const hello = (stream: boolean) => ({ model: "default", stream, messages: [{ role: "user", content: "Hello" }] });

async function readSse(res: Response) {
  const lines = (await res.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  return { done: lines.at(-1), chunks: lines.slice(0, -1).map((l) => JSON.parse(l)) };
}
const hasError = (v: unknown): boolean => typeof v === "object" && v !== null && Object.entries(v).some(([k, x]) => k === "error" || hasError(x));

describe("/llm/default: forwarding to the default router", () => {
  it("forwards to LLM_DEFAULT_BASE_URL with the site key and model, never a visitor header or a visitor-chosen model", async () => {
    const router = mockRouter({ cost: 0.0004 });
    const { ns, storage } = namespace();
    const res = await handleDefault({ request: chatRequest({ ...hello(false), model: "openai/very-expensive", provider: { order: ["x"] }, max_tokens: 99999, tools: [{ type: "function", function: { name: "t", parameters: {} } }] },
      { authorization: `Bearer ${VISITOR_KEY}`, "x-api-key": VISITOR_KEY, cookie: "a=b", "cf-connecting-ip": "203.0.113.7" }), env: { ...ENV, LLM_BUDGET: ns } }, { fetch: router.fetch });
    expect(res.status).toBe(200);
    expect((await res.json()).choices[0].message.content).toBe("Hello from the mock router.");
    expect(router.sent).toHaveLength(1);
    const [s] = router.sent;
    expect(s!.url).toBe(`${ROUTER}/chat/completions`);
    expect(s!.headers.get("authorization")).toBe(`Bearer ${SITE_KEY}`);
    expect([...s!.headers.keys()].sort()).toEqual(["accept", "authorization", "content-type"]);
    expect(JSON.stringify(s)).not.toContain(VISITOR_KEY);
    expect(s!.body).toMatchObject({ model: "mock/small-model", max_tokens: 1024, stream: false, messages: [{ role: "user", content: "Hello" }] });
    expect(s!.body.provider).toBeUndefined();
    expect(s!.body.tools).toHaveLength(1);
    // Settled with the router's reported cost: $0.0004 = 400 micro-dollars.
    expect(storage.m.get("spent")).toBe(400);
    // The response never carries the site key.
    expect(res.headers.get("authorization")).toBeNull();
  });

  it("streams the router's answer through unchanged and settles with the usage in the last chunk", async () => {
    const router = mockRouter({ cost: 0.0002 });
    const { ns, storage } = namespace();
    const waits: Promise<unknown>[] = [];
    const res = await handleDefault({ request: chatRequest(hello(true)), env: { ...ENV, LLM_BUDGET: ns }, waitUntil: (p) => waits.push(p) }, { fetch: router.fetch });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const { done, chunks } = await readSse(res);
    expect(done).toBe("[DONE]");
    expect(chunks[0].choices[0].delta.content).toBe("Hello from the mock router.");
    expect(router.sent[0]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    await Promise.all(waits);
    expect(storage.m.get("spent")).toBe(200);
  });

  it("an upstream failure is a 502 plain-text message, refunds the reservation, and never echoes the upstream body", async () => {
    const router = mockRouter({ status: 500 });
    const { ns, storage } = namespace();
    const res = await handleDefault({ request: chatRequest(hello(false)), env: { ...ENV, LLM_BUDGET: ns } }, { fetch: router.fetch });
    expect(res.status).toBe(502);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).not.toContain("upstream says no");
    expect(storage.m.get("spent")).toBe(0);
  });

  it("only POST /llm/default/chat/completions with a JSON messages list is served", async () => {
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const router = mockRouter();
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/chat/completions"), env }, { fetch: router.fetch })).status).toBe(405);
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/embeddings", { method: "POST", body: "{}" }), env }, { fetch: router.fetch })).status).toBe(404);
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/chat/completions", { method: "POST", body: "{nope" }), env }, { fetch: router.fetch })).status).toBe(400);
    expect((await handleDefault({ request: chatRequest({ messages: [] }), env }, { fetch: router.fetch })).status).toBe(400);
    expect((await handleDefault({ request: chatRequest({ messages: [{ role: "user", content: "x".repeat(300 * 1024) }] }), env }, { fetch: router.fetch })).status).toBe(413);
    expect(router.sent).toHaveLength(0);
  });
});

describe("/llm/default: spent budget and limits answer an ordinary 200 assistant message", () => {
  const assertQuotaOut = async (res: Response, stream: boolean) => {
    expect(res.status).toBe(200);
    if (!stream) {
      const body = await res.json();
      expect(validQuotaOut(body), JSON.stringify(validQuotaOut.errors)).toBe(true);
      expect(hasError(body)).toBe(false);
      return;
    }
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const { done, chunks } = await readSse(res);
    expect(done).toBe("[DONE]");
    expect(chunks.some(hasError)).toBe(false);
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe(QUOTA_OUT_TEXT);
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
    expect(chunks.some((c) => c.choices[0]?.delta?.tool_calls)).toBe(false);
  };

  for (const stream of [false, true]) {
    it(`X-SpendWrit-Simulate: budget-spent (stream ${stream}): the quota-out reply, no upstream call, no counter moved`, async () => {
      const router = mockRouter();
      const { ns, storage } = namespace();
      await assertQuotaOut(await handleDefault({ request: chatRequest(hello(stream), { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT }), env: { ...ENV, LLM_BUDGET: ns } }, { fetch: router.fetch }), stream);
      expect(router.sent).toHaveLength(0);
      expect(storage.m.size).toBe(0);
    });

    it(`spent budget (stream ${stream}): the quota-out reply and no upstream call`, async () => {
      const router = mockRouter();
      const { ns, storage } = namespace({ LLM_BUDGET_TOTAL_MICROS: "20000", LLM_BUDGET_RESERVE_MICROS: "10000" });
      storage.m.set("spent", 9500);
      await assertQuotaOut(await handleDefault({ request: chatRequest(hello(stream)), env: { ...ENV, LLM_BUDGET: ns } }, { fetch: router.fetch }), stream);
      expect(router.sent).toHaveLength(0);
      expect(storage.m.get("spent")).toBe(9500);
    });
  }

  it("another X-SpendWrit-Simulate value is ignored and the header is never forwarded", async () => {
    const router = mockRouter();
    const res = await handleDefault({ request: chatRequest(hello(false), { [SIMULATE_HEADER]: "free-tokens" }), env: { ...ENV, LLM_BUDGET: namespace().ns } }, { fetch: router.fetch });
    expect((await res.json()).choices[0].message.content).toBe("Hello from the mock router.");
    expect(router.sent[0]!.headers.get(SIMULATE_HEADER)).toBeNull();
  });

  it("fails closed with the no-cost reply when the key, URL, model or budget binding is missing, or the URL is not https", async () => {
    const router = mockRouter();
    for (const env of [{}, { ...ENV, LLM_DEFAULT_KEY: "" }, { ...ENV, LLM_DEFAULT_MODEL: "" }, { ...ENV, LLM_DEFAULT_BASE_URL: "http://router.mock.test/v1" }, { ...ENV, LLM_DEFAULT_BASE_URL: "https://u:p@router.mock.test/v1" }]) {
      await assertQuotaOut(await handleDefault({ request: chatRequest(hello(false)), env: { ...env, LLM_BUDGET: namespace().ns } }, { fetch: router.fetch }), false);
    }
    await assertQuotaOut(await handleDefault({ request: chatRequest(hello(false)), env: ENV }, { fetch: router.fetch }), false); // no LLM_BUDGET binding
    const broken = { reserve: () => Promise.reject(new Error("unreachable")), settle: () => Promise.resolve() };
    await assertQuotaOut(await handleDefault({ request: chatRequest(hello(false)), env: ENV }, { fetch: router.fetch, budget: broken }), false);
    expect(router.sent).toHaveLength(0);
  });

  it("per-visitor limit: the 41st call of a visitor in a day gets the quota-out reply; another visitor still gets the model", async () => {
    const router = mockRouter({ cost: 0 });
    const env = { ...ENV, LLM_BUDGET: namespace({ LLM_GLOBAL_CALLS_PER_MINUTE: "1000" }).ns };
    const from = (ip: string) => handleDefault({ request: chatRequest(hello(false), { "cf-connecting-ip": ip }), env }, { fetch: router.fetch });
    for (let i = 0; i < 40; i++) expect((await (await from("198.51.100.1")).json()).choices[0].message.content).toBe("Hello from the mock router.");
    await assertQuotaOut(await from("198.51.100.1"), false);
    expect((await (await from("198.51.100.2")).json()).choices[0].message.content).toBe("Hello from the mock router.");
    expect(router.sent).toHaveLength(41);
  });

  it("guided demo: with the budget spent its fixed prompt still gets the scripted answer, and other prompts the quota-out text", async () => {
    const router = mockRouter();
    const headers = { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT };
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const ask = async (body: object) => (await (await handleDefault({ request: chatRequest(body, headers), env }, { fetch: router.fetch })).json()).choices[0];
    const front = await ask({ messages: [{ role: "system", content: "front_desk" }, { role: "user", content: GUIDED_PROMPTS[0] }], tools: [tool("requisition_agent"), tool("policy_explainer")] });
    expect(front.finish_reason).toBe("tool_calls");
    expect(front.message.tool_calls[0].function.name).toBe("requisition_agent");
    const agent = await ask({ messages: [{ role: "user", content: `Please handle: ${GUIDED_PROMPTS[0]}.` }], tools: [tool("website_get_request_status"), tool("website_create_requisition")] });
    expect(agent.message.tool_calls[0].function.name).toBe("website_create_requisition");
    expect(JSON.parse(agent.message.tool_calls[0].function.arguments)).toEqual({ items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" });
    const after = await ask({ messages: [{ role: "user", content: GUIDED_PROMPTS[0] }, { role: "assistant", content: null }, { role: "tool", content: "{}" }], tools: [tool("website_create_requisition")] });
    expect(after.finish_reason).toBe("stop");
    expect(after.message.content).toMatch(/scripted/);
    expect((await ask(hello(false))).message.content).toBe(QUOTA_OUT_TEXT);
    // Streamed tool calls use the ordinary chunk format, with no error member.
    const sse = await handleDefault({ request: chatRequest({ stream: true, messages: [{ role: "user", content: GUIDED_PROMPTS[0] }], tools: [tool("requisition_agent")] }, headers), env }, { fetch: router.fetch });
    const { chunks } = await readSse(sse);
    expect(chunks.some(hasError)).toBe(false);
    expect(chunks.find((c) => c.choices[0].delta.tool_calls)?.choices[0].delta.tool_calls[0]).toMatchObject({ index: 0, function: { name: "requisition_agent" } });
    expect(chunks.at(-1).choices[0].finish_reason).toBe("tool_calls");
    expect(router.sent).toHaveLength(0);
  });
});

describe("budget ledger (Durable Object)", () => {
  it("holds the judging-week reserve until Sun 10 Jan 2027 00:00 PT", () => {
    const limits = limitsFrom({});
    expect(limits).toEqual({ totalMicros: 25_000_000, reserveMicros: 10_000_000, visitorDailyCalls: 40, globalPerMinute: 30 });
    expect(spendable(limits, Date.parse("2027-01-10T07:59:59Z"))).toBe(15_000_000);
    expect(spendable(limits, RESERVE_OPENS_AT)).toBe(25_000_000);
    expect(new Date(RESERVE_OPENS_AT).toLocaleString("en-US", { timeZone: "America/Los_Angeles" })).toBe("1/10/2027, 12:00:00 AM");
  });

  it("refuses the reserve before 10 Jan and spends it from 10 Jan", async () => {
    let now = Date.parse("2027-01-09T12:00:00Z");
    const storage = new MemStorage();
    const ledger = new BudgetLedger(storage, limitsFrom({ LLM_BUDGET_TOTAL_MICROS: "3000", LLM_BUDGET_RESERVE_MICROS: "2000" }), () => now);
    expect(await ledger.reserve("v", 1000)).toEqual({ ok: true });
    expect(await ledger.reserve("v", 1)).toEqual({ ok: false, reason: "budget" });
    now = RESERVE_OPENS_AT;
    expect(await ledger.reserve("v", 2000)).toEqual({ ok: true });
    expect(await ledger.reserve("v", 1)).toEqual({ ok: false, reason: "budget" });
    await ledger.settle(2000, 500); // the real cost was lower
    expect(await ledger.spent()).toBe(1500);
    expect(await ledger.reserve("v", 1000)).toEqual({ ok: true });
  });

  it("global rate limit per minute, and per-visitor counts reset on a new UTC day", async () => {
    let now = Date.parse("2026-12-24T10:00:00Z");
    const ledger = new BudgetLedger(new MemStorage(), limitsFrom({ LLM_GLOBAL_CALLS_PER_MINUTE: "2", LLM_VISITOR_DAILY_CALLS: "3" }), () => now);
    expect((await ledger.reserve("a", 1)).ok).toBe(true);
    expect((await ledger.reserve("b", 1)).ok).toBe(true);
    expect(await ledger.reserve("c", 1)).toEqual({ ok: false, reason: "rate" });
    now += 60_000;
    expect((await ledger.reserve("a", 1)).ok).toBe(true);
    expect((await ledger.reserve("a", 1)).ok).toBe(true);
    now += 60_000;
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    now = Date.parse("2026-12-25T00:00:01Z");
    expect((await ledger.reserve("a", 1)).ok).toBe(true);
  });

  it("the Durable Object client speaks /reserve and /settle and rejects malformed calls", async () => {
    const { ns, storage } = namespace();
    const client = budgetClient(ns);
    expect(await client.reserve("v", 10)).toEqual({ ok: true });
    await client.settle(10, 3);
    expect(storage.m.get("spent")).toBe(3);
    const obj = new LlmBudget({ storage }, {});
    expect((await obj.fetch(new Request("https://x/reserve", { method: "POST", body: JSON.stringify({ visitor: 1, micros: -1 }) }))).status).toBe(404);
  });
});

describe("helpers", () => {
  it("the visitor hash hides the address and changes daily", async () => {
    const r = new Request("https://buyer.test/", { headers: { "cf-connecting-ip": "203.0.113.7" } });
    const a = await visitorHash(r, SITE_KEY, BEFORE_RESERVE);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain("203");
    expect(await visitorHash(r, SITE_KEY, BEFORE_RESERVE)).toBe(a);
    expect(await visitorHash(r, SITE_KEY, BEFORE_RESERVE + 86_400_000)).not.toBe(a);
  });

  it("cost: router-reported cost, else token prices, else the reservation", () => {
    const config = configFrom({ ...ENV, LLM_PRICE_INPUT_MICROS_PER_MTOK: "100000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "400000" })!;
    expect(costMicros({ cost: 0.0012 }, config)).toBe(1200);
    expect(costMicros({ prompt_tokens: 1000, completion_tokens: 100 }, config)).toBe(140);
    expect(costMicros(null, configFrom(ENV)!)).toBe(1000);
  });

  it("max_tokens is capped; only conversation fields pass", () => {
    const config = configFrom({ ...ENV, LLM_MAX_TOKENS: "256" })!;
    expect(upstreamBody({ messages: [], max_tokens: 10 }, config, false)).toEqual({ model: "mock/small-model", messages: [], max_tokens: 10, stream: false });
    expect(upstreamBody({ messages: [], max_tokens: 10_000, plugins: [1], transforms: [1], models: ["x"] }, config, false)).toEqual({ model: "mock/small-model", messages: [], max_tokens: 256, stream: false });
  });
});
