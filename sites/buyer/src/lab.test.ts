// Conformance lab (/lab, design §3.1; spec MVP Profile 0.3 §6). The lab's checks run on the
// vendored runtime here, offline, with fetch answered by synthetic fixtures and a scripted
// model, so the §6.7 errors are proven to come from the runtime's own code paths.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { headersFor, parseHeaders } from "../../../tests/support/origins";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const PUBLIC = resolve(import.meta.dirname, "../public");
const vendor = (f: string): Promise<Any> => import(new URL(`../runtime/vendor/${f}`, import.meta.url).href);
const lab = (): Promise<Any> => import(new URL("../public/lab-checks.js", import.meta.url).href);
const activity = (): Promise<Any> => import(new URL("../public/activity.js", import.meta.url).href);
const BASE = "https://buyer.test";
const SUP = { a: "https://supplier-a.test", b: "https://supplier-b.test", c: "https://supplier-c.test" };
const FOREIGN_ROUTER = "https://supplier-b-router.test/v1";
const KEY = "sk-test-LAB-KEY-NEVER-SENT";

const agent = (name: string, tools?: string[]) => ({ name, instructions: "Synthetic.", function: { description: `${name} (synthetic)`, parameters: { type: "object", properties: { request: { type: "string" } } } }, ...(tools ? { tools } : {}) });
const buyerManifest = { networks: [{ name: "spendwrit_buyer", front_man: "front_desk", hocon: "./spendwrit_buyer.network.json" }], llm_router: { base_url: `${BASE}/llm/default`, publisher_funded: true, byok_router: "https://byok.test/v1" },
  allowed_peers: Object.values(SUP), peer_policy: { mode: "closed" } };
const buyerNet = { llm_config: { model_name: "default" }, tools: [agent("front_desk", ["requisition_agent"]), agent("requisition_agent")] };
const supplier = (k: "a" | "b" | "c", router = `${SUP[k]}/llm/default`) => ({
  manifest: { networks: [{ name: `spendwrit_supplier_${k}`, front_man: "storefront", hocon: `./spendwrit_supplier_${k}.network.json` }], llm_router: { base_url: router } },
  net: { tools: [agent("storefront")] },
});
const links = { version: 1, networks: { spendwrit_buyer: { supplier_a: `${SUP.a}/spendwrit_supplier_a`, supplier_b: `${SUP.b}/spendwrit_supplier_b`, supplier_c: `${SUP.c}/spendwrit_supplier_c` } } };

/** A fake web: the buyer, three suppliers, the lab fixture and a scripted model on any /chat/completions. */
function web(reply = "Peer answer (synthetic).", bRouter = FOREIGN_ROUTER) {
  const files: Record<string, unknown> = {
    [`${BASE}/agent-manifest.json`]: buyerManifest, [`${BASE}/spendwrit_buyer.network.json`]: buyerNet, [`${BASE}/links.json`]: links,
    [`${BASE}/lab-fixtures/lab_invalid_network.network.json`]: JSON.parse(readFileSync(resolve(PUBLIC, "lab-fixtures/lab_invalid_network.network.json"), "utf8")),
  };
  for (const k of ["a", "b", "c"] as const) {
    const s = supplier(k, k === "b" ? bRouter : undefined);
    files[`${SUP[k]}/agent-manifest.json`] = s.manifest;
    files[`${SUP[k]}/spendwrit_supplier_${k}.network.json`] = s.net;
  }
  const calls: { url: string; init?: Any }[] = [];
  const fetch = vi.fn(async (input: Any, init?: Any) => {
    const url = new URL(String(input)).href;
    calls.push({ url, init });
    if (url.endsWith("/chat/completions")) {
      const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const body = files[url];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return calls;
}

async function runtime({ key = "", router = "", consent = "allow" } = {}) {
  const [{ Engine, manifestAllowsPeer }, { RemoteRegistry, fetchManifest, fetchText }, { consumeRemoteBudget, dispatchToolCall }] =
    await Promise.all([vendor("engine.js"), vendor("remote.js"), vendor("runner.js")]);
  const engine = new Engine({ originUrl: BASE, byokKey: key, routerOverride: router, modelOverride: key ? "scripted-model" : "" });
  const asked: Any[] = [];
  engine.onConsent = async (info: Any) => { asked.push(info); return consent; };
  return { rt: { engine, RemoteRegistry, dispatchToolCall, consumeRemoteBudget, manifestAllowsPeer, fetchManifest, fetchText }, asked };
}

afterEach(() => vi.unstubAllGlobals());

describe("Conformance lab §6 check 7: the four errors come from the runtime", () => {
  const reasons: Record<string, RegExp> = { "invalid-network": /invalid|not a valid/i, cycle: /cycle|loop/i, "over-budget": /budget|limit|max/i, "denied-origin": /denied|not allowed|blocked/i };
  const runtimeText: Record<string, RegExp> = {
    "invalid-network": /failed validation: .*references missing tool 'lab_missing_agent'.*Duplicate agent or tool name 'lab_helper'/,
    cycle: /composition cycle detected: https:\/\/buyer\.test::lab_loop_network -> https:\/\/buyer\.test::lab_loop_network/,
    "over-budget": /Skipped .*the per-query limit of 4 third-party calls was reached/,
    "denied-origin": /Policy: unlisted-supplier\.example is not in spendwrit_buyer's allowed_peers; refusing to contact it\./,
  };
  for (const kind of ["invalid-network", "cycle", "over-budget", "denied-origin"]) {
    it(`${kind}: stops with the runtime's own error, names the reason, contacts no peer and calls no model`, async () => {
      const calls = web();
      const { rt, asked } = await runtime();
      const { runErrorCase } = await lab();
      const r = await runErrorCase(kind, rt, BASE);
      expect(r).toMatchObject({ status: "error", reason: kind });
      expect(r.text).toMatch(reasons[kind]!);
      expect(r.text).toMatch(runtimeText[kind]!);
      expect(calls.filter((c) => c.url.endsWith("/chat/completions"))).toEqual([]);
      expect(calls.filter((c) => new URL(c.url).origin !== BASE)).toEqual([]);
      expect(asked).toEqual([]);
    });
  }

  it("a case the runtime does not stop is reported as fail, not as an error", async () => {
    web();
    const { rt } = await runtime();
    rt.manifestAllowsPeer = () => true; // a policy that lets the unlisted host through
    const { runErrorCase } = await lab();
    expect((await runErrorCase("denied-origin", rt, BASE)).status).toBe("fail");
  });

  it("the over-budget case uses the limits engine.js gives every chat message", async () => {
    const src = readFileSync(resolve(import.meta.dirname, "../runtime/vendor/engine.js"), "utf8");
    const block = src.match(/composition: \{([\s\S]*?)\},/)?.[1] ?? "";
    const literal = Object.fromEntries([...block.matchAll(/(\w+): (\d[\d_]*)/g)].map((m) => [m[1], Number(m[2]!.replace(/_/g, ""))]));
    const { messageComposition } = await lab();
    const c = messageComposition(0);
    expect(Object.keys(literal).sort()).toEqual(["agentCalls", "maxAgentCalls", "maxCallsPerPeer", "maxRemoteCalls", "remoteCalls"]);
    for (const k of ["remoteCalls", "maxRemoteCalls", "maxCallsPerPeer", "agentCalls", "maxAgentCalls"]) expect(c[k], k).toBe(literal[k]);
    expect(src).toMatch(/deadline: Date\.now\(\) \+ 90_000/);
    expect(c.deadline).toBe(90_000);
  });
});

describe("Conformance lab peer checks 4 to 6 (runner.js dispatchToolCall)", () => {
  it("check 4: asks consent before any supplier contact, then runs Supplier A's exact network here and shows its answer", async () => {
    const calls = web("Supplier A says: yes, lumbar support.");
    const { rt, asked } = await runtime();
    const { check4 } = await lab();
    const r = await check4(rt);
    expect(r.status).toBe("pass");
    expect(r.text).toContain("Supplier A says: yes, lumbar support.");
    expect(asked.map((a) => a.peerOrigin)).toEqual(["supplier-a.test"]);
    const peer = calls.filter((c) => c.url.startsWith(SUP.a)).map((c) => new URL(c.url).pathname);
    expect(peer).toContain("/agent-manifest.json");
    expect(peer).toContain("/spendwrit_supplier_a.network.json");
    expect(calls.some((c) => c.url === `${BASE}/llm/default/chat/completions`)).toBe(true);
  });

  it("check 4: a declined consent card contacts nobody and fails the check", async () => {
    const calls = web();
    const { rt } = await runtime({ consent: "decline" });
    const { check4 } = await lab();
    expect((await check4(rt)).status).toBe("fail");
    expect(calls.filter((c) => c.url.startsWith(SUP.a))).toEqual([]);
  });

  it("check 5: with a visitor key, Supplier B runs on the visitor's router; B's router and every supplier never see the key", async () => {
    const calls = web();
    const { rt } = await runtime({ key: KEY, router: "https://byok.test/v1" });
    const { check5 } = await lab();
    const r = await check5(rt, () => calls.map((c) => c.url));
    expect(r.status, r.text).toBe("pass");
    expect(calls.filter((c) => c.url.startsWith(new URL(FOREIGN_ROUTER).origin))).toEqual([]);
    const models = calls.filter((c) => c.url.endsWith("/chat/completions"));
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((c) => c.url === "https://byok.test/v1/chat/completions")).toBe(true);
    for (const c of calls.filter((x) => !x.url.startsWith("https://byok.test/"))) expect(JSON.stringify(c)).not.toContain(KEY);
  });

  it("check 5: a visitor whose router is on the host Supplier B's manifest names (say both Otari) is not failed, and the result does not claim 'never contacted'", async () => {
    const calls = web("Peer answer (synthetic).", "https://byok.test/api/v1");
    const { rt } = await runtime({ key: KEY, router: "https://byok.test/v1" });
    const { check5 } = await lab();
    const r = await check5(rt, () => calls.map((c) => c.url));
    expect(r.status, r.text).toBe("pass");
    expect(r.indistinguishable).toBe(true);
    expect(r.text).toMatch(/cannot tell/);
    expect(r.text).not.toMatch(/ignored and never contacted/);
    expect(calls.filter((c) => c.url.endsWith("/chat/completions")).every((c) => c.url === "https://byok.test/v1/chat/completions")).toBe(true);
  });

  it("check 5: with B's router on another host, a request to that host still fails the check", async () => {
    web();
    const { rt } = await runtime({ key: KEY, router: "https://byok.test/v1" });
    const { check5 } = await lab();
    const r = await check5(rt, () => [`${new URL(FOREIGN_ROUTER).origin}/v1/models`]);
    expect(r.status).toBe("fail");
    expect(r.text).toContain("supplier-b-router.test");
  });

  it("shows a supplier's reply without Markdown marks, and changes nothing else", async () => {
    const { withoutMarks } = await lab();
    expect(withoutMarks("## Chairs\n* **Standard ergonomic office chair** (`C-CHAIR-ERGO-STD`), *list* price $271.00\n* [Site](https://c.test/x)")).toBe("Chairs\n- Standard ergonomic office chair (C-CHAIR-ERGO-STD), list price $271.00\n- Site (https://c.test/x)");
    for (const same of ["2 * 3 * 4 chairs", "req_a__b and snake_case", "one ** alone", "2**8 or 3**2", "__init__ and __main__", "$271.00 - in stock"]) expect(withoutMarks(same)).toBe(same);
  });

  it("check 6: Supplier C receives none of the private context, and the result says none", async () => {
    const calls = web("Received private context: none");
    const { rt } = await runtime();
    const { check6, PRIVATE_CONTEXT } = await lab();
    const r = await check6(rt);
    expect(r.status, r.text).toBe("pass");
    expect(r.text).toMatch(/^Private context sent to Supplier C: none \(0 of 4 fields/);
    expect(r.text).toMatch(/proof is the runtime's record of what this page sent, not the supplier's reply/);
    expect(calls.some((c) => JSON.stringify(c.init?.body ?? "").includes("Which office chairs do you sell?"))).toBe(true);
    for (const v of Object.values(PRIVATE_CONTEXT) as string[]) {
      expect(r.text).not.toContain(v);
      for (const c of calls) expect(JSON.stringify(c.init?.body ?? ""), c.url).not.toContain(v);
    }
  });
});

describe("Conformance lab page, activity panel and network log", () => {
  it("lab.html carries every /lab test ID of tests/e2e/SELECTORS.md and loads only its own module script", () => {
    const html = readFileSync(resolve(PUBLIC, "lab.html"), "utf8");
    const ids = [...Array(7)].flatMap((_, i) => [`lab-check-${i + 1}`, `lab-result-${i + 1}`]);
    for (const k of ["invalid-network", "cycle", "over-budget", "denied-origin"]) ids.push(`lab-error-${k}`, `lab-error-output-${k}`);
    for (const id of [...ids, "lab-private-context-6", "activity-panel", "synthetic-data-banner"]) expect(html, id).toContain(`data-testid="${id}"`);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toMatch(/type="module" src="\.\/lab\.js"/);
    expect(scripts[0]![2]!.trim()).toBe("");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("/lab has the Buyer Desk's AI model settings (tab-only storage) and installs the same key guard", () => {
    const html = readFileSync(resolve(PUBLIC, "lab.html"), "utf8");
    for (const id of ["settings-open", "byok-router-url", "byok-model", "byok-key", "byok-save", "byok-delete"]) expect(html, id).toContain(`data-testid="${id}"`);
    const js = readFileSync(resolve(PUBLIC, "lab.js"), "utf8");
    expect(js).toMatch(/import \{ guardNetwork, mountSettings \} from "\.\/settings\.js"/);
    expect(js).toMatch(/guardNetwork\(window,/);
    expect(js).toMatch(/mountSettings\(document,/);
    expect(js).not.toMatch(/localStorage|document\.cookie/);
  });

  it("/lab and /lab.html get the same strict CSP as the start page and no CORS", () => {
    const rules = parseHeaders(readFileSync(resolve(PUBLIC, "_headers"), "utf8"));
    const start = headersFor(rules, "/")["content-security-policy"];
    expect(start).toBeTruthy();
    for (const p of ["/lab", "/lab.html"]) {
      expect(headersFor(rules, p)["content-security-policy"], p).toBe(start);
      expect(headersFor(rules, p)["x-frame-options"], p).toBe("DENY");
    }
  });

  it("activity lines name the router of each model call and never a key", async () => {
    const { activityLine } = await activity();
    expect(activityLine({ kind: "model_call", phase: "start", routerHost: "byok.test", endpoint: "https://byok.test/v1/chat/completions", model: "m", keySource: "local BYOK (not shown)" })).toContain("byok.test");
    expect(activityLine({ kind: "model_call", phase: "start", routerHost: "/llm/default", endpoint: "/llm/default/chat/completions", model: "default", keySource: "none" })).toContain("/llm/default");
    expect(activityLine({ kind: "remote_call", phase: "start", peerOrigin: "supplier-c.test", network: "n", requestPayload: { sly_data: {} } })).toContain("private context sent: none");
  });

  it("the exported network log groups requests by origin and redacts the key", async () => {
    const { networkLog } = await lab();
    const { TraceBus } = await vendor("trace.js");
    const trace = new TraceBus();
    trace.note("lab_error", { reason: "x", message: `oops ${KEY}` });
    const log = networkLog(trace, [{ name: `${SUP.b}/agent-manifest.json`, initiatorType: "fetch", startTime: 1 }], (s: string) => s.split(KEY).join("<key redacted>"));
    expect(log.synthetic).toBe(true);
    expect(log.byOrigin).toEqual({ [SUP.b]: 1 });
    expect(JSON.stringify(log)).not.toContain(KEY);
  });
});
