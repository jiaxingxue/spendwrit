// /llm/default on the Buyer Desk origin: the site-funded default model (spec MVP Profile 0.3
// §4 default inference; design §2.1, §4 LLM spend; contracts llm/default-endpoint.md).
//
// - Forwards OpenAI-compatible chat requests to LLM_DEFAULT_BASE_URL with LLM_DEFAULT_KEY.
//   The site key and model are server-side environment values: they never reach the browser,
//   and nothing the visitor sends chooses the upstream, the model or a provider option.
// - It never takes a visitor key: no request header is forwarded, and BYOK traffic goes from
//   the browser straight to the visitor's router (there is no /llm/byok).
// - Budget, judging-week reserve, per-visitor limit and global rate limit (lib/budget.ts).
//   At any limit, or when anything it needs is missing, it fails closed with the no-cost
//   reply: HTTP 200, an ordinary assistant message (the quota-out text, or the guided demo's
//   scripted answer), never an `error` member.
// - It logs nothing: no headers, bodies, keys or visitor addresses.
import { SIMULATE_BUDGET_SPENT, SIMULATE_HEADER } from "../../../../../packages/contracts/src/llm";
import { budgetClient, type BudgetClient, type BudgetNamespace } from "./budget";
import { assistantReply, plainError, quotaOutReply } from "./replies";
import { scriptedMessage, type ChatBody } from "./script";

export type LlmEnv = Partial<Record<
  | "LLM_DEFAULT_BASE_URL" | "LLM_DEFAULT_KEY" | "LLM_DEFAULT_MODEL" | "LLM_MAX_TOKENS" | "LLM_CALL_RESERVE_MICROS"
  | "LLM_PRICE_INPUT_MICROS_PER_MTOK" | "LLM_PRICE_OUTPUT_MICROS_PER_MTOK" | "LLM_UPSTREAM_TIMEOUT_MS", string>> & { LLM_BUDGET?: BudgetNamespace };
export type LlmContext = { request: Request; env: LlmEnv; waitUntil?: (p: Promise<unknown>) => void };

/** Largest request body accepted (the network's prompts plus tool schemas fit well within it). */
export const MAX_BODY_BYTES = 256 * 1024;
/** Request fields passed upstream; everything else (model, provider routing, plugins, ...) is dropped. */
const PASSED = ["messages", "tools", "tool_choice", "temperature", "top_p", "parallel_tool_calls"] as const;

const DOWN = "The site's default model is not answering right now. Please try again in a moment, or add your own model key in Settings.";

type Config = { base: string; key: string; model: string; maxTokens: number; reserve: number; priceIn: number; priceOut: number; timeoutMs: number };

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** The upstream configuration, or null when any required value is missing (then: fail closed). */
export function configFrom(env: LlmEnv): Config | null {
  const base = (env.LLM_DEFAULT_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const key = (env.LLM_DEFAULT_KEY ?? "").trim();
  const model = (env.LLM_DEFAULT_MODEL ?? "").trim();
  let url: URL;
  try { url = new URL(base); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !key || !model) return null;
  return {
    base, key, model,
    maxTokens: Math.max(1, Math.floor(num(env.LLM_MAX_TOKENS, 1024))),
    reserve: Math.ceil(num(env.LLM_CALL_RESERVE_MICROS, 5_000)),
    priceIn: num(env.LLM_PRICE_INPUT_MICROS_PER_MTOK, NaN),
    priceOut: num(env.LLM_PRICE_OUTPUT_MICROS_PER_MTOK, NaN),
    timeoutMs: Math.max(1_000, num(env.LLM_UPSTREAM_TIMEOUT_MS, 60_000)),
  };
}

/** A visitor hash for the per-visitor limit: HMAC-SHA256(site key, address + UTC day). The address is never stored. */
export async function visitorHash(request: Request, secret: string, now = Date.now()): Promise<string> {
  const address = request.headers.get("cf-connecting-ip") ?? "unknown";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(`spendwrit-visitor:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${address}|${new Date(now).toISOString().slice(0, 10)}`)));
  return [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Usage = { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown };

/** Real cost of a call in micro-dollars: the router's reported cost, else token prices, else the reservation. */
export function costMicros(usage: Usage | null | undefined, config: Config): number {
  if (usage && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) return Math.ceil(usage.cost * 1_000_000);
  const pin = Number(usage?.prompt_tokens), pout = Number(usage?.completion_tokens);
  if (usage && Number.isFinite(pin) && Number.isFinite(pout) && Number.isFinite(config.priceIn) && Number.isFinite(config.priceOut)) {
    return Math.ceil((pin * config.priceIn + pout * config.priceOut) / 1_000_000);
  }
  return config.reserve;
}

/** The body sent upstream: the visitor's conversation, the site's model and a capped max_tokens. */
export function upstreamBody(body: Record<string, unknown>, config: Config, stream: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { model: config.model };
  for (const k of PASSED) if (body[k] !== undefined) out[k] = body[k];
  const asked = Number(body.max_tokens ?? body.max_completion_tokens);
  out.max_tokens = Number.isFinite(asked) && asked >= 1 ? Math.min(Math.floor(asked), config.maxTokens) : config.maxTokens;
  out.stream = stream;
  if (stream) out.stream_options = { include_usage: true };
  return out;
}

/** Pass an SSE body through unchanged while reading the last `usage` it carries. */
export function usageTap(onDone: (usage: Usage | null) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let usage: Usage | null = null;
  const scan = (line: string) => {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!data.includes("\"usage\"")) return;
    try {
      const u = (JSON.parse(data) as { usage?: Usage }).usage;
      if (u && typeof u === "object") usage = u;
    } catch { /* not JSON: ignore */ }
  };
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(scan);
    },
    flush() {
      scan(pending + decoder.decode());
      onDone(usage);
    },
  });
}

/** The no-cost answer for a request the site will not pay for: the scripted demo step, or the quota-out reply. */
export function noCostReply(body: ChatBody, stream: boolean): Response {
  const scripted = scriptedMessage(body);
  return scripted ? assistantReply(scripted, stream) : quotaOutReply(stream);
}

export async function handleDefault(context: LlmContext, deps: { fetch?: typeof fetch; budget?: BudgetClient | null } = {}): Promise<Response> {
  const { request, env } = context;
  const path = new URL(request.url).pathname.replace(/^\/llm\/default/, "").replace(/\/+$/, "");
  if (path !== "/chat/completions") return plainError(404, "Not found. The default model answers POST /llm/default/chat/completions.");
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });

  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return plainError(413, "This request is too large for the site's default model.");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  } catch {
    return plainError(400, "The request body is not valid JSON.");
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.messages) || body.messages.length === 0) {
    return plainError(400, "The request needs a non-empty messages list.");
  }
  const stream = body.stream === true;

  // Test hook (DECISIONS #12): only ever the no-cost reply; nothing is counted or forwarded.
  if (request.headers.get(SIMULATE_HEADER) === SIMULATE_BUDGET_SPENT) return noCostReply(body, stream);

  const config = configFrom(env);
  const budget = deps.budget !== undefined ? deps.budget : env.LLM_BUDGET ? budgetClient(env.LLM_BUDGET) : null;
  if (!config || !budget) return noCostReply(body, stream);

  const reserved = config.reserve;
  try {
    const decision = await budget.reserve(await visitorHash(request, config.key), reserved);
    if (!decision.ok) return noCostReply(body, stream);
  } catch {
    return noCostReply(body, stream); // the counter is unreachable: never spend without it
  }
  const settle = (actual: number) => {
    const p = budget.settle(reserved, actual).catch(() => undefined);
    if (context.waitUntil) context.waitUntil(p);
    return p;
  };

  let upstream: Response;
  try {
    upstream = await (deps.fetch ?? fetch)(`${config.base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.key}`, "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify(upstreamBody(body, config, stream)),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch {
    await settle(0);
    return plainError(502, DOWN);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    await settle(0);
    return plainError(502, DOWN);
  }
  const headers = { "content-type": upstream.headers.get("content-type") ?? (stream ? "text/event-stream" : "application/json"), "cache-control": "no-store" };
  if (stream) {
    const out = upstream.body.pipeThrough(usageTap((usage) => { void settle(costMicros(usage, config)); }));
    return new Response(out, { status: 200, headers });
  }
  const text = await upstream.text();
  let usage: Usage | null = null;
  try { usage = (JSON.parse(text) as { usage?: Usage }).usage ?? null; } catch { /* keep the reservation */ }
  await settle(costMicros(usage, config));
  return new Response(text, { status: 200, headers });
}
