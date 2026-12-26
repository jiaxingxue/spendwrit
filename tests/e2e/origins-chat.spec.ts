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
// The no-key text these pages show (sites/shared/src/origin-site.js NO_KEY_TEXT), word for word.
const NO_KEY = "This site has no default model, so the chat needs your own AI provider key. "
  + "Select ⚙ AI model settings above the chat, check the router and model, paste your key into the API key field "
  + "and select Save and use my key. Your key is kept only in this tab's session storage until you close the tab "
  + "or select Delete saved settings, and goes from this browser straight to your router, never to SpendWrit.";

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

    test(`${name}: without a key, the chat points to this page's settings and says the key stays in this tab`, async ({ page }) => {
      const seen = await isolate(page, [{ text: "Scripted answer." }]);
      await page.goto(`${origin}/`);
      await expect(tid(page, "chat-input")).toBeVisible();
      const chatText = page.locator("#ns-msgs");
      const welcome = chatText.locator(".ns-msg.bot").first();
      // The page's own text, naming the visible controls and this tab's session storage.
      await expect(welcome).toContainText(NO_KEY);
      await expect(page.locator("#byok-panel")).toBeHidden();
      // "above the chat" holds: the settings button sits above the chat input.
      const [gear, input] = await Promise.all([tid(page, "settings-open").boundingBox(), tid(page, "chat-input").boundingBox()]);
      expect(gear!.y).toBeLessThan(input!.y);
      await chat(page, "What chairs do you list?");
      const error = tid(page, "chat-error").last();
      await expect(error).toHaveText(`⚠️ ${NO_KEY}`);
      // The stock panel's controls and storage, hidden on this page, are never named.
      for (const stock of ["Save and start", "Connect with Otari", "Connect with OpenRouter", "saved in this browser", "stays in this browser"]) {
        await expect(chatText, stock).not.toContainText(stock);
      }
      expect(await page.locator("#agent-app [title]").evaluateAll((els) => els.map((e) => e.getAttribute("title")).filter((t) => /Save and start|saved in this browser/.test(t || "")))).toEqual([]);
      // The error opens this page's AI model settings at the key field; no model call was made.
      await expect(page.locator("#byok-panel")).toBeVisible();
      await expect(tid(page, "settings-open")).toHaveAttribute("aria-expanded", "true");
      await expect(tid(page, "byok-key")).toBeFocused();
      await expect(tid(page, "byok-save")).toHaveText("Save and use my key");
      expect(seen.filter((s) => isByok(s.url))).toEqual([]);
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
