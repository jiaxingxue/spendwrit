// Shared E2E helpers. No live model or third-party calls: every request that is not to a
// SpendWrit origin is aborted, and the model routers are answered by a scripted model.
import { expect, test, type Page, type Request } from "@playwright/test";

export const VISITOR_KEY = "sk-test-VISITOR-KEY-DO-NOT-SEND";
export const BYOK_ROUTER = "https://byok-router.test/v1";
export const BUYER = process.env.SPENDWRIT_BUYER_URL ?? "";
export const QUOTA_TEXT = "The site's free demo budget is used up. Add your own model key in Settings to keep going.";
export const gate = () => test.skip(!BUYER, "SPENDWRIT_BUYER_URL not set: E2E needs a running buyer origin (DECISIONS #5)");
export const tid = (page: Page, id: string) => page.getByTestId(id);

/** A SpendWrit origin: the buyer, any configured SPENDWRIT_*_URL, or a spendwrit-* host. */
export function isSpendWrit(url: string): boolean {
  const u = new URL(url);
  const configured = Object.entries(process.env).filter(([k, v]) => /^SPENDWRIT_.*_URL$/.test(k) && v).map(([, v]) => new URL(v as string).origin);
  return configured.includes(u.origin) || /(^|\.)spendwrit[-.]/.test(u.hostname);
}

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
  const finish = "tool_calls" in msg ? "tool_calls" : "stop";
  if (!body.stream) return { status: 200, contentType: "application/json", body: JSON.stringify({ id: "scripted", object: "chat.completion", choices: [{ index: 0, message: msg, finish_reason: finish }] }) };
  const delta = "tool_calls" in msg ? { role: "assistant", tool_calls: (msg.tool_calls as object[]).map((c, index) => ({ index, ...c })) } : msg;
  const chunk = (d: object, f: string | null) => `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  return { status: 200, contentType: "text/event-stream", body: chunk(delta, null) + chunk({}, finish) + "data: [DONE]\n\n" };
}

/** Block third parties, script both routers, and record every request the page makes. */
export async function isolate(page: Page, plan: Step[]): Promise<Request[]> {
  const seen: Request[] = [];
  page.on("request", (r) => seen.push(r));
  await page.route("**/*", (route) => (isSpendWrit(route.request().url()) ? route.fallback() : route.abort("blockedbyclient")));
  const model = (route: import("@playwright/test").Route) => route.fulfill(reply(route.request().postDataJSON() ?? {}, plan));
  await page.route((u) => u.href.startsWith(BYOK_ROUTER) || (isSpendWrit(u.href) && u.pathname.startsWith("/llm/default")), model);
  return seen;
}

export async function chat(page: Page, text: string) {
  await tid(page, "chat-input").fill(text);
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
