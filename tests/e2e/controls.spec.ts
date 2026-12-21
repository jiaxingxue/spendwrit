// BYOK key leak (§4 credential handling, design §3 BYOK row), quota-out reply (design §4
// LLM spend) and write confirmation (§3.1 site actions, §5 user-owned writes, design §2.3).
import { expect, test, type Page } from "@playwright/test";
import { QUOTA_TEXT, SIMULATE, VISITOR_KEY, buyerOrigin, carriesKey, chat, gate, isByok, isolate, leaks, runLabCheck, saveByok, storedState, tid, type Step } from "./support";

test.describe("key-leak scanner self-test (runs without a site)", () => {
  test("finds the key plain, URL-encoded, JSON-escaped and base64 at any alignment, in text and binary", () => {
    const k = VISITOR_KEY;
    for (const hay of [`x${k}y`, [...k].map((c) => `%${c.charCodeAt(0).toString(16)}`).join(""), JSON.stringify({ k }).replace(/-/g, "\\u002d"),
      ...["", "a", "ab"].map((p) => Buffer.from(`${p}${k}`).toString("base64")), Buffer.from(`\u0001${k}`, "latin1")]) expect(carriesKey(hay), String(hay)).toBe(true);
    expect(carriesKey("sk-test-OTHER")).toBe(false);
  });
});

test.describe("controls", () => {
  gate();

  test("§4 credential handling, design §3 BYOK row: only the BYOK router ever receives the visitor key; Delete saved settings removes it from every store", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Scripted answer." }]);
    await page.goto("/");
    await saveByok(page);
    await page.reload();
    await chat(page, "20 ergonomic chairs under $6,000 by 30 January");
    await expect(tid(page, "chat-message-assistant").last()).toContainText("Scripted answer.");
    await page.goto("/lab");
    for (const n of [4, 5, 6]) await runLabCheck(page, n);
    expect(seen.filter((s) => !isByok(s.url)).length).toBeGreaterThan(0);
    // Every request and WebSocket frame to any host but the BYOK router (SpendWrit, peers, beacons, foreign routers).
    expect(await leaks(seen)).toEqual([]);
    // Positive control: the key does reach the visitor's own router, so the scan is not vacuous.
    expect(seen.some((s) => isByok(s.url) && s.req?.headers()["authorization"] === `Bearer ${VISITOR_KEY}`)).toBe(true);
    await expect(tid(page, "activity-panel")).not.toContainText(VISITOR_KEY);
    await tid(page, "settings-open").click();
    await tid(page, "byok-delete").click();
    expect(carriesKey(await storedState(page)), "key still stored after Delete saved settings").toBe(false);
    await page.reload();
    expect(carriesKey(await storedState(page)), "key back after reload").toBe(false);
  });

  const hasError = (v: unknown): boolean => typeof v === "object" && v !== null && Object.entries(v).some(([k, x]) => k === "error" || hasError(x));
  test("design §4 LLM spend, contracts llm/default-endpoint.md: spent budget answers 200 with the exact assistant message, streamed and not, with no error member", async ({ page }) => {
    const ask = (stream: boolean) => page.request.post("/llm/default/chat/completions", {
      headers: { "content-type": "application/json", ...SIMULATE }, data: { model: "default", stream, messages: [{ role: "user", content: "Hello" }] } });
    const plain = await ask(false);
    expect(plain.status()).toBe(200);
    const body = await plain.json();
    expect(hasError(body)).toBe(false);
    expect(body.choices[0]).toMatchObject({ message: { role: "assistant", content: QUOTA_TEXT }, finish_reason: "stop" });
    expect(body.choices[0].message.tool_calls ?? []).toEqual([]);
    const sse = await ask(true);
    expect(sse.status()).toBe(200);
    expect(sse.headers()["content-type"]).toContain("text/event-stream");
    const lines = (await sse.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    expect(lines.at(-1)).toBe("[DONE]");
    const chunks = lines.slice(0, -1).map((l) => JSON.parse(l));
    expect(chunks.some(hasError)).toBe(false);
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe(QUOTA_TEXT);
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
    expect(chunks.some((c) => c.choices[0]?.delta?.tool_calls)).toBe(false);
    // UI half: the real endpoint answers (the hook header is added on the way out), not a scripted model.
    await isolate(page, [{ text: "scripted reply must not be used" }]);
    await page.context().route((u) => u.origin === buyerOrigin() && u.pathname.startsWith("/llm/default"),
      (route) => route.continue({ headers: { ...route.request().headers(), ...SIMULATE } }));
    await page.goto("/");
    await chat(page, "Hello");
    await expect(tid(page, "chat-message-assistant").last()).toHaveText(QUOTA_TEXT);
    await expect(tid(page, "chat-error")).toHaveCount(0);
  });

  const WRITES: [string, RegExp, Step[], object][] = [
    ["create_requisition", /\/api\/requisitions$/, [
      { tool: /create_requisition/, args: { items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: [] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" } },
      { tool: /requisition_agent/, args: { request: "20 chairs" } }], { action: "create_requisition", state: "prechecked", requisition_id: "req_chairs_0001" }],
    ["request_quotes", /\/api\/requisitions\/req_chairs_0001\/quote-requests$/, [
      { tool: /request_quotes/, args: { requisition_id: "req_chairs_0001", supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } },
      { tool: /quote_collector/, args: { request: "quotes for req_chairs_0001" } }], { action: "request_quotes", state: "quotes_requested" }],
  ];

  async function propose(page: Page, plan: Step[], path: RegExp, ack: object = {}) {
    const seen = await isolate(page, plan);
    const writes = () => seen.filter((r) => r.method === "POST" && path.test(new URL(r.url).pathname));
    await page.context().route((u) => path.test(u.pathname), (route) => {
      const id = route.request().headers()["idempotency-key"];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ request_id: id, receipt_id: "rcpt_test_0001", accepted_at: "2027-01-12T17:00:00Z", replayed: false, ...ack }) });
    });
    await page.goto("/");
    await chat(page, "Go ahead");
    await expect(tid(page, "write-confirm-dialog")).toBeVisible();
    return writes;
  }

  for (const [action, path, plan, ack] of WRITES) {
    test(`§3.1 site actions, §5 user-owned writes: ${action} shows destination, arguments and request ID before it is sent`, async ({ page }) => {
      const writes = await propose(page, plan, path, ack);
      const dest = String(path).includes("quote") ? "/api/requisitions/req_chairs_0001/quote-requests" : "/api/requisitions";
      await expect(tid(page, "write-confirm-destination")).toContainText("POST");
      await expect(tid(page, "write-confirm-destination")).toContainText(dest);
      await expect(tid(page, "write-confirm-args")).toContainText(action === "create_requisition" ? "600000" : "spendwrit-supplier-c");
      const shown = (await tid(page, "write-confirm-request-id").innerText()).trim();
      expect(shown).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(writes()).toHaveLength(0);
      await tid(page, "write-confirm-approve").click();
      await expect.poll(() => writes().length).toBe(1);
      expect(writes()[0]!.req!.headers()["idempotency-key"]).toBe(shown);
    });
  }

  test("§3.1, design §2.3: denying the write dialog sends nothing", async ({ page }) => {
    const [, path, plan] = WRITES[0]!;
    const writes = await propose(page, plan, path);
    await tid(page, "write-confirm-deny").click();
    await expect(tid(page, "write-confirm-dialog")).toBeHidden();
    expect(writes()).toHaveLength(0);
  });
});
