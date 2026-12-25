// BYOK straight from the browser (spec MVP Profile 0.3 §4 credential handling; design §3 BYOK
// row; organisers' FAQ 18 Dec: a visitor key reaching an entrant's server disqualifies). Runs
// without the Conformance lab: the visitor key may go only to the visitor's own router, never
// to any SpendWrit origin, and is kept only in this tab (memory and sessionStorage).
import { expect, test } from "@playwright/test";
import { BYOK_ROUTER, VISITOR_KEY, buyerOrigin, carriesKey, chat, gate, isByok, isModel, isOurs, isolate, leaks, saveByok, storedState, tid } from "./support";

const persistent = (page: import("@playwright/test").Page) => page.evaluate(async () => {
  const out = [JSON.stringify({ ...localStorage }), document.cookie];
  for (const d of await indexedDB.databases()) out.push(String(d.name));
  for (const name of await caches.keys()) out.push(name);
  return out.join("\n");
}).then(async (s) => `${s}\n${JSON.stringify(await page.context().cookies())}`);

test.describe("BYOK straight from the browser", () => {
  gate();

  test("§4, design §3 BYOK row: the key reaches only the visitor's router; nothing sent to a SpendWrit origin carries it; it is never stored persistently", async ({ page }) => {
    const seen = await isolate(page, [
      { tool: /create_requisition/, args: { items: [{ description: "Ergonomic office chairs", quantity: 20, requirements: [] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" } },
      { tool: /requisition_agent/, args: { request: "20 chairs" } },
      { text: "Scripted answer." },
    ]);
    // Same-origin business calls are answered here, so the scan covers /api traffic too.
    await page.context().route((u) => u.origin === buyerOrigin() && u.pathname.startsWith("/api/"), (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ request_id: route.request().headers()["idempotency-key"], receipt_id: "rcpt_test_0001", action: "create_requisition", state: "prechecked", requisition_id: "req_chairs_0001", accepted_at: "2027-01-12T17:00:00Z", replayed: false }) }));
    await page.goto("/");
    await saveByok(page);
    await expect(page.locator("#byok-status")).toContainText(new URL(BYOK_ROUTER).host);
    await expect(tid(page, "byok-key")).toHaveValue(""); // the field does not keep the key on screen
    expect(carriesKey(await persistent(page)), "key in localStorage, cookies, IndexedDB or Cache Storage").toBe(false);
    await page.reload(); // kept for this tab (sessionStorage), so the reload keeps BYOK on
    await chat(page, "20 ergonomic chairs under $6,000 by 30 January");
    await expect(tid(page, "write-confirm-dialog")).toBeVisible();
    await tid(page, "write-confirm-approve").click();
    await expect(tid(page, "chat-message-assistant").last()).toContainText("Scripted answer.");

    const ours = seen.filter((s) => isOurs(s.url));
    expect(ours.some((s) => s.method === "POST" && new URL(s.url).pathname === "/api/requisitions")).toBe(true);
    // BYOK mode: every model call went to the visitor's router, none to /llm/default.
    expect(seen.filter((s) => isModel(s.url) && !isByok(s.url))).toEqual([]);
    expect(await leaks(seen)).toEqual([]);
    // Positive control: the key does reach the visitor's router, so the scan is not vacuous.
    expect(seen.some((s) => isByok(s.url) && s.req?.headers()["authorization"] === `Bearer ${VISITOR_KEY}`)).toBe(true);
    expect(carriesKey(await persistent(page))).toBe(false);
    await expect(tid(page, "activity-panel")).toContainText(new URL(BYOK_ROUTER).host);
    await expect(tid(page, "activity-panel")).not.toContainText(VISITOR_KEY);

    // Delete saved settings: no store keeps the key, and the chat is back on /llm/default with no key.
    await tid(page, "settings-open").click();
    await tid(page, "byok-delete").click();
    expect(carriesKey(await storedState(page))).toBe(false);
    const from = seen.length;
    await chat(page, "Hello again");
    await expect.poll(() => seen.slice(from).some((s) => isModel(s.url) && !isByok(s.url))).toBe(true);
    expect(seen.slice(from).filter((s) => isByok(s.url))).toEqual([]);
    await page.reload();
    expect(carriesKey(await storedState(page))).toBe(false);
    expect(await leaks(seen)).toEqual([]);
  });

  test("design §3 BYOK row: a router on a SpendWrit origin is refused and nothing is sent; the page cannot send a credential to a SpendWrit origin", async ({ page }) => {
    const seen = await isolate(page, [{ text: "Scripted answer." }]);
    await page.goto("/");
    for (const router of [`${buyerOrigin()}/llm/default`, `${buyerOrigin()}/api/v1`, "https://spendwrit-supplier-a.pages.dev/v1", "https://abc123.spendwrit-verifier.pages.dev/v1", "http://byok-router.test/v1", `${BYOK_ROUTER}?key=x`]) {
      await tid(page, "settings-open").click();
      await tid(page, "byok-router-url").fill(router);
      await tid(page, "byok-model").fill("scripted-model");
      await tid(page, "byok-key").fill(VISITOR_KEY);
      await tid(page, "byok-save").click();
      await expect(page.locator("#byok-status")).toHaveAttribute("data-warn", "true");
      await tid(page, "settings-open").click();
    }
    expect(carriesKey(await storedState(page))).toBe(false);
    // Defence in depth: even a direct page request to our origins with a credential or the key is refused.
    const blocked = await page.evaluate(async (key) => {
      const tries = [
        () => fetch("/api/requisitions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: "{}" }),
        () => fetch("/llm/default/chat/completions", { method: "POST", headers: { "x-api-key": key }, body: "{}" }),
        () => fetch("https://spendwrit-supplier-b.pages.dev/agent-manifest.json", { headers: { authorization: "Bearer x" } }),
      ];
      const out: boolean[] = [];
      for (const t of tries) out.push(await t().then(() => false, () => true));
      return out;
    }, VISITOR_KEY);
    expect(blocked).toEqual([true, true, true]);
    expect(await leaks(seen)).toEqual([]);
    expect(seen.filter((s) => isByok(s.url))).toEqual([]);
  });
});
