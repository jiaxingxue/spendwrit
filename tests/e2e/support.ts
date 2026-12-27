// Shared E2E helpers. No live model or third-party calls: every request that is not to a
// configured SpendWrit origin is aborted, and the model routers are answered by a scripted
// model. Traffic is captured at the BrowserContext level (pages, Web Workers, service
// workers) plus WebSocket frames, so the key-leak scan sees everything the browser sends.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { QUOTA_OUT_TEXT, SIMULATE_BUDGET_SPENT, SIMULATE_HEADER } from "../../packages/contracts/src/llm";

export const VISITOR_KEY = "sk-test-VISITOR-KEY-DO-NOT-SEND";
export const BYOK_ROUTER = "https://byok-router.test/v1";
export const BUYER = process.env.SPENDWRIT_BUYER_URL ?? "";
export const QUOTA_TEXT = QUOTA_OUT_TEXT;
export const SIMULATE = { [SIMULATE_HEADER.toLowerCase()]: SIMULATE_BUDGET_SPENT };
const BUYER_DIR = fileURLToPath(new URL("../../sites/buyer", import.meta.url));
/** DECISIONS #5: skip only while the buyer is not built; once sites/buyer exists a missing URL fails. */
export function gate() {
  const built = existsSync(BUYER_DIR);
  test.skip(!BUYER && !built, "origin not built yet (DECISIONS #5): no sites/buyer and SPENDWRIT_BUYER_URL unset");
  test.beforeEach(() => expect(BUYER, "sites/buyer exists, so SPENDWRIT_BUYER_URL must be set (DECISIONS #5)").not.toBe(""));
}
export const tid = (page: Page, id: string) => page.getByTestId(id);

const envOrigin = (k: string) => new URL(process.env[`SPENDWRIT_${k.toUpperCase().replace("-", "_")}_URL`] || `https://spendwrit-${k}.pages.dev`).origin;
/** Exact configured origins: SPENDWRIT_<ORIGIN>_URL, else the production pages.dev origin. */
export const SUPPLIER = { a: envOrigin("supplier-a"), b: envOrigin("supplier-b"), c: envOrigin("supplier-c") };
export const buyerOrigin = () => new URL(BUYER).origin;
const OURS = () => [buyerOrigin(), ...Object.values(SUPPLIER), envOrigin("verifier")];
const originOf = (url: string) => new URL(url.replace(/^ws(s?):/, "http$1:")).origin;
export const isOurs = (url: string) => OURS().includes(originOf(url));
export const isByok = (url: string) => url.startsWith(BYOK_ROUTER);
export const isModel = (url: string) => isByok(url) || (originOf(url) === buyerOrigin() && new URL(url).pathname.startsWith("/llm/default"));

export type Step = { tool: RegExp; args: object } | { text: string };
type Msg = { role: string };
type Body = { stream?: boolean; messages?: Msg[]; tools?: { name?: string; function?: { name?: string } }[] };

/** Answer an OpenAI-compatible chat request: call the first offered tool the plan names, else reply with text. */
export function reply(body: Body, plan: Step[]): { status: number; contentType: string; body: string } {
  const offered = (body.tools ?? []).map((t) => t.function?.name ?? t.name ?? "");
  const afterTool = body.messages?.at(-1)?.role === "tool";
  let msg: object = { role: "assistant", content: (plan.find((s) => "text" in s) as { text: string } | undefined)?.text ?? "Done." };
  for (const s of plan) {
    const name = "tool" in s && !afterTool ? offered.find((n) => s.tool.test(n)) : undefined;
    if (name && "args" in s) { msg = { role: "assistant", content: null, tool_calls: [{ id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(s.args) } }] }; break; }
  }
  return completion(body, msg);
}

/** One assistant message as an OpenAI-compatible answer, streamed when the request asks for that. */
export function completion(body: { stream?: boolean }, msg: object): { status: number; contentType: string; body: string } {
  const finish = "tool_calls" in msg ? "tool_calls" : "stop";
  if (!body.stream) return { status: 200, contentType: "application/json", body: JSON.stringify({ id: "scripted", object: "chat.completion", choices: [{ index: 0, message: msg, finish_reason: finish }] }) };
  const delta = "tool_calls" in msg ? { role: "assistant", tool_calls: (msg.tool_calls as object[]).map((c, index) => ({ index, ...c })) } : msg;
  const chunk = (d: object, f: string | null) => `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  return { status: 200, contentType: "text/event-stream", body: chunk(delta, null) + chunk({}, finish) + "data: [DONE]\n\n" };
}

/** One thing the browser sent: an HTTP request (aborted ones included) or a WebSocket frame. */
export type Sent = { url: string; method: string; body: Buffer; req?: Request };
export const text = (s: Sent) => s.body.toString("utf8");

/** Block third parties, script both routers, and record everything the context sends. */
export async function isolate(page: Page, plan: Step[]): Promise<Sent[]> {
  const context = page.context();
  const seen: Sent[] = [];
  context.on("request", (r) => seen.push({ url: r.url(), method: r.method(), body: r.postDataBuffer() ?? Buffer.alloc(0), req: r }));
  const frames = (url: string) => (p: string | Buffer) => seen.push({ url, method: "WS", body: Buffer.from(p) });
  const watch = (p: Page) => p.on("websocket", (ws) => ws.on("framesent", (f) => frames(ws.url())(f.payload)));
  context.pages().forEach(watch);
  context.on("page", watch);
  // Third-party sockets never connect; what the page tries to send on them is still recorded.
  await context.routeWebSocket((u) => !isOurs(u.href), (ws) => { ws.onMessage(frames(ws.url())); });
  await context.route("**/*", (route) => (isOurs(route.request().url()) ? route.fallback() : route.abort("blockedbyclient")));
  const model = (route: Route) => route.fulfill(reply(route.request().postDataJSON() ?? {}, plan));
  await context.route((u) => isModel(u.href), model);
  return seen;
}

/** Every form of the key a careless client could send: plain, URL-encoded, JSON-escaped, base64/base64url at any alignment. */
export function keyForms(key = VISITOR_KEY): string[] {
  const forms = [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)];
  for (const pad of [0, 1, 2]) {
    const b64 = Buffer.from("\0".repeat(pad) + key).toString("base64").slice(4, -4);
    forms.push(b64, b64.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return forms;
}
const tryDecode = (s: string) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return ""; } };
/** True when the bytes or text carry the key, decoding UTF-8, latin1, percent-encoding and JSON escapes. */
export function carriesKey(data: string | Buffer, key = VISITOR_KEY): boolean {
  const raw = typeof data === "string" ? [data] : [data.toString("utf8"), data.toString("latin1")];
  const hay = raw.flatMap((s) => [s, tryDecode(s), s.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, "/")]);
  return keyForms(key).some((f) => hay.some((h) => h.includes(f)));
}
const headersOf = (r: Request) => Promise.race([r.allHeaders(), new Promise<Record<string, string>>((ok) => setTimeout(() => ok(r.headers()), 2_000))]);
/** URLs of everything sent anywhere but the configured BYOK router that carries the key (URL, all headers, body, frames). */
export async function leaks(seen: Sent[]): Promise<string[]> {
  const out: string[] = [];
  for (const s of seen.filter((x) => !isByok(x.url))) {
    const headers = s.req ? JSON.stringify(await headersOf(s.req)) : "";
    if (carriesKey(s.url) || carriesKey(headers) || carriesKey(s.body)) out.push(`${s.method} ${s.url}`);
  }
  return out;
}

/** Everything the buyer origin stores: localStorage, sessionStorage, IndexedDB, Cache Storage and all cookies. */
export async function storedState(page: Page): Promise<string> {
  const inPage = await page.evaluate(async () => {
    const out: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.cookie];
    const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, ko) => { r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
    const bin = (v: unknown) => (v instanceof ArrayBuffer || ArrayBuffer.isView(v)
      ? String.fromCharCode(...new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer)) : v);
    for (const d of await indexedDB.databases()) {
      const db = await req(indexedDB.open(d.name!));
      for (const s of Array.from(db.objectStoreNames)) {
        const store = db.transaction(s).objectStore(s);
        out.push(JSON.stringify([await req(store.getAllKeys()), await req(store.getAll())], (_k, v) => bin(v)));
      }
      db.close();
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const r of await cache.keys()) out.push(r.url, await (await cache.match(r))!.text());
    }
    return out.join("\n");
  });
  return `${inPage}\n${JSON.stringify(await page.context().cookies())}`;
}

export async function chat(page: Page, msg: string) {
  await tid(page, "chat-input").fill(msg);
  await tid(page, "chat-send").click();
}

export async function saveByok(page: Page) {
  await tid(page, "settings-open").click();
  await tid(page, "byok-router-url").fill(BYOK_ROUTER);
  await tid(page, "byok-model").fill("scripted-model");
  await tid(page, "byok-key").fill(VISITOR_KEY);
  await tid(page, "byok-save").click();
}

/** Click a Conformance-lab check, approving consent cards as they come, until it settles. */
export async function runLabCheck(page: Page, n: number): Promise<string> {
  await tid(page, `lab-check-${n}`).click();
  const result = tid(page, `lab-result-${n}`);
  await expect(async () => {
    if (await tid(page, "consent-approve").first().isVisible()) await tid(page, "consent-approve").first().click();
    expect(["pass", "fail"]).toContain(await result.getAttribute("data-status"));
  }).toPass({ timeout: 45_000 });
  return (await result.getAttribute("data-status")) ?? "";
}
