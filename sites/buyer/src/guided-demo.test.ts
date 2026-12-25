// Guided judge demo and labelled persona switch (design §1 v3, §4 "Sessions and personas"):
// the static panel a judge sees, and the persona switch's use of the authority's signed session
// (POST/GET /api/session, POST /api/session/reset) including the unsigned fallback when the
// authority is not connected. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { GUIDED_PROMPTS, STEPS } from "../public/guided-demo.js";
// @ts-expect-error plain browser module without types
import { mountPersonaSwitch, PERSONAS } from "../public/persona.js";

const html = readFileSync(resolve(import.meta.dirname, "../public/index.html"), "utf8");
const panel = html.match(/<aside id="guided-demo"[\s\S]*?<\/aside>/)?.[0] ?? "";
const decode = (s: string) => s.replace(/&amp;/g, "&");

describe("guided demo panel (static)", () => {
  it("has an open button, a hidden panel, six numbered steps in order and Reset demo", () => {
    expect(html).toMatch(/<button type="button"[^>]*data-testid="guided-demo-open"[^>]*aria-controls="guided-demo"/);
    expect(panel).toMatch(/data-testid="guided-demo"[^>]*hidden>/);
    expect(STEPS).toBe(6);
    expect([...panel.matchAll(/<li data-testid="guided-demo-step-(\d)" data-step="(\d)">/g)].map((m) => [m[1], m[2]])).toEqual(
      ["1", "2", "3", "4", "5", "6"].map((n) => [n, n])
    );
    expect(panel).toMatch(/data-testid="guided-demo-reset">Reset demo</);
  });

  it("labels the data synthetic, the scripted no-key fallback and the simulated card network", () => {
    expect(panel).toMatch(/Synthetic data, sandbox only/);
    expect(panel).toMatch(/Guided demo, scripted reply/);
    expect(panel).toMatch(/data-testid="guided-demo-card-network">Simulated card network</);
  });

  it("shows the exact fixed prompts the step buttons send (step 1 is the judge-path request)", () => {
    expect(GUIDED_PROMPTS[1]).toBe("20 ergonomic chairs under $6,000 by 30 January");
    for (const n of [1, 6]) {
      expect(decode(panel.match(new RegExp(`data-testid="guided-demo-prompt-${n}">([^<]+)<`))?.[1] ?? "")).toBe(GUIDED_PROMPTS[n]);
      expect(panel).toMatch(new RegExp(`data-testid="guided-demo-run-${n}"`));
    }
  });

  it("keeps the shell's synthetic banner and the five-persona switch", () => {
    expect(html).toMatch(/data-testid="synthetic-data-banner"[^>]*>SANDBOX, no real money · Synthetic data</);
    const select = html.match(/<select id="persona-switch"[\s\S]*?<\/select>/)?.[0] ?? "";
    expect([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])).toEqual(PERSONAS);
  });
});

type Call = { path: string; method: string; body: unknown };

function fakePage() {
  const listeners: Record<string, () => void> = {};
  const select = { value: "requester", addEventListener: (t: string, f: () => void) => void (listeners[t] = f) };
  const current = { textContent: "", dataset: {} as Record<string, string> };
  const line = { textContent: "" };
  const els: Record<string, unknown> = { '[data-testid="persona-switch"]': select, '[data-testid="persona-current"]': current, '[data-testid="persona-session"]': line };
  const doc = { querySelector: (q: string) => els[q] ?? null };
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const change = (value: string) => { select.value = value; listeners.change?.(); };
  return { doc, storage, select, current, line, change, store };
}

const view = (persona: string, run = "run_a") => ({ persona, display_name: `${persona} (synthetic)`, demo_run: run });
const res = (status: number, body?: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function api(handler: (c: Call) => ReturnType<typeof res> | Promise<ReturnType<typeof res>>) {
  const calls: Call[] = [];
  const fn = async (path: string, init: { method?: string; body?: string } = {}) => {
    const call = { path, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return handler(call);
  };
  return { fn, calls };
}

describe("persona switch on the authority's signed session", () => {
  it("cold start with no session: asks the authority to sign the requester, then shows it as signed", async () => {
    const p = fakePage();
    const a = api((c) => (c.method === "GET" ? res(401) : res(200, view((c.body as { persona: string }).persona))));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    expect(a.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/session", "POST /api/session"]);
    expect(a.calls[1]!.body).toEqual({ persona: "requester" });
    expect(p.current).toMatchObject({ textContent: "requester", dataset: { session: "signed" } });
    expect(p.line.textContent).toMatch(/signed by the authority for requester \(synthetic\)/);
  });

  it("reads an existing signed session (the persona comes from the authority, not storage)", async () => {
    const p = fakePage();
    p.store.set("spendwrit.persona", "owner");
    const a = api(() => res(200, view("manager")));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    expect(a.calls).toHaveLength(1);
    expect(p.select.value).toBe("manager");
    expect(p.current.textContent).toBe("manager");
  });

  it("switching posts only the persona name and shows what the authority signed", async () => {
    const p = fakePage();
    const a = api((c) => (c.method === "GET" ? res(200, view("requester")) : res(200, view("manager"))));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    p.change("manager");
    await sw.set("manager");
    const posts = a.calls.filter((c) => c.method === "POST");
    expect(posts.every((c) => c.path === "/api/session" && JSON.stringify(c.body) === '{"persona":"manager"}')).toBe(true);
    expect(p.current).toMatchObject({ textContent: "manager", dataset: { session: "signed" } });
  });

  it("authority not connected (503): still shows the chosen persona, labelled unsigned", async () => {
    const p = fakePage();
    const a = api(() => res(503));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    p.change("manager");
    expect(p.current.textContent).toBe("manager");
    await sw.set("manager");
    expect(p.current).toMatchObject({ textContent: "manager", dataset: { session: "unsigned" } });
    expect(p.line.textContent).toMatch(/unsigned\. The authority is not connected/);
  });

  it("a slow earlier answer never overwrites a later switch", async () => {
    const p = fakePage();
    let release: (v: ReturnType<typeof res>) => void = () => {};
    const a = api((c) => {
      if (c.method === "GET") return res(200, view("requester"));
      if ((c.body as { persona: string }).persona === "receiver") return new Promise((ok) => (release = ok));
      return res(200, view("manager"));
    });
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    const slow = sw.set("receiver");
    await sw.set("manager");
    release(res(200, view("receiver")));
    await slow;
    expect(p.current.textContent).toBe("manager");
  });

  it("Reset demo posts /api/session/reset and ends as the requester", async () => {
    const p = fakePage();
    const a = api((c) => {
      if (c.method === "GET") return res(200, view("manager"));
      if (c.path === "/api/session/reset") return res(200, view("manager", "run_b"));
      return res(200, view("requester", "run_b"));
    });
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    const after = await sw.reset();
    expect(a.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/session", "POST /api/session/reset", "POST /api/session"]);
    expect(after).toMatchObject({ persona: "requester", demo_run: "run_b" });
    expect(p.current.textContent).toBe("requester");
  });
});
