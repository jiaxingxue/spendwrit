// The four other origins (Supplier A/B/C storefronts, Verifier) run their published network in
// the page (official checker P1 page.runs; design v3 "Chat storefront"; build plan v3: each
// origin passes conformance). Each page shows the runtime's chat and the AI model settings,
// with the router field starting at the router its manifest names, and the visitor's key goes
// only to the visitor's router (spec MVP Profile 0.3 §4; design §3 BYOK row). No live model:
// isolate() aborts every third-party request and answers the visitor's router with a script.
import { expect, test } from "@playwright/test";
import { BYOK_ROUTER, SUPPLIER, VISITOR_KEY, carriesKey, chat, gate, isByok, isOurs, isolate, leaks, saveByok, storedState, tid } from "./support";

const VERIFIER = new URL(process.env.SPENDWRIT_VERIFIER_URL || "https://spendwrit-verifier.pages.dev").origin;
const ORIGINS = [
  ["Supplier A", SUPPLIER.a, "https://openrouter.ai/api/v1"],
  ["Supplier B", SUPPLIER.b, "https://api.otari.ai/api/v1"],
  ["Supplier C", SUPPLIER.c, "https://openrouter.ai/api/v1"],
  ["Verifier", VERIFIER, "https://openrouter.ai/api/v1"],
] as const;

test.describe("Supplier and Verifier pages run their chat", () => {
  gate();

  for (const [name, origin, router] of ORIGINS) {
    test(`${name}: the chat input appears, with no persona switch or guided demo`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await isolate(page, [{ text: "Scripted answer." }]);
      await page.goto(`${origin}/`);
      await expect(tid(page, "chat-input")).toBeVisible();
      await expect(tid(page, "chat-send")).toBeVisible();
      await expect(page.locator("#assistant-status")).toHaveText(/Assistant connected/);
      await expect(tid(page, "persona-switch")).toHaveCount(0);
      await expect(tid(page, "guided-demo")).toHaveCount(0);
      // The runtime's own settings panel (which would keep keys in localStorage) stays hidden.
      await expect(page.locator("#ns-key")).toBeHidden();
      // AI model settings: the router field starts with the router the manifest names.
      const manifest = await (await page.request.get(`${origin}/agent-manifest.json`)).json();
      expect(manifest.llm_router.byok_router).toBe(router);
      await tid(page, "settings-open").click();
      await expect(tid(page, "byok-router-url")).toHaveValue(router);
      await expect(tid(page, "byok-key")).toHaveValue("");
      expect(errors).toEqual([]);
    });

    test(`${name}: a saved key goes only to the visitor's router and is never stored persistently`, async ({ page }) => {
      const seen = await isolate(page, [{ text: "Scripted answer." }]);
      await page.goto(`${origin}/`);
      await expect(tid(page, "chat-input")).toBeVisible();
      // A router on a SpendWrit origin is refused.
      await tid(page, "settings-open").click();
      await tid(page, "byok-router-url").fill(`${origin}/v1`);
      await tid(page, "byok-model").fill("scripted-model");
      await tid(page, "byok-key").fill(VISITOR_KEY);
      await tid(page, "byok-save").click();
      await expect(page.locator("#byok-status")).toHaveAttribute("data-warn", "true");
      await tid(page, "settings-open").click();
      await saveByok(page);
      await expect(page.locator("#byok-status")).toContainText(new URL(BYOK_ROUTER).host);
      await chat(page, "What chairs do you list?");
      await expect(tid(page, "chat-message-assistant").last()).toContainText("Scripted answer.");
      expect(seen.some((s) => isByok(s.url) && s.req?.headers()["authorization"] === `Bearer ${VISITOR_KEY}`)).toBe(true);
      expect(seen.filter((s) => isOurs(s.url) && new URL(s.url).pathname.startsWith("/llm/"))).toEqual([]);
      expect(await leaks(seen)).toEqual([]);
      const persistent = await page.evaluate(() => `${JSON.stringify({ ...localStorage })}\n${document.cookie}`);
      expect(carriesKey(persistent), "key in localStorage or a cookie").toBe(false);
      await tid(page, "byok-delete").click();
      expect(carriesKey(await storedState(page))).toBe(false);
    });
  }
});
