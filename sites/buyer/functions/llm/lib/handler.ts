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
//   scripted answer), never an `error` member. Only our own budget counter decides that.
// - A real upstream failure (no answer, a timeout, any non-2xx status including 402 and 429,
//   a body that breaks while read) is HTTP 502 with UPSTREAM_DOWN as plain text (Chris, 25 Dec:
//   "keep 502 with a plain, visible message for a real upstream failure, and 200 only for the
//   quota-out reply"). The vendored runtime shows a publisher-funded router's text/plain
//   refusal as it is, as a visible error bubble in the chat (runtime llm.js, ui.js).
// - It logs nothing: no headers, bodies, keys or visitor addresses.
// - Each call reserves the worst case of the exact body sent upstream (never less than
//   LLM_CALL_RESERVE_MICROS); a sent body over MAX_BODY_BYTES is a 413 before anything is reserved.
// - It never refunds a call the upstream may have billed. The reservation is refunded only when
//   the upstream answered a non-timeout refusal (a body that cannot be built is refused before
//   anything is reserved). A fetch that throws (a timeout, an abort or a connection lost after the
//   request may have been sent) or an upstream timeout status is charged the worst case for the
//   request; an answer is settled at the usage it reports.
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
/** Most tool definitions one request may carry (the network's site actions fit well within it). */
export const MAX_TOOLS = 128;

/**
 * Upstream statuses that mean the request timed out while it may have been running (408, a
 * gateway timeout 504, Cloudflare's 524): charged the worst case, like a fetch that times out.
 */
export const UPSTREAM_TIMEOUT_STATUSES: ReadonlySet<number> = new Set([408, 504, 524]);

/** A request /llm/default will not pay for as sent; the reason goes back as a 400 plain-text message. */
export class RefusedShape extends Error {}

/** The visible message of a 502: the upstream model failed, so the visitor can retry or bring a key. */
export const UPSTREAM_DOWN = "The site's default model is unavailable right now. Try again, or add your own model key in Settings.";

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

/** Real cost of a call in micro-dollars: the router's reported cost, else token prices, else the reservation (`fallback`). */
export function costMicros(usage: Usage | null | undefined, config: Config, fallback = config.reserve): number {
  if (usage && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) return Math.ceil(usage.cost * 1_000_000);
  const pin = Number(usage?.prompt_tokens), pout = Number(usage?.completion_tokens);
  if (usage && Number.isFinite(pin) && Number.isFinite(pout) && Number.isFinite(config.priceIn) && Number.isFinite(config.priceOut)) {
    return Math.ceil((pin * config.priceIn + pout * config.priceOut) / 1_000_000);
  }
  return fallback;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (why: string): never => { throw new RefusedShape(why); };

/**
 * Message content as text only: a string, or an array of `text` parts rebuilt as
 * `{type:"text", text}` (dropping cache_control and any other part option). Image, audio,
 * file and every other part type is refused: on the site's key they could start paid
 * parsing or vision calls the design does not fund.
 */
function textContent(content: unknown, nullable: boolean): string | null | { type: "text"; text: string }[] {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return nullable ? null : refuse("A message has no content.");
  if (!Array.isArray(content)) return refuse("Message content must be text.");
  return content.map((part) => {
    if (!isObj(part) || part.type !== "text" || typeof part.text !== "string") {
      return refuse("The site's default model takes text only: image, audio and file parts are not accepted. Add your own model key in Settings to send them.");
    }
    return { type: "text" as const, text: part.text };
  });
}

/** One message of the conversation, rebuilt from the fields chat completions defines for its role. */
function message(m: unknown): Obj {
  if (!isObj(m)) return refuse("Each message must be an object.");
  const role = m.role;
  if (role === "system" || role === "developer" || role === "user") return { role, content: textContent(m.content, false) };
  if (role === "assistant") {
    const out: Obj = { role, content: textContent(m.content, true) };
    if (m.tool_calls !== undefined) {
      if (!Array.isArray(m.tool_calls)) refuse("tool_calls must be a list.");
      out.tool_calls = (m.tool_calls as unknown[]).map((c) => {
        const fn = isObj(c) ? c.function : undefined;
        if (!isObj(c) || c.type !== "function" || typeof c.id !== "string" || !isObj(fn) || typeof fn.name !== "string" || typeof fn.arguments !== "string") {
          return refuse("Only function tool calls are accepted.");
        }
        return { id: c.id, type: "function", function: { name: fn.name, arguments: fn.arguments } };
      });
    }
    return out;
  }
  if (role === "tool") {
    if (typeof m.tool_call_id !== "string") refuse("A tool message needs its tool_call_id.");
    const out: Obj = { role, tool_call_id: m.tool_call_id, content: textContent(m.content, false) };
    if (typeof m.name === "string") out.name = m.name;
    return out;
  }
  return refuse("A message has an unknown role.");
}

/**
 * One tool definition: only `type: "function"` (the site actions the runtime offers the
 * model), rebuilt as {name, description, parameters, strict}. Provider server tools (web
 * search, code execution, file search, ...) and every other type are refused, since the
 * provider would bill them to the site key.
 */
function tool(t: unknown): Obj {
  const fn = isObj(t) ? t.function : undefined;
  if (!isObj(t) || t.type !== "function" || !isObj(fn) || typeof fn.name !== "string" || !fn.name) {
    return refuse("The site's default model takes only function tools (the site's own actions); provider tools such as web search are not accepted.");
  }
  const out: Obj = { name: fn.name };
  if (typeof fn.description === "string") out.description = fn.description;
  if (fn.parameters !== undefined) out.parameters = isObj(fn.parameters) ? fn.parameters : refuse("Tool parameters must be a JSON Schema object.");
  if (typeof fn.strict === "boolean") out.strict = fn.strict;
  return { type: "function", function: out };
}

/** tool_choice: "auto", "none", "required" or one named function; anything else is dropped. */
function toolChoice(c: unknown): unknown {
  if (c === "auto" || c === "none" || c === "required") return c;
  if (isObj(c) && c.type === "function" && isObj(c.function) && typeof c.function.name === "string") return { type: "function", function: { name: c.function.name } };
  return undefined;
}

const finite = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

/**
 * The visitor's part of the upstream body, built field by field from an allowlist: the text
 * conversation, function tools, tool_choice, temperature, top_p and parallel_tool_calls.
 * Every other field (model, provider routing, plugins, web search options, modalities, ...)
 * is dropped; a content part or tool the site will not pay for throws RefusedShape.
 */
export function allowedFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  out.messages = Array.isArray(body.messages) ? body.messages.map(message) : refuse("The request needs a non-empty messages list.");
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) refuse("tools must be a list.");
    const tools = body.tools as unknown[];
    if (tools.length > MAX_TOOLS) refuse(`At most ${MAX_TOOLS} tools are accepted.`);
    if (tools.length) out.tools = tools.map(tool);
  }
  const choice = out.tools ? toolChoice(body.tool_choice) : undefined;
  if (choice !== undefined) out.tool_choice = choice;
  const temperature = finite(body.temperature, 0, 2), topP = finite(body.top_p, 0, 1);
  if (temperature !== undefined) out.temperature = temperature;
  if (topP !== undefined) out.top_p = topP;
  if (out.tools && typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;
  return out;
}

/** The body sent upstream: the allowed visitor fields, the site's model and a capped max_tokens. */
export function upstreamBody(body: Record<string, unknown>, config: Config, stream: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { model: config.model, ...allowedFields(body) };
  const asked = Number(body.max_tokens ?? body.max_completion_tokens);
  out.max_tokens = Number.isFinite(asked) && asked >= 1 ? Math.min(Math.floor(asked), config.maxTokens) : config.maxTokens;
  out.stream = stream;
  if (stream) out.stream_options = { include_usage: true };
  return out;
}

/**
 * The most a call can cost when its usage is unknown: every byte of the body sent upstream as one input token,
 * plus max_tokens of output, at the configured prices; never less than the reservation.
 */
export function worstCaseMicros(requestBytes: number, config: Config): number {
  if (!Number.isFinite(config.priceIn) || !Number.isFinite(config.priceOut)) return config.reserve;
  return Math.max(config.reserve, Math.ceil((requestBytes * config.priceIn + config.maxTokens * config.priceOut) / 1_000_000));
}

/**
 * Pass an SSE body through unchanged while reading the last `usage` it carries. `onDone`
 * runs once when the stream ends (or fails); `onCancel` runs instead when the reader cancels
 * it, as when the visitor aborts, so an aborted call is still settled.
 */
export function usageTap(source: ReadableStream<Uint8Array>, onDone: (usage: Usage | null) => void, onCancel: () => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const reader = source.getReader();
  let pending = "";
  let usage: Usage | null = null;
  let settled = false;
  const once = (f: () => void) => { if (!settled) { settled = true; f(); } };
  const scan = (line: string) => {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!data.includes("\"usage\"")) return;
    try {
      const u = (JSON.parse(data) as { usage?: Usage }).usage;
      if (u && typeof u === "object") usage = u;
    } catch { /* not JSON: ignore */ }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (e) {
        once(onCancel); // the upstream broke mid-call: charge the worst case
        controller.error(e);
        return;
      }
      if (next.done) {
        scan(pending + decoder.decode());
        once(() => onDone(usage));
        controller.close();
        return;
      }
      controller.enqueue(next.value);
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(scan);
    },
    async cancel(reason) {
      once(onCancel);
      await reader.cancel(reason).catch(() => undefined);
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
  // application/json only: a cross-site page then needs a CORS preflight (which this route
  // never grants), so it cannot spend the budget from a visitor's browser with a simple
  // text/plain POST. A browser Origin other than this site's is refused for the same reason.
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return plainError(415, "The default model accepts only Content-Type: application/json.");
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(request.url).origin) return plainError(403, "The site's default model answers only this site's own pages.");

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
  // The request shape is checked before anything else, so a refused part or tool is refused
  // the same way whether or not the budget is spent.
  try {
    allowedFields(body);
  } catch (e) {
    if (e instanceof RefusedShape) return plainError(400, e.message);
    throw e;
  }

  // Test hook (DECISIONS #12): only ever the no-cost reply; nothing is counted or forwarded.
  if (request.headers.get(SIMULATE_HEADER) === SIMULATE_BUDGET_SPENT) return noCostReply(body, stream);

  const config = configFrom(env);
  const budget = deps.budget !== undefined ? deps.budget : env.LLM_BUDGET ? budgetClient(env.LLM_BUDGET) : null;
  if (!config || !budget) return noCostReply(body, stream);

  // The exact body sent upstream is built, and its size checked, before anything is reserved:
  // re-serialisation can make it larger than the bytes received (a number literal such as 1e20
  // is sent as 100000000000000000000, invalid UTF-8 as U+FFFD), so both the size limit and the
  // worst case are taken from the bytes actually sent.
  let sent: string;
  try {
    sent = JSON.stringify(upstreamBody(body, config, stream));
  } catch {
    return plainError(502, UPSTREAM_DOWN); // provably never sent, and nothing reserved
  }
  const sentBytes = new TextEncoder().encode(sent).byteLength;
  if (sentBytes > MAX_BODY_BYTES) return plainError(413, "This request is too large for the site's default model.");
  // The most this request can cost: its whole sent body as input and max_tokens as output. The
  // reservation is that worst case (never less than LLM_CALL_RESERVE_MICROS), so a call settled
  // at its worst case never moves the counters past what was reserved for it.
  const worst = worstCaseMicros(sentBytes, config);
  const reserved = worst;
  let visitor: string;
  try {
    visitor = await visitorHash(request, config.key);
    const decision = await budget.reserve(visitor, reserved);
    if (!decision.ok) return noCostReply(body, stream);
  } catch {
    return noCostReply(body, stream); // the counter is unreachable: never spend without it
  }
  const settle = (actual: number) => {
    const p = budget.settle(visitor, reserved, actual).catch(() => undefined);
    if (context.waitUntil) context.waitUntil(p);
    return p;
  };

  let upstream: Response;
  try {
    upstream = await (deps.fetch ?? fetch)(`${config.base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.key}`, "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" },
      body: sent,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch {
    // A timeout, an abort or a lost connection: the request may have reached the upstream and run
    // (a timed-out call can still be billed), so it is charged the worst case, never refunded.
    await settle(worst);
    return plainError(502, UPSTREAM_DOWN);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    // An upstream timeout status may follow a call that ran: worst case. Any other refusal is the
    // upstream saying it did not serve the call: refunded. Every one is a real upstream failure,
    // 402 (the site key is out of credit) and 429 (rate limited) included: quota-out is only our
    // own budget counter (Chris, 25 Dec).
    await settle(upstream.ok || UPSTREAM_TIMEOUT_STATUSES.has(upstream.status) ? worst : 0);
    return plainError(502, UPSTREAM_DOWN);
  }
  const headers = { "content-type": upstream.headers.get("content-type") ?? (stream ? "text/event-stream" : "application/json"), "cache-control": "no-store" };
  if (stream) {
    // A stream the visitor aborts never reaches flush, so it is charged the worst case for this
    // request rather than only the reservation.
    const out = usageTap(upstream.body, (usage) => { void settle(costMicros(usage, config, reserved)); }, () => { void settle(worst); });
    return new Response(out, { status: 200, headers });
  }
  let text: string;
  try {
    text = await upstream.text();
  } catch {
    await settle(worst); // the call may have run: charge the worst case
    return plainError(502, UPSTREAM_DOWN);
  }
  let usage: Usage | null = null;
  try { usage = (JSON.parse(text) as { usage?: Usage }).usage ?? null; } catch { /* keep the reservation */ }
  await settle(costMicros(usage, config, reserved));
  return new Response(text, { status: 200, headers });
}
