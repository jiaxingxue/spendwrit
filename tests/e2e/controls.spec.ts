// BYOK key leak (§4 credential handling, design §3 BYOK row), quota-out reply (design §4
// LLM spend) and write confirmation (§3.1 site actions, §5 user-owned writes, design §2.3).
import { expect, test, type Page } from "@playwright/test";
import { QUOTA_TEXT, VISITOR_KEY, BYOK_ROUTER, chat, gate, isSpendWrit, isolate, runLabCheck, saveByok, tid, type Step } from "./support";

test.describe("controls", () => {
  gate();

  test("§4 credential handling, design §3 BYOK row: no request to a SpendWrit origin carries the visitor key; Delete saved settings removes it", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Scripted answer." }]);
    await page.goto("/");
    await saveByok(page);
    await page.reload();
    await chat(page, "20 ergonomic chairs under $6,000 by 30 January");
    await expect(tid(page, "chat-message-assistant").last()).toContainText("Scripted answer.");
    await page.goto("/lab");
    for (const n of [4, 5, 6]) await runLabCheck(page, n);
    const ours = seen.filter((r) => isSpendWrit(r.url()) && !r.url().startsWith(BYOK_ROUTER));
    expect(ours.length).toBeGreaterThan(0);
    for (const r of ours) {
      const headers = await r.allHeaders();
      expect(r.url(), r.url()).not.toContain(VISITOR_KEY);
      expect(JSON.stringify(headers), r.url()).not.toContain(VISITOR_KEY);
      expect(r.postData() ?? "", r.url()).not.toContain(VISITOR_KEY);
      expect(headers["authorization"] ?? "", r.url()).not.toContain(VISITOR_KEY);
    }
    // Positive control: the key does reach the visitor's own router, so the scan is not vacuous.
    expect(seen.some((r) => r.url().startsWith(BYOK_ROUTER) && r.headers()["authorization"] === `Bearer ${VISITOR_KEY}`)).toBe(true);
    await expect(tid(page, "activity-panel")).not.toContainText(VISITOR_KEY);
    await tid(page, "settings-open").click();
    await tid(page, "byok-delete").click();
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.cookie);
    expect(stored).not.toContain(VISITOR_KEY);
  });

  test("design §4 LLM spend: spent default budget answers 200 with the add-your-key assistant message and no error member", async ({ page }) => {
    const res = await page.request.post("/llm/default/chat/completions", {
      headers: { "content-type": "application/json", "x-spendwrit-simulate": "budget-spent" },
      data: { model: "default", messages: [{ role: "user", content: "Hello" }] },
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("error");
    expect(body.choices[0].message).toMatchObject({ role: "assistant", content: QUOTA_TEXT });
    await isolate(page, [{ text: QUOTA_TEXT }]);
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
    const writes = () => seen.filter((r) => r.method() === "POST" && path.test(new URL(r.url()).pathname));
    await page.route((u) => path.test(u.pathname), (route) => {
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
      expect(writes()[0]!.headers()["idempotency-key"]).toBe(shown);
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
