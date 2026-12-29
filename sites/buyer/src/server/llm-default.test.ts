// /llm/default (functions/llm/): design §4 LLM spend, contracts llm/default-endpoint.md.
// Offline: the upstream router is a mock fetch and the budget Durable Object runs on a Map.
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { QUOTA_OUT_TEXT, SIMULATE_BUDGET_SPENT, SIMULATE_HEADER } from "../../../../packages/contracts/src/llm";
import { BudgetLedger, LlmBudget, RESERVE_OPENS_AT, budgetClient, limitsFrom, spendable, type BudgetNamespace, type LedgerStorage } from "../../functions/llm/lib/budget";
import { MAX_BODY_BYTES, UPSTREAM_DOWN, costMicros, configFrom, handleDefault, upstreamBody, visitorHash, type LlmEnv } from "../../functions/llm/lib/handler";
import { GUIDED_PROMPTS, QUOTES_PROMPT } from "../../functions/llm/lib/script";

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

type Sent = { url: string; headers: Headers; body: Record<string, unknown>; raw: string };
/** UTF-8 size of a body as the upstream received it: the worst case is taken from it, not from the bytes the visitor sent. */
const utf8 = (s: string) => new TextEncoder().encode(s).byteLength;
/** A mock OpenAI-compatible router: answers streamed or not, with a usage block carrying a cost. */
function mockRouter(opts: { status?: number; cost?: number } = {}) {
  const sent: Sent[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url: String(input), headers: new Headers(init?.headers), body, raw: String(init?.body) });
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
    expect(s!.headers.get("cf-connecting-ip")).toBeNull(); // the visitor address never reaches the model router
    expect(JSON.stringify(s)).not.toContain(VISITOR_KEY);
    expect(JSON.stringify(s)).not.toContain("203.0.113.7");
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
    const text = await res.text();
    expect(text).toBe(UPSTREAM_DOWN);
    expect(text).not.toContain("upstream says no");
    expect(storage.m.get("spent")).toBe(0);
  });

  it("an upstream that does not answer at all (network error or timeout) is the same visible 502 message, charged the worst case (it may have been billed)", async () => {
    const { ns, storage } = namespace();
    const bodies: string[] = [];
    const fetch = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => { bodies.push(String(init?.body)); throw new TypeError("fetch failed"); }) as unknown as typeof globalThis.fetch;
    const env = { ...ENV, LLM_BUDGET: ns, LLM_PRICE_INPUT_MICROS_PER_MTOK: "1000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2000000" };
    let charged = 0;
    for (const stream of [false, true]) {
      const request = chatRequest(hello(stream));
      const res = await handleDefault({ request, env }, { fetch });
      charged += Math.max(1000, utf8(bodies.at(-1)!) + 1024 * 2);
      expect(res.status).toBe(502);
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(await res.text()).toBe(UPSTREAM_DOWN);
    }
    expect(storage.m.get("spent")).toBe(charged);
  });

  it("a call that times out after it was sent is never refunded: the counter keeps the worst case, so real spend cannot exceed it", async () => {
    // The mock router receives the request (it may bill it) and never answers; the handler's own
    // timeout (LLM_UPSTREAM_TIMEOUT_MS, at least 1 s) aborts the fetch.
    const sent: string[] = [];
    const fetch = vi.fn((_: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      sent.push(String(init?.body));
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })) as unknown as typeof globalThis.fetch;
    const env = { ...ENV, LLM_UPSTREAM_TIMEOUT_MS: "1000", LLM_PRICE_INPUT_MICROS_PER_MTOK: "3000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "15000000" };
    for (const stream of [false, true]) {
      const { ns, storage } = namespace();
      const request = chatRequest(hello(stream));
      const res = await handleDefault({ request, env: { ...env, LLM_BUDGET: ns } }, { fetch });
      expect(res.status).toBe(502);
      expect(await res.text()).toBe(UPSTREAM_DOWN);
      const bytes = utf8(sent.at(-1)!);
      const worst = Math.ceil((bytes * 3_000_000 + 1024 * 15_000_000) / 1_000_000);
      expect(worst).toBeGreaterThan(1000); // more than the flat reservation
      expect(storage.m.get("spent")).toBe(worst);
    }
    expect(sent).toHaveLength(2);
  }, 10_000);

  for (const status of [408, 504, 524]) {
    it(`an upstream timeout status ${status} is a 502 charged the worst case, not refunded`, async () => {
      const router = mockRouter({ status });
      const { ns, storage } = namespace();
      const env = { ...ENV, LLM_BUDGET: ns, LLM_PRICE_INPUT_MICROS_PER_MTOK: "1000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2000000" };
      const request = chatRequest(hello(false));
      const res = await handleDefault({ request, env }, { fetch: router.fetch });
      expect(res.status).toBe(502);
      expect(await res.text()).toBe(UPSTREAM_DOWN);
      expect(storage.m.get("spent")).toBe(Math.max(1000, utf8(router.sent[0]!.raw) + 1024 * 2));
    });
  }

  it("only POST /llm/default/chat/completions with a JSON messages list is served", async () => {
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const router = mockRouter();
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/chat/completions"), env }, { fetch: router.fetch })).status).toBe(405);
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/embeddings", { method: "POST", body: "{}" }), env }, { fetch: router.fetch })).status).toBe(404);
    expect((await handleDefault({ request: new Request("https://buyer.test/llm/default/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" }), env }, { fetch: router.fetch })).status).toBe(400);
    expect((await handleDefault({ request: chatRequest({ messages: [] }), env }, { fetch: router.fetch })).status).toBe(400);
    expect((await handleDefault({ request: chatRequest({ messages: [{ role: "user", content: "x".repeat(300 * 1024) }] }), env }, { fetch: router.fetch })).status).toBe(413);
    expect(router.sent).toHaveLength(0);
  });
});

describe("/llm/default: size limit and worst case from the exact body sent upstream (review of PR #42)", () => {
  // Production prices and reservation (deploy config): $0.50 and $2.50 per million tokens, 135000 micro-dollars.
  const PROD = { ...ENV, LLM_CALL_RESERVE_MICROS: "135000", LLM_PRICE_INPUT_MICROS_PER_MTOK: "500000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2500000" };
  const rawRequest = (body: string | Uint8Array<ArrayBuffer>) => new Request("https://buyer.test/llm/default/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body });
  /** A visitor body whose one tool's parameters carry `count` copies of the 4-byte literal 1e20 (sent as 21 bytes each). */
  const expanding = (count: number) => `{"messages":[{"role":"user","content":"Hi"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","examples":[${Array(count).fill("1e20").join(",")}]}}}]}`;
  const recordingBudget = () => {
    const reserves: number[] = [];
    const settles: [number, number][] = [];
    const budget = {
      reserve: vi.fn(async (_v: string, micros: number) => { reserves.push(micros); return { ok: true } as const; }),
      settle: vi.fn(async (_v: string, reserved: number, actual: number) => { settles.push([reserved, actual]); }),
    };
    return { budget, reserves, settles };
  };
  /** A mock upstream that receives the body and then fails as a timeout would: charged the worst case. */
  const timingOut = () => {
    const bodies: string[] = [];
    const fetch = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => { bodies.push(String(init?.body)); throw new DOMException("timed out", "TimeoutError"); }) as unknown as typeof globalThis.fetch;
    return { fetch, bodies };
  };
  /** Bytes the upstream receives for a one-message request with empty content (measured, not computed). */
  const overhead = async () => {
    const probe = mockRouter({ cost: 0.0001 });
    await handleDefault({ request: chatRequest({ messages: [{ role: "user", content: "" }] }), env: PROD }, { fetch: probe.fetch, budget: recordingBudget().budget });
    return utf8(probe.sent[0]!.raw);
  };

  it("an expanding number literal (1e20) that fits as received but not as sent is a 413 before anything is reserved or sent", async () => {
    const text = expanding(52_000);
    expect(utf8(text)).toBeLessThanOrEqual(MAX_BODY_BYTES); // passes the received-bytes check
    expect(utf8(JSON.stringify(JSON.parse(text)))).toBeGreaterThan(4 * MAX_BODY_BYTES);
    const { budget, reserves, settles } = recordingBudget();
    const upstream = timingOut();
    const res = await handleDefault({ request: rawRequest(text), env: PROD }, { fetch: upstream.fetch, budget });
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(upstream.bodies).toHaveLength(0);
    expect(reserves).toEqual([]);
    expect(settles).toEqual([]);
  });

  it("an expanding literal within the limit is reserved and charged the worst case of the bytes sent, not the bytes received", async () => {
    const text = expanding(5_000);
    const env = { ...ENV, LLM_PRICE_INPUT_MICROS_PER_MTOK: "1000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2000000" };
    const { budget, reserves, settles } = recordingBudget();
    const upstream = timingOut();
    const res = await handleDefault({ request: rawRequest(text), env }, { fetch: upstream.fetch, budget });
    expect(res.status).toBe(502);
    expect(upstream.bodies).toHaveLength(1);
    const sentBytes = utf8(upstream.bodies[0]!);
    expect(sentBytes).toBeGreaterThan(4 * utf8(text));
    const worst = sentBytes + 1024 * 2;
    expect(reserves).toEqual([worst]); // the reservation covers the worst case of what is sent
    expect(settles).toEqual([[worst, worst]]); // the timeout is charged exactly that, never more than reserved
  });

  it("a sent body of exactly MAX_BODY_BYTES is forwarded; its worst case at production prices fits the 135000 reservation", async () => {
    const pad = MAX_BODY_BYTES - (await overhead());
    const { budget, reserves, settles } = recordingBudget();
    const router = mockRouter({ cost: 0.0001 });
    const res = await handleDefault({ request: chatRequest({ messages: [{ role: "user", content: "x".repeat(pad) }] }), env: PROD }, { fetch: router.fetch, budget });
    expect(res.status).toBe(200);
    expect(utf8(router.sent[0]!.raw)).toBe(MAX_BODY_BYTES);
    expect(Math.ceil((MAX_BODY_BYTES * 500_000 + 1024 * 2_500_000) / 1_000_000)).toBeLessThanOrEqual(135_000);
    expect(reserves).toEqual([135_000]);
    expect(settles).toEqual([[135_000, 100]]);
  });

  it("a sent body one byte over MAX_BODY_BYTES is a 413, with nothing reserved or sent", async () => {
    const pad = MAX_BODY_BYTES - (await overhead()) + 1;
    const { budget, reserves, settles } = recordingBudget();
    const router = mockRouter();
    const request = chatRequest({ messages: [{ role: "user", content: "x".repeat(pad) }] });
    expect((await request.clone().arrayBuffer()).byteLength).toBeLessThanOrEqual(MAX_BODY_BYTES); // fits as received
    const res = await handleDefault({ request, env: PROD }, { fetch: router.fetch, budget });
    expect(res.status).toBe(413);
    expect(router.sent).toHaveLength(0);
    expect(reserves).toEqual([]);
    expect(settles).toEqual([]);
  });

  it("invalid UTF-8 that grows when re-encoded (U+FFFD, 3 bytes each) is measured as sent: a 413, nothing reserved", async () => {
    const head = new TextEncoder().encode('{"messages":[{"role":"user","content":"');
    const tail = new TextEncoder().encode('"}]}');
    const raw = new Uint8Array(head.length + 100_000 + tail.length).fill(0xff);
    raw.set(head);
    raw.set(tail, raw.length - tail.length);
    expect(raw.byteLength).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const { budget, reserves } = recordingBudget();
    const router = mockRouter();
    const res = await handleDefault({ request: rawRequest(raw), env: PROD }, { fetch: router.fetch, budget });
    expect(res.status).toBe(413);
    expect(router.sent).toHaveLength(0);
    expect(reserves).toEqual([]);
  });
});

describe("/llm/default: only the request shape the site pays for (review of PR #27)", () => {
  const fn = (name: string) => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } });
  const send = async (body: object, headers: Record<string, string> = {}, env: LlmEnv = { ...ENV, LLM_BUDGET: namespace().ns }) => {
    const router = mockRouter();
    const res = await handleDefault({ request: chatRequest(body, headers), env }, { fetch: router.fetch });
    return { res, router };
  };

  it("rebuilds messages and function tools field by field; extra fields and options are dropped", async () => {
    const { res, router } = await send({
      model: "x", stream: false, temperature: 0.3, top_p: 0.9, parallel_tool_calls: false, tool_choice: "auto",
      web_search_options: { search_context_size: "high" }, plugins: [{ id: "web" }], modalities: ["text", "audio"], audio: { voice: "x" }, reasoning: { effort: "high" }, n: 4,
      messages: [
        { role: "system", content: "front_desk", cache_control: { type: "ephemeral" } },
        { role: "user", content: [{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } }], name: "v" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "requisition_agent", arguments: "{}" }, extra: 1 }], annotations: [1] },
        { role: "tool", tool_call_id: "c1", name: "requisition_agent", content: "{}" },
      ],
      tools: [{ ...fn("requisition_agent"), function: { ...fn("requisition_agent").function, strict: true, extra: 1 }, cache_control: {} }],
    });
    expect(res.status).toBe(200);
    expect(router.sent[0]!.body).toEqual({
      model: "mock/small-model", max_tokens: 1024, stream: false, temperature: 0.3, top_p: 0.9, parallel_tool_calls: false, tool_choice: "auto",
      messages: [
        { role: "system", content: "front_desk" },
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "requisition_agent", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "requisition_agent", content: "{}" },
      ],
      tools: [{ type: "function", function: { name: "requisition_agent", description: "d", parameters: { type: "object", properties: {} }, strict: true } }],
    });
  });

  it("refuses provider server tools (web search and others) with a 400 and calls nothing", async () => {
    for (const t of [{ type: "openrouter:web_search" }, { type: "web_search" }, { type: "web_search_preview" }, { type: "file_search" }, { type: "code_interpreter" },
      { type: "web_search_20250305", name: "web_search" }, { type: "mcp", server_url: "https://x.test" }, { type: "function" }, { type: "function", function: { name: "" } }, "web_search"]) {
      const { res, router } = await send({ messages: [{ role: "user", content: "Hi" }], tools: [fn("ok"), t] });
      expect(res.status, JSON.stringify(t)).toBe(400);
      expect(await res.text()).toMatch(/function tools/);
      expect(router.sent).toHaveLength(0);
    }
  });

  it("refuses image, audio, file and other non-text content parts with a 400 and calls nothing", async () => {
    for (const part of [{ type: "image_url", image_url: { url: "https://x.test/a.png" } }, { type: "input_audio", input_audio: { data: "AA==", format: "wav" } },
      { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AA==" } }, { type: "input_file", file_id: "f" }, { type: "text" }, "text"]) {
      const { res, router } = await send({ messages: [{ role: "user", content: [{ type: "text", text: "Read this" }, part] }] });
      expect(res.status, JSON.stringify(part)).toBe(400);
      expect(await res.text()).toMatch(/text only/);
      expect(router.sent).toHaveLength(0);
    }
  });

  it("refuses unknown roles, malformed tool calls and malformed tool messages", async () => {
    for (const messages of [[{ role: "function", name: "f", content: "x" }], [{ role: "user" }], ["hi"],
      [{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "web_search_call" }] }], [{ role: "tool", content: "{}" }]]) {
      const { res, router } = await send({ messages });
      expect(res.status, JSON.stringify(messages)).toBe(400);
      expect(router.sent).toHaveLength(0);
    }
  });

  it("refuses a bad shape the same way when the budget is spent (simulate header)", async () => {
    const { res } = await send({ messages: [{ role: "user", content: "Hi" }], tools: [{ type: "openrouter:web_search" }] }, { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT });
    expect(res.status).toBe(400);
  });

  it("drops tool_choice and parallel_tool_calls without tools, and out-of-range or non-standard values", () => {
    const config = configFrom(ENV)!;
    expect(upstreamBody({ messages: [], tool_choice: "required", parallel_tool_calls: true, temperature: 9, top_p: "1" }, config, false)).toEqual({ model: "mock/small-model", messages: [], max_tokens: 1024, stream: false });
    expect(upstreamBody({ messages: [], tools: [fn("a")], tool_choice: { type: "allowed_tools", mode: "auto" } }, config, false).tool_choice).toBeUndefined();
    expect(upstreamBody({ messages: [], tools: [fn("a")], tool_choice: { type: "function", function: { name: "a", x: 1 } } }, config, false).tool_choice).toEqual({ type: "function", function: { name: "a" } });
  });
});

describe("/llm/default: abuse limits (review of PR #27)", () => {
  it("accepts only Content-Type: application/json (a cross-site simple text/plain POST gets 415)", async () => {
    const router = mockRouter();
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""]) {
      const request = new Request("https://buyer.test/llm/default/chat/completions", { method: "POST", headers: type ? { "content-type": type } : {}, body: JSON.stringify(hello(false)) });
      if (!type) request.headers.delete("content-type");
      expect((await handleDefault({ request, env }, { fetch: router.fetch })).status, type).toBe(415);
    }
    expect((await handleDefault({ request: chatRequest(hello(false), { "content-type": "Application/JSON; charset=utf-8" }), env }, { fetch: router.fetch })).status).toBe(200);
    expect(router.sent).toHaveLength(1);
  });

  it("refuses a browser Origin other than the site's own with 403; its own Origin and no Origin are served", async () => {
    const router = mockRouter();
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    expect((await handleDefault({ request: chatRequest(hello(false), { origin: "https://evil.test" }), env }, { fetch: router.fetch })).status).toBe(403);
    expect((await handleDefault({ request: chatRequest(hello(false), { origin: "null" }), env }, { fetch: router.fetch })).status).toBe(403);
    expect(router.sent).toHaveLength(0);
    expect((await handleDefault({ request: chatRequest(hello(false), { origin: "https://buyer.test" }), env }, { fetch: router.fetch })).status).toBe(200);
    expect((await handleDefault({ request: chatRequest(hello(false)), env }, { fetch: router.fetch })).status).toBe(200);
  });

  for (const status of [402, 429]) {
    for (const stream of [false, true]) {
      // Chris, 25 Dec: 200 only for the quota-out reply, which is our own budget counter; an
      // upstream 402 or 429 is a real upstream failure, so a 502 with the visible message.
      it(`an upstream ${status} (key out of credit or rate limited, stream ${stream}) is a real upstream failure: 502 with the visible message, reservation refunded`, async () => {
        const router = mockRouter({ status });
        const { ns, storage } = namespace();
        const res = await handleDefault({ request: chatRequest(hello(stream)), env: { ...ENV, LLM_BUDGET: ns } }, { fetch: router.fetch });
        expect(res.status).toBe(502);
        expect(res.headers.get("content-type")).toContain("text/plain");
        const text = await res.text();
        expect(text).toBe(UPSTREAM_DOWN);
        expect(text).not.toContain(QUOTA_OUT_TEXT);
        expect(text).not.toContain("upstream says no");
        expect(storage.m.get("spent")).toBe(0);
      });
    }
  }

  it("a failure while reading a non-streamed answer is a 502, not an unhandled error, and charges the worst case", async () => {
    const { ns, storage } = namespace();
    const body = new ReadableStream({ pull(c) { c.error(new Error("timed out")); } });
    const bodies: string[] = [];
    const fetch = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => { bodies.push(String(init?.body)); return new Response(body, { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof globalThis.fetch;
    const env = { ...ENV, LLM_BUDGET: ns, LLM_PRICE_INPUT_MICROS_PER_MTOK: "1000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "2000000" };
    const request = chatRequest(hello(false));
    const res = await handleDefault({ request, env }, { fetch });
    expect(res.status).toBe(502);
    expect(storage.m.get("spent")).toBe(Math.max(1000, utf8(bodies[0]!) + 1024 * 2));
  });

  it("an aborted stream is still settled, at the worst case for the request rather than the flat reservation", async () => {
    const router = mockRouter({ cost: 0.0002 });
    const { ns, storage } = namespace();
    const waits: Promise<unknown>[] = [];
    const env = { ...ENV, LLM_BUDGET: ns, LLM_PRICE_INPUT_MICROS_PER_MTOK: "3000000", LLM_PRICE_OUTPUT_MICROS_PER_MTOK: "15000000" };
    const request = chatRequest(hello(true));
    const res = await handleDefault({ request, env, waitUntil: (p) => waits.push(p) }, { fetch: router.fetch });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("visitor aborted");
    await Promise.all(waits);
    expect(storage.m.get("spent")).toBe(Math.ceil((utf8(router.sent[0]!.raw) * 3_000_000 + 1024 * 15_000_000) / 1_000_000));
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
    const after = await ask({ messages: [{ role: "user", content: GUIDED_PROMPTS[0] }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "website_create_requisition", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "{}" }], tools: [tool("website_create_requisition")] });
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

  it.each([[3, 1, "Copy paper", [], 5000], [4, 1, "Bread flour", [], 6000], [5, 25, "Ergonomic office chairs", ["lumbar support"], 700000]] as const)("guided demo step 6, prompt %i: with the budget spent the script requests %i of %s and goes on to quotes", async (n, quantity, description, requirements, amount_minor) => {
    const router = mockRouter();
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const ask = async (messages: object[], ...tools: string[]) => (await (await handleDefault({ request: chatRequest({ messages, tools: tools.map(tool) }, { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT }), env }, { fetch: router.fetch })).json()).choices[0].message;
    const turn = (name: string, result: object) => [{ role: "user", content: GUIDED_PROMPTS[n] }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: JSON.stringify(result) }];
    const made = await ask([{ role: "user", content: GUIDED_PROMPTS[n] }], "website_create_requisition");
    expect(JSON.parse(made.tool_calls[0].function.arguments)).toEqual({ items: [{ description, quantity, requirements }], budget_cap: { amount_minor, currency: "USD" }, need_by: "2027-01-30" });
    const ready = await ask(turn("website_create_requisition", { status: "succeeded", result: { state: "prechecked", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }), "website_create_requisition");
    const front = await ask(turn("requisition_agent", { cruse: 1, text: ready.content }), "requisition_agent", "quote_collector");
    expect(front.tool_calls[0].function.name).toBe("quote_collector");
  });

  it("guided demo step 1: with the budget spent the script goes on to quotes once the requisition passed the precheck", async () => {
    const router = mockRouter();
    const headers = { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT };
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const ask = async (body: object) => (await (await handleDefault({ request: chatRequest(body, headers), env }, { fetch: router.fetch })).json()).choices[0].message;
    // What each agent sees: its own request, its tool call, and that tool's result as the runtime writes it.
    const turn = (said: string, name: string, result: object) => [{ role: "user", content: said }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: JSON.stringify(result) }];
    const requisitionTools = [tool("website_create_requisition"), tool("website_get_request_status")];
    const frontTools = [tool("requisition_agent"), tool("quote_collector"), tool("policy_explainer")];
    const quoteTools = [tool("website_request_quotes")];
    const created = (result: object, prompt: string = GUIDED_PROMPTS[0]) => ask({ messages: turn(prompt, "website_create_requisition", result), tools: requisitionTools });

    const made = await created({ status: "succeeded", result: { state: "prechecked", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } });
    expect(made.content).toMatch(/^Requisition req_Yx3uCIeF5Y3w5PIf is created and ready for quotes\. \(Guided demo, scripted reply/);
    const front = await ask({ messages: turn(GUIDED_PROMPTS[0], "requisition_agent", { cruse: 1, text: made.content }), tools: frontTools });
    expect(front.tool_calls[0].function.name).toBe("quote_collector");
    const request = JSON.parse(front.tool_calls[0].function.arguments).request;
    const quotes = await ask({ messages: [{ role: "user", content: request }], tools: quoteTools });
    expect(quotes.tool_calls[0].function.name).toBe("website_request_quotes");
    expect(JSON.parse(quotes.tool_calls[0].function.arguments)).toEqual({ requisition_id: "req_Yx3uCIeF5Y3w5PIf", supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] });
    // It asks once: after the result, both agents finish with a labelled sentence.
    const asked = await ask({ messages: turn(request, "website_request_quotes", { status: "succeeded", result: { state: "quotes_requested", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }), tools: quoteTools });
    expect(asked.tool_calls).toBeUndefined();
    const end = await ask({ messages: turn(GUIDED_PROMPTS[0], "quote_collector", { cruse: 1, text: asked.content }), tools: frontTools });
    expect(end.tool_calls).toBeUndefined();
    expect(end.content).toMatch(/^The quote step has finished.*Guided demo, scripted reply/);

    // A declined, refused or unclear quote request is not asked again and not called sent.
    for (const result of [{ status: "cancelled" }, { status: "unknown", requestId: "x" }, "Error from tool: quotes are not available"]) {
      const m = await ask({ messages: turn(request, "website_request_quotes", result as object), tools: quoteTools });
      expect(m.tool_calls).toBeUndefined();
      expect(m.content).toMatch(/^The quote step has finished; its result is shown above, including the reason if no quotes were requested\./);
    }

    // No quotes for a requisition that was declined, unclear or stopped by policy, or for step 6.
    for (const m of [
      await created({ status: "cancelled" }),
      await created({ status: "unknown", requestId: "x" }),
      await created({ status: "unknown", result: { state: "prechecked", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }),
      await created({ status: "succeeded", result: { state: "blocked", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }),
      await created({ status: "succeeded", result: { state: "prechecked", requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }, GUIDED_PROMPTS[1]),
    ]) {
      expect(m.tool_calls).toBeUndefined();
      expect(m.content).not.toMatch(/ready for quotes/);
      const next = await ask({ messages: turn(GUIDED_PROMPTS[0], "requisition_agent", { cruse: 1, text: m.content }), tools: frontTools });
      expect(next.tool_calls).toBeUndefined();
    }
    expect(router.sent).toHaveLength(0);
  });

  it("guided demo step 2: with the budget spent, asking for quotes finds the chat's newest request and asks once", async () => {
    const router = mockRouter();
    const headers = { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT };
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const ask = async (body: object) => (await (await handleDefault({ request: chatRequest(body, headers), env }, { fetch: router.fetch })).json()).choices[0].message;
    const frontTools = [tool("requisition_agent"), tool("quote_collector")];
    const id = "0b8f6a52-3c1d-4e7a-9f20-5d6c7b8a9e01";
    const press = (...said: string[]) => [...said.flatMap((content) => [{ role: "user", content: GUIDED_PROMPTS[0] }, { role: "assistant", content }]), { role: "user", content: QUOTES_PROMPT }];
    const then = (messages: object[], name: string, text: string) => ask({ messages: [...messages, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: JSON.stringify({ cruse: 1, text }) }], tools: frontTools });
    const args = (m: { tool_calls: { function: { name: string; arguments: string } }[] }) => [m.tool_calls[0]!.function.name, JSON.parse(m.tool_calls[0]!.function.arguments)];

    // A requisition ID in the chat: straight to the quote collector, for the newest one, then done.
    const known = press("Requisition req_older1 was made.", "Your requisition req_Yx3uCIeF5Y3w5PIf is ready. Shall I get quotes?");
    const direct = args(await ask({ messages: known, tools: frontTools }));
    expect(direct).toEqual(["quote_collector", { request: "Request binding quotes for req_Yx3uCIeF5Y3w5PIf from all three suppliers." }]);
    const collected = await ask({ messages: [{ role: "user", content: direct[1].request }], tools: [tool("website_request_quotes")] });
    expect(args(collected)[1]).toMatchObject({ requisition_id: "req_Yx3uCIeF5Y3w5PIf" });
    const end = await then(known, "quote_collector", "The quote step has finished; its result is shown above, including the reason if no quotes were requested.");
    expect(end.tool_calls).toBeUndefined();
    expect(end.content).toMatch(/^The quote step has finished.*Guided demo, scripted reply/);

    // Only a request ID, as a live model often answers: it is looked up first, and only a waiting request goes on.
    const byRequest = press(`Done. The request ID is ${id}.`);
    const look = args(await ask({ messages: byRequest, tools: frontTools }));
    expect(look[0]).toBe("requisition_agent");
    const lookup = await ask({ messages: [{ role: "user", content: look[1].request }], tools: [tool("website_create_requisition"), tool("website_get_request_status")] });
    expect(args(lookup)).toEqual(["website_get_request_status", { request_id: id }]);
    const answer = (state: string) => ask({ messages: [{ role: "user", content: look[1].request }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "website_get_request_status", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: JSON.stringify({ status: "succeeded", result: { known: true, state, requisition_id: "req_Yx3uCIeF5Y3w5PIf" } }) }], tools: [tool("website_get_request_status")] });
    expect(args(await then(byRequest, "requisition_agent", (await answer("prechecked")).content))[0]).toBe("quote_collector");
    const no = await then(byRequest, "requisition_agent", (await answer("quotes_requested")).content);
    expect(no.tool_calls).toBeUndefined();
    expect(no.content).toMatch(/^That request is not ready for quotes/);

    // Nothing to ask about: it says so and calls nothing.
    const none = await ask({ messages: [{ role: "user", content: QUOTES_PROMPT }], tools: frontTools });
    expect(none.tool_calls).toBeUndefined();
    expect(none.content).toMatch(/^I can't see a request in this chat/);
    expect(router.sent).toHaveLength(0);
  });

  it("guided demo step 6: with the budget spent the blocked-case prompt gets its own labelled scripted answer", async () => {
    const router = mockRouter();
    const headers = { [SIMULATE_HEADER]: SIMULATE_BUDGET_SPENT };
    const env = { ...ENV, LLM_BUDGET: namespace().ns };
    const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });
    const ask = async (body: object) => (await (await handleDefault({ request: chatRequest(body, headers), env }, { fetch: router.fetch })).json()).choices[0];
    expect(GUIDED_PROMPTS[1]).toBe("8 more ergonomic chairs for $2,400 by 30 January as a separate request");
    const front = await ask({ messages: [{ role: "user", content: GUIDED_PROMPTS[1] }], tools: [tool("requisition_agent")] });
    expect(front.message.tool_calls[0].function.name).toBe("requisition_agent");
    expect(JSON.parse(front.message.tool_calls[0].function.arguments)).toEqual({ request: GUIDED_PROMPTS[1] });
    const agent = await ask({ messages: [{ role: "user", content: `Please handle: ${GUIDED_PROMPTS[1]}.` }], tools: [tool("website_create_requisition")] });
    expect(JSON.parse(agent.message.tool_calls[0].function.arguments)).toEqual({ items: [{ description: "Ergonomic office chairs", quantity: 8, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" });
    const after = await ask({ messages: [{ role: "user", content: GUIDED_PROMPTS[1] }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "website_create_requisition", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "{}" }], tools: [tool("website_create_requisition")] });
    expect(after.finish_reason).toBe("stop");
    expect(after.message.content).toMatch(/Guided demo, scripted reply/);
    expect(after.message.content).toMatch(/reason if the policy stopped it/);
    expect(router.sent).toHaveLength(0);
  });
});

describe("budget ledger (Durable Object)", () => {
  it("holds the judging-week reserve until Sun 10 Jan 2027 00:00 PT", () => {
    const limits = limitsFrom({});
    expect(limits).toEqual({ totalMicros: 25_000_000, reserveMicros: 10_000_000, reserveOpensAt: RESERVE_OPENS_AT, visitorDailyCalls: 40, visitorDailyMicros: 1_000_000, globalPerMinute: 60 });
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
    await ledger.settle("v", 2000, 500); // the real cost was lower
    expect(await ledger.spent()).toBe(1500);
    expect(await ledger.reserve("v", 1000)).toEqual({ ok: true });
  });

  it("the reserve opening time comes from config (LLM_RESERVE_OPENS_AT), as a fixed UTC instant", () => {
    const at = (v: string) => limitsFrom({ LLM_RESERVE_OPENS_AT: v }).reserveOpensAt;
    expect(at("2027-01-10T08:00:00Z")).toBe(RESERVE_OPENS_AT);
    expect(at("2027-01-12T17:30:00Z")).toBe(Date.parse("2027-01-12T17:30:00Z"));
    const limits = limitsFrom({ LLM_RESERVE_OPENS_AT: "2027-01-12T17:30:00Z" });
    expect(spendable(limits, RESERVE_OPENS_AT)).toBe(15_000_000); // the design date no longer opens it
    expect(spendable(limits, Date.parse("2027-01-12T17:29:59Z"))).toBe(15_000_000);
    expect(spendable(limits, Date.parse("2027-01-12T17:30:00Z"))).toBe(25_000_000);
    // Anything but an exact UTC instant keeps the design default: no local time, offset, date only or impossible date.
    for (const bad of ["", "2027-01-12", "2027-01-12T17:30:00", "2027-01-12T17:30:00+01:00", "2027-01-12T17:30:00.000Z", "2027-02-30T00:00:00Z", "soon", " 2027-01-12T17:30:00Z"]) {
      expect(at(bad), bad).toBe(RESERVE_OPENS_AT);
    }
  });

  it("the ledger follows the configured reserve date, not a hardcoded one", async () => {
    let now = Date.parse("2027-01-10T12:00:00Z"); // after the default date, before the configured one
    const ledger = new BudgetLedger(new MemStorage(), limitsFrom({ LLM_BUDGET_TOTAL_MICROS: "3000", LLM_BUDGET_RESERVE_MICROS: "2000", LLM_RESERVE_OPENS_AT: "2027-01-11T08:00:00Z" }), () => now);
    expect(await ledger.reserve("v", 1000)).toEqual({ ok: true });
    expect(await ledger.reserve("w", 1)).toEqual({ ok: false, reason: "budget" });
    now = Date.parse("2027-01-11T08:00:00Z");
    expect(await ledger.reserve("w", 2000)).toEqual({ ok: true });
    expect(await ledger.reserve("w", 1)).toEqual({ ok: false, reason: "budget" });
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
    const obj0 = () => new LlmBudget({ storage }, {});
    const client = budgetClient(ns);
    expect(await client.reserve("v", 10)).toEqual({ ok: true });
    await client.settle("v", 10, 3);
    expect(storage.m.get("spent")).toBe(3);
    expect(storage.m.get("v:v:paid")).toBe(3);
    expect(storage.m.get("v:v:held")).toBe(0);
    // /settle needs the visitor, so a settled cost always lands on that visitor's cap.
    expect((await obj0().fetch(new Request("https://x/settle", { method: "POST", body: JSON.stringify({ reserved: 10, actual: 3 }) }))).status).toBe(404);
    const obj = obj0();
    expect((await obj.fetch(new Request("https://x/reserve", { method: "POST", body: JSON.stringify({ visitor: 1, micros: -1 }) }))).status).toBe(404);
  });
});

describe("per-visitor spending cap: $1 a UTC day at settled cost (Chris, 25 Dec)", () => {
  const T = Date.parse("2026-12-24T10:00:00Z");
  const capped = (micros: string, now: () => number = () => T) => {
    const storage = new MemStorage();
    return { storage, ledger: new BudgetLedger(storage, limitsFrom({ LLM_VISITOR_DAILY_MICROS: micros, LLM_VISITOR_DAILY_CALLS: "1000", LLM_GLOBAL_CALLS_PER_MINUTE: "1000" }), now) };
  };

  it("defaults to $1 and refuses with reason visitor exactly past the cap", async () => {
    expect(limitsFrom({}).visitorDailyMicros).toBe(1_000_000);
    const { ledger } = capped("1000000");
    expect(await ledger.reserve("a", 400_000)).toEqual({ ok: true });
    expect(await ledger.reserve("a", 600_000)).toEqual({ ok: true }); // exactly $1: allowed
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    await ledger.settle("a", 400_000, 400_000);
    await ledger.settle("a", 600_000, 600_000);
    expect(await ledger.visitorSpend("a")).toEqual({ paid: 1_000_000, held: 0 });
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    expect(await ledger.spent()).toBe(1_000_000); // the refusals moved nothing
  });

  it("concurrent reserves for one visitor near the cap can't overshoot it", async () => {
    const { ledger } = capped("1000000");
    expect(await ledger.reserve("a", 135_000)).toEqual({ ok: true });
    await ledger.settle("a", 135_000, 100_000); // $0.10 settled
    const decisions = await Promise.all(Array.from({ length: 20 }, () => ledger.reserve("a", 135_000)));
    const granted = decisions.filter((d) => d.ok).length;
    expect(granted).toBe(Math.floor(900_000 / 135_000)); // 6 more fit under $1
    expect(decisions.filter((d) => !d.ok)).toEqual(Array(20 - granted).fill({ ok: false, reason: "visitor" }));
    const { paid, held } = await ledger.visitorSpend("a");
    expect(paid + held).toBeLessThanOrEqual(1_000_000);
    // Even if every one of them is settled at the worst case it reserved, the visitor stays under $1.
    await Promise.all(Array.from({ length: granted }, () => ledger.settle("a", 135_000, 135_000)));
    expect((await ledger.visitorSpend("a")).paid).toBe(100_000 + granted * 135_000);
    expect((await ledger.visitorSpend("a")).paid).toBeLessThanOrEqual(1_000_000);
  });

  it("a new UTC day resets the cap", async () => {
    let now = Date.parse("2026-12-24T23:59:59Z");
    const { ledger } = capped("1000", () => now);
    expect(await ledger.reserve("a", 1000)).toEqual({ ok: true });
    await ledger.settle("a", 1000, 1000);
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    now = Date.parse("2026-12-25T00:00:00Z");
    expect(await ledger.reserve("a", 1000)).toEqual({ ok: true });
    expect(await ledger.visitorSpend("a")).toEqual({ paid: 0, held: 1000 });
  });

  it("a settled cost lower than the reservation frees room; a worst-case charge is counted in full", async () => {
    const { ledger } = capped("1000");
    expect(await ledger.reserve("a", 1000)).toEqual({ ok: true });
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" }); // held in flight
    await ledger.settle("a", 1000, 200);
    expect(await ledger.visitorSpend("a")).toEqual({ paid: 200, held: 0 });
    expect(await ledger.reserve("a", 800)).toEqual({ ok: true });
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    // A timeout settled at the request's worst case (above the reservation) counts at that cost.
    await ledger.settle("a", 800, 900);
    expect(await ledger.visitorSpend("a")).toEqual({ paid: 1100, held: 0 });
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    // A call refunded because it never ran (settled at 0) gives its whole reservation back.
    const fresh = capped("1000").ledger;
    expect(await fresh.reserve("b", 1000)).toEqual({ ok: true });
    await fresh.settle("b", 1000, 0);
    expect(await fresh.reserve("b", 1000)).toEqual({ ok: true });
  });

  it("another visitor is unaffected", async () => {
    const { ledger } = capped("1000");
    expect(await ledger.reserve("a", 1000)).toEqual({ ok: true });
    await ledger.settle("a", 1000, 1000);
    expect(await ledger.reserve("a", 1)).toEqual({ ok: false, reason: "visitor" });
    expect(await ledger.reserve("b", 1000)).toEqual({ ok: true });
    expect(await ledger.visitorSpend("b")).toEqual({ paid: 0, held: 1000 });
  });

  it("the global ledger is unchanged: spent still moves by reservation and settled cost only", async () => {
    const { ledger } = capped("1000000");
    expect(await ledger.reserve("a", 135_000)).toEqual({ ok: true });
    expect(await ledger.spent()).toBe(135_000);
    await ledger.settle("a", 135_000, 1_400);
    expect(await ledger.spent()).toBe(1_400);
  });

  for (const stream of [false, true]) {
    it(`through /llm/default (stream ${stream}): the cap's refusal is the same visible reply as the call-count limit`, async () => {
      const ask = async (limits: Record<string, string>, calls: number) => {
        const router = mockRouter({ cost: 0.001 }); // settled at 1,000 micro-dollars, the reservation
        const { ns, storage } = namespace({ LLM_GLOBAL_CALLS_PER_MINUTE: "1000", ...limits });
        const env = { ...ENV, LLM_BUDGET: ns };
        const pending: Promise<unknown>[] = [];
        const call = () => handleDefault({ request: chatRequest(hello(stream), { "cf-connecting-ip": "198.51.100.7" }), env, waitUntil: (p) => pending.push(p) }, { fetch: router.fetch });
        for (let i = 0; i < calls; i++) {
          const res = await call();
          expect(res.status).toBe(200);
          await res.text(); // a stream is settled when it ends
          await Promise.all(pending);
        }
        const res = await call();
        expect(router.sent).toHaveLength(calls); // the refused call never reached the router
        return { res, storage };
      };
      const byCap = await ask({ LLM_VISITOR_DAILY_MICROS: "2500" }, 2); // 2 x 1,000 settled; a 3rd reservation would pass 2,500
      const byCount = await ask({ LLM_VISITOR_DAILY_CALLS: "2" }, 2);
      const paid = [...byCap.storage.m].find(([k]) => k.endsWith(":paid"));
      expect(paid?.[1]).toBe(2_000); // the handler settles onto the visitor's own spend
      const shape = async (r: Response) => ({ status: r.status, type: r.headers.get("content-type"), body: (await r.text()).replace(/"created":\d+/g, "") });
      const a = await shape(byCap.res), b = await shape(byCount.res);
      expect(a).toEqual(b);
      expect(a.status).toBe(200);
      expect(a.body).toContain(JSON.stringify(QUOTA_OUT_TEXT).slice(1, -1));
    });
  }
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
