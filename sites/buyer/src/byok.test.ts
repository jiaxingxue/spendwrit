// AI model settings (public/settings.js): BYOK straight from the browser (spec MVP Profile 0.3
// §4; design §3 BYOK row). Runs the vendored runtime's own router selection and LLM client
// against a mock fetch, so it proves where the key goes without a browser.
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPSTREAM_DOWN } from "../functions/llm/lib/handler";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings: Any = await import(new URL("../public/settings.js", import.meta.url).href);
const engineMod: Any = await import(new URL("../runtime/vendor/engine.js", import.meta.url).href);
const llmMod: Any = await import(new URL("../runtime/vendor/llm.js", import.meta.url).href);
const manifest = (await import("../public/agent-manifest.json", { with: { type: "json" } })).default;
const targets = (await import("../../../.github/deploy/targets.json", { with: { type: "json" } })).default as { pages: { project: string; previewProject: string }[] };

const SITE = "https://spendwrit-buyer.pages.dev";
const KEY = "sk-test-VISITOR-KEY-DO-NOT-SEND";
const ROUTER = "https://byok-router.test/v1";
const runtime = { selectTopRouter: engineMod.selectTopRouter, LlmClient: llmMod.LlmClient };

class MemStore {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

const sse = "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
function engine() {
  return { top: { manifest, llm: null as Any }, trace: { start: () => "s", update() {}, end() {}, fail() {}, note() {} }, registry: { cache: new Map([["peer", {}]]) } } as Any;
}

afterEach(() => vi.unstubAllGlobals());

describe("router checks", () => {
  it("accepts any https OpenAI-compatible base URL, including the four presets", () => {
    for (const r of ["https://openrouter.ai/api/v1", "https://api.otari.ai/api/v1", "https://api.openai.com/v1", "https://api.anthropic.com/v1", "https://llm.example.org/openai/v1", ROUTER]) {
      expect(settings.routerProblem(r, SITE), r).toBe("");
    }
  });

  it("refuses SpendWrit origins (production and preview), this page's origin, http, credentials in the URL and query strings", () => {
    for (const r of [`${SITE}/llm/default`, "/llm/default", "https://spendwrit-supplier-b.pages.dev/v1", "https://f00d.spendwrit-verifier.pages.dev/v1", "https://SPENDWRIT-BUYER.pages.dev/v1",
      "http://byok-router.test/v1", "https://user:pw@byok-router.test/v1", `${ROUTER}?key=${KEY}`, `${ROUTER}#k`, "", "not a url"]) {
      expect(settings.routerProblem(r, SITE), r).not.toBe("");
    }
    expect(settings.routerProblem("https://127.0.0.1:8788/v1", "https://127.0.0.1:8788")).toMatch(/SpendWrit/);
    expect(settings.normalizeRouter(`${ROUTER}/chat/completions/`)).toBe(ROUTER);
  });

  // Review of PR #27: a fully qualified (trailing-dot) host slipped past both checks.
  const VARIANTS = [
    "https://spendwrit-buyer.pages.dev./v1", "https://spendwrit-buyer.pages.dev../v1", "https://f00d.spendwrit-verifier.pages.dev./v1",
    "https://SpendWrit-Buyer.Pages.Dev/v1", "https://SPENDWRIT-SUPPLIER-A.PAGES.DEV./v1",
    "https://spendwrit-buyer.pages.dev:443/v1", "https://spendwrit-buyer.pages.dev:8443/v1", "https://spendwrit-buyer.pages.dev.:8443/v1",
    "https://spendwrit%2Dbuyer.pages.dev/v1", "https://spendwrit-buyer\uff0epages\uff0edev/v1", "https://spendwrit-buyer\u3002pages\u3002dev./v1",
  ];

  it("refuses a SpendWrit host after normalisation: trailing dots, mixed case, any port, percent-encoding and IDNA dot forms", () => {
    for (const r of VARIANTS) {
      expect(settings.isOurs(r, SITE), r).toBe(true);
      expect(settings.routerProblem(r, SITE), r).toMatch(/SpendWrit address/);
    }
    // This page's own host on another port or with a trailing dot is ours too.
    expect(settings.routerProblem("https://127.0.0.1:9999/v1", "https://127.0.0.1:8788")).toMatch(/SpendWrit/);
    expect(settings.routerProblem("https://buyer.example.test./v1", "https://buyer.example.test")).toMatch(/SpendWrit/);
    // Lookalikes that are not SpendWrit hosts stay allowed.
    for (const r of ["https://spendwrit-buyer.pages.dev.evil.test/v1", "https://xspendwrit-buyer.pages.dev/v1", "https://spendwrit-buyer-pages.dev/v1"]) {
      expect(settings.routerProblem(r, SITE), r).toBe("");
    }
    expect(settings.hostKey("Spendwrit-Buyer.Pages.Dev..")).toBe("spendwrit-buyer.pages.dev");
  });

  // Review of PR #27: previews deploy to spendwrit-pv-<site> projects (targets.json previewProject).
  const PREVIEW_HOSTS = targets.pages.flatMap((p) => [`pr-16.${p.previewProject}.pages.dev`, `${p.previewProject}.pages.dev`, `0123abcd.${p.previewProject}.pages.dev`]);

  it("covers every production and preview Pages project in targets.json", () => {
    expect(targets.pages.map((p) => p.previewProject).sort()).toEqual(["spendwrit-pv-buyer", "spendwrit-pv-supplier-a", "spendwrit-pv-supplier-b", "spendwrit-pv-supplier-c", "spendwrit-pv-verifier"]);
    for (const p of targets.pages) {
      expect(settings.SPENDWRIT_HOST.test(`${p.project}.pages.dev`), p.project).toBe(true);
      expect(settings.SPENDWRIT_HOST.test(`${p.previewProject}.pages.dev`), p.previewProject).toBe(true);
    }
  });

  it.each(PREVIEW_HOSTS)("refuses the preview host %s, with trailing dot, mixed case and any port", (host) => {
    for (const r of [`https://${host}/v1`, `https://${host}./v1`, `https://${host.toUpperCase()}/v1`, `https://${host}:8443/v1`, `https://${host}.:443/v1`]) {
      expect(settings.isOurs(r, SITE), r).toBe(true);
      expect(settings.routerProblem(r, SITE), r).toMatch(/SpendWrit address/);
    }
  });

  it("preview host matching stays anchored: lookalikes are not SpendWrit", () => {
    for (const r of ["https://pr-16.spendwrit-pv-supplier-a.pages.dev.evil.test/v1", "https://spendwrit-pv-supplier-a.pages.dev-evil.test/v1", "https://xspendwrit-pv-buyer.pages.dev/v1",
      "https://spendwrit-pv-supplier-d.pages.dev/v1", "https://spendwrit-pvbuyer.pages.dev/v1", "https://spendwrit-pv-pv-buyer.pages.dev/v1", "https://a.b.spendwrit-pv-verifier.pages.dev.x/v1"]) {
      expect(settings.isOurs(r, SITE), r).toBe(false);
      expect(settings.routerProblem(r, SITE), r).toBe("");
    }
  });

  it("the network guard refuses a credential to every preview supplier site and the preview verifier", async () => {
    const sent: string[] = [];
    const win: Any = { fetch: vi.fn(async (u: string) => { sent.push(String(u)); return new Response("ok"); }) };
    settings.guardNetwork(win, { siteOrigin: "https://pr-16.spendwrit-pv-buyer.pages.dev", getKey: () => KEY });
    for (const site of ["supplier-a", "supplier-b", "supplier-c", "verifier"]) {
      const r = `https://pr-16.spendwrit-pv-${site}.pages.dev`;
      await expect(win.fetch(`${r}/api/catalogue`, { headers: { "x-api-key": KEY } }), r).rejects.toThrow(/Blocked/);
      await expect(win.fetch(`${r.toUpperCase()}.:8443/api/catalogue`, { headers: { Authorization: `Bearer ${KEY}` } }), r).rejects.toThrow(/Blocked/);
    }
    expect(sent).toEqual([]);
  });

  it("the network guard refuses a credential to every normalised SpendWrit host variant", async () => {
    const sent: string[] = [];
    const win: Any = { fetch: vi.fn(async (u: string) => { sent.push(String(u)); return new Response("ok"); }) };
    settings.guardNetwork(win, { siteOrigin: SITE, getKey: () => KEY });
    for (const r of VARIANTS) {
      await expect(win.fetch(`${r}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "{}" }), r).rejects.toThrow(/Blocked/);
    }
    expect(sent).toEqual([]);
  });
});

describe("the network guard", () => {
  it("refuses any request to a SpendWrit origin that carries a credential header or the key; lets the visitor's router have it", async () => {
    const sent: string[] = [];
    const win: Any = { fetch: vi.fn(async (u: string) => { sent.push(String(u)); return new Response("ok"); }), navigator: { sendBeacon: vi.fn(() => true) } };
    settings.guardNetwork(win, { siteOrigin: SITE, getKey: () => KEY });
    await expect(win.fetch(`${SITE}/api/requisitions`, { method: "POST", headers: { Authorization: "Bearer x" }, body: "{}" })).rejects.toThrow(/Blocked/);
    await expect(win.fetch("/llm/default/chat/completions", { method: "POST", headers: new Headers({ "x-api-key": "x" }) })).rejects.toThrow(/Blocked/);
    await expect(win.fetch(`${SITE}/api/requisitions`, { method: "POST", body: JSON.stringify({ note: KEY }) })).rejects.toThrow(/body/);
    await expect(win.fetch(`https://spendwrit-supplier-a.pages.dev/x?k=${encodeURIComponent(KEY)}`)).rejects.toThrow(/URL/);
    await expect(win.fetch(new Request(`${SITE}/mcp`, { headers: { "proxy-authorization": "x" } }))).rejects.toThrow(/Blocked/);
    expect(win.navigator.sendBeacon(`${SITE}/t`, `k=${KEY}`)).toBe(false);
    await expect(win.fetch(`${SITE}/mcp`, { method: "POST", headers: { "mcp-param-token": KEY }, body: "{}" })).rejects.toThrow(/mcp-param-token header/);
    await expect(win.fetch(`${SITE}/mcp`, { method: "POST", headers: [["X-Note", `k ${KEY}`]], body: "{}" })).rejects.toThrow(/x-note header/);
    expect(sent).toEqual([]);
    await win.fetch(`${ROUTER}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: "{}" });
    await win.fetch(`${SITE}/api/requisitions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k" }, body: "{}" });
    expect(sent).toEqual([`${ROUTER}/chat/completions`, `${SITE}/api/requisitions`]);
  });

  it("reads the key out of Request, URLSearchParams, FormData, Blob and byte bodies, and guards XMLHttpRequest", async () => {
    const sent: string[] = [];
    const opened: string[] = [];
    class FakeXhr { open(_m: string, u: string) { opened.push(u); } setRequestHeader() {} send() { sent.push("xhr"); } }
    const win: Any = { fetch: vi.fn(async (u: Any) => { sent.push(String(u?.url ?? u)); return new Response("ok"); }), XMLHttpRequest: FakeXhr };
    settings.guardNetwork(win, { siteOrigin: SITE, getKey: () => KEY });
    const form = new FormData(); form.set("k", KEY);
    for (const body of [new URLSearchParams({ k: KEY }), form, new Blob([KEY]), new TextEncoder().encode(KEY), new TextEncoder().encode(KEY).buffer]) {
      await expect(win.fetch(`${SITE}/api/requisitions`, { method: "POST", body })).rejects.toThrow(/body/);
    }
    await expect(win.fetch(new Request(`${SITE}/api/requisitions`, { method: "POST", body: `{"k":"${KEY}"}` }))).rejects.toThrow(/body/);
    const xhr: Any = new win.XMLHttpRequest();
    xhr.open("POST", `${SITE}/api/requisitions`);
    expect(() => xhr.setRequestHeader("Authorization", "Bearer x")).toThrow(/Blocked/);
    const xhr2: Any = new win.XMLHttpRequest();
    xhr2.open("POST", "https://spendwrit-buyer.pages.dev./api/x");
    expect(() => xhr2.send(KEY)).toThrow(/body/);
    const ok: Any = new win.XMLHttpRequest();
    ok.open("POST", `${ROUTER}/chat/completions`);
    ok.setRequestHeader("Authorization", `Bearer ${KEY}`);
    ok.send("{}");
    expect(sent).toEqual(["xhr"]);
    expect(opened).toHaveLength(3);
  });
});

describe("applying a setup to the running engine", () => {
  it("BYOK: the key goes only to the visitor's router as Authorization; delete puts the site's /llm/default back with no key", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: Any) => { calls.push({ url, headers: init.headers, body: init.body }); return new Response(sse, { headers: { "content-type": "text/event-stream" } }); }));
    const e = engine();
    settings.applySetup(e, { router: ROUTER, model: "scripted-model", key: KEY }, runtime);
    expect(e.registry.cache.size).toBe(0); // partner networks recompile with the new router
    expect(e.publisherFundedLLM).toBe(false);
    await e.top.llm.chat({ model: e.modelOverride, messages: [{ role: "user", content: "hi" }] });
    expect(calls[0]!.url).toBe(`${ROUTER}/chat/completions`);
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).not.toContain(KEY);

    settings.applySetup(e, null, runtime);
    expect(e.byokKey).toBe("");
    expect(e.publisherFundedLLM).toBe(true);
    await e.top.llm.chat({ model: "default", messages: [{ role: "user", content: "hi" }] });
    expect(calls[1]!.url).toBe("/llm/default/chat/completions");
    expect(calls[1]!.headers.Authorization).toBeUndefined();
    expect(JSON.stringify(calls[1])).not.toContain(KEY);
  });

  it("a real upstream failure at /llm/default reaches the chat as its plain message, not swallowed and not reworded", async () => {
    // The 502 the handler sends (functions/llm/lib/handler.ts); the vendored runtime's chat
    // (ui.js) shows the thrown message as a visible "⚠️" bubble.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(UPSTREAM_DOWN, { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } })));
    const e = engine();
    settings.applySetup(e, null, runtime);
    expect(e.publisherFundedLLM).toBe(true);
    await expect(e.top.llm.chat({ model: "default", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(new Error(UPSTREAM_DOWN));
  });

  it("a key with the site's own default router as its router never reaches /llm/default (runtime upgrades to byok_router)", () => {
    const e = engine();
    const selected = settings.applySetup(e, { router: "/llm/default", model: "m", key: KEY }, runtime);
    expect(selected.baseUrl).toBe(manifest.llm_router.byok_router);
    expect(e.top.llm.baseUrl).toBe("https://openrouter.ai/api/v1");
  });
});

describe("storage: this tab only", () => {
  it("stores the setup in the runtime's sessionStorage slots, and Delete removes every copy, the stock panel's too", () => {
    const session = new MemStore();
    const local = new MemStore();
    const doc = { cookie: "" };
    settings.storeSetup(session, { router: ROUTER, model: "m", key: KEY });
    expect(Object.fromEntries(session.m)).toEqual({ "nsweb-byok-tab-key": KEY, "nsweb-byok-model": "m", "nsweb-byok-router": ROUTER });
    local.setItem("nsweb-byok-profiles-v1", JSON.stringify({ profiles: [{ key: KEY }] }));
    local.setItem("spendwrit.persona", "manager");
    session.setItem("nsweb-byok-key", KEY);
    const keys = new Proxy(local, { ownKeys: () => [...local.m.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
    settings.forgetEverything({ session, local: keys, doc });
    expect([...session.m.keys()]).toEqual([]);
    expect([...local.m.keys()]).toEqual(["spendwrit.persona"]);
    expect(doc.cookie).toMatch(/^nsweb_byok_profiles_v1=; Path=\/; Max-Age=0/);
  });

  it("the page scripts never write a key to localStorage, a cookie, IndexedDB or the URL", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["../public/settings.js", "../public/site.js"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src, f).not.toMatch(/localStorage\.setItem|local\.setItem|indexedDB\.open|caches\.open|history\.(push|replace)State/);
      expect(src.match(/\.cookie\s*=[^=]/g) ?? [], f).toHaveLength(f.endsWith("settings.js") ? 1 : 0); // the one write expires the stock panel's cookie
    }
  });
});

describe("activity panel", () => {
  it("names /llm/default for the site's model and the router host for BYOK, never a key", () => {
    expect(settings.routerLabel(`${SITE}/llm/default/chat/completions`, SITE)).toMatch(/^\/llm\/default/);
    expect(settings.routerLabel(`${ROUTER}/chat/completions`, SITE)).toBe("byok-router.test (your own router)");
  });
});
