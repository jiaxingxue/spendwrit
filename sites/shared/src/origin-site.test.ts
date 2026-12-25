// Page script of the four other origins (src/origin-site.js, built to public/site.js): the
// Buyer Desk's page core and BYOK settings without its buyer-only parts, and the settings'
// siteRouter mode (no default model; the router field starts with the manifest's router).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings: Any = await import(new URL("../../buyer/public/settings.js", import.meta.url).href);
const src = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
/** The source without its comments, so only code is matched. */
const code = (f: string) => src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
// assistant.js is copied next to the page script at build time; the setup text needs none of it.
vi.mock("./assistant.js", () => ({ startAssistant: async () => null }));
const SITE = "https://spendwrit-supplier-a.pages.dev";
const PROVIDERS = [
  { name: "Otari", router: "https://api.otari.ai/api/v1", model: "otari-model" },
  { name: "OpenRouter", router: "https://openrouter.ai/api/v1", model: "openrouter-model" },
];

describe("origin page script", () => {
  it("imports only the shared page core: no persona switch, guided demo or activity panel", () => {
    const imports = [...src("./origin-site.js").matchAll(/^import\b[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1]);
    expect(imports).toEqual(["./assistant.js"]);
    expect(code("../../buyer/public/assistant.js")).not.toMatch(/persona|guided-demo|Persona|GuidedDemo/);
  });

  it("builds copies of the page core and settings next to it, never the Buyer Desk's site.js", () => {
    const build = src("../origin-build.mjs");
    expect(build).toContain('cpSync(join(SITES, "shared/src/origin-site.js"), join(pub, "site.js"))');
    expect(build).toContain('cpSync(join(BUYER, "public/assistant.js"), join(pub, "assistant.js"))');
    expect(build).toContain('cpSync(join(BUYER, "public/settings.js"), join(pub, "settings.js"))');
    expect(build).not.toContain('"public/site.js"');
  });

  it("never writes a key to localStorage, a cookie, IndexedDB or the URL", () => {
    for (const f of ["./origin-site.js", "../../buyer/public/assistant.js"]) {
      expect(code(f), f).not.toMatch(/localStorage|\.cookie\s*=|indexedDB|caches\.open|history\.(push|replace)State/);
    }
  });
});

describe("settings siteRouter mode", () => {
  it("suggests the manifest's BYOK router and the runtime's model for it", () => {
    expect(settings.siteRouterSetup({ llm_router: { byok_router: "https://openrouter.ai/api/v1/" } }, PROVIDERS, SITE))
      .toEqual({ router: "https://openrouter.ai/api/v1", model: "openrouter-model", host: "openrouter.ai" });
    expect(settings.siteRouterSetup({ llm_router: { byok_router: "https://api.otari.ai/api/v1" } }, PROVIDERS, SITE))
      .toEqual({ router: "https://api.otari.ai/api/v1", model: "otari-model", host: "api.otari.ai" });
    expect(settings.siteRouterSetup({ llm_router: { byok_router: "https://router.example/v1" } }, PROVIDERS, SITE))
      .toEqual({ router: "https://router.example/v1", model: "", host: "router.example" });
  });

  it("never suggests a SpendWrit router (previews included), a non-HTTPS router or none", () => {
    for (const byok_router of [`${SITE}/v1`, "https://pr-7.spendwrit-pv-supplier-b.pages.dev/v1", "https://spendwrit-pv-verifier.pages.dev/v1", "http://openrouter.ai/api/v1", "", undefined]) {
      expect(settings.siteRouterSetup({ llm_router: { byok_router } }, PROVIDERS, SITE), String(byok_router)).toBeNull();
    }
    expect(settings.siteRouterSetup(undefined, PROVIDERS, SITE)).toBeNull();
  });

  it("the key guard covers every SpendWrit host, spendwrit-pv-* previews included", () => {
    for (const host of ["spendwrit-supplier-a.pages.dev", "pr-12.spendwrit-pv-supplier-b.pages.dev", "abc.spendwrit-supplier-c.pages.dev", "spendwrit-pv-verifier.pages.dev"]) {
      expect(settings.isOurs(`https://${host}/x`, SITE), host).toBe(true);
      expect(settings.leakReason(`https://${host}/api/catalogue`, { headers: { Authorization: "Bearer x" } }, { siteOrigin: SITE, key: "" }), host).toMatch(/authorization/);
    }
  });
});

// The runtime's setup text names its stock panel's controls and storage, which these pages
// hide; the page shows its own text instead (src/origin-site.js; design v3 §4).
describe("origin page setup text", async () => {
  const site: Any = await import(new URL("./origin-site.js", import.meta.url).href);
  const ui = src("../../buyer/runtime/vendor/ui.js");
  const stock = [
    ...[...ui.matchAll(/`(To start, [^`]*)`/g)].map((m) => (m[1] ?? "").replace(/\$\{AI_MODEL_SETTINGS_LABEL\}/g, "AI model settings").replace(/\$\{connectNames\}/g, "Connect with Otari or Connect with OpenRouter")),
    "An AI provider key is required for openrouter.ai. Open ⚙ AI model settings, paste your key, then select Save and start. Your key stays in this browser and is sent only to the configured provider.",
  ];

  it("names only this page's controls and says the key stays in this tab's session storage", () => {
    for (const text of [site.NO_KEY_TEXT, site.NO_MODEL_TEXT]) {
      expect(text).toContain("⚙ AI model settings above the chat");
      expect(text).toContain("Save and use my key");
      expect(text).not.toMatch(/Save and start|Connect with|saved in this browser|stays in this browser/);
    }
    expect(site.NO_KEY_TEXT).toContain("API key field");
    expect(site.NO_KEY_TEXT).toContain("kept only in this tab's session storage");
    expect(site.NO_KEY_TEXT).toContain("never to SpendWrit");
  });

  it("replaces the runtime's no-key text in the welcome line and errors", () => {
    expect(stock.length).toBe(3);
    for (const s of stock) {
      expect(site.pageSetupText(s), s).toEqual({ text: site.NO_KEY_TEXT, kind: "key" });
      expect(site.pageSetupText(`⚠️ ${s}`), s).toEqual({ text: `⚠️ ${site.NO_KEY_TEXT}`, kind: "key" });
      // The welcome line: the network title, then the runtime's "To start, ..." text.
      if (s.startsWith("To start,")) expect(site.pageSetupText(`Supplier A storefront\n\n${s}`), s).toEqual({ text: `Supplier A storefront\n\n${site.NO_KEY_TEXT}`, kind: "key" });
    }
  });

  it("replaces the runtime's no-model text, and leaves other text alone", () => {
    const model = "A model is required for openrouter.ai. Open ⚙ AI model settings, enter a model your provider supports in the Model field, then select Save and start.";
    expect(site.pageSetupText(`⚠️ ${model}`)).toEqual({ text: `⚠️ ${site.NO_MODEL_TEXT}`, kind: "model" });
    for (const s of ["Scripted answer.", "⚠️ The router answered 500.", "Supplier A storefront\n\nAsk me anything to see the web of agents in action.", "", undefined]) {
      expect(site.pageSetupText(s), String(s)).toBeNull();
    }
  });
});
