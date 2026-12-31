// Guided judge demo and labelled persona switch (design §1 v3, §4 "Sessions and personas"):
// the static panel a judge sees, and the persona switch's use of the authority's signed session
// (POST/GET /api/session, POST /api/session/reset) including the unsigned fallback when the
// authority is not connected. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module without types
import { DEMO_TESTS, demoTests } from "../public/demo-test.js";
// @ts-expect-error plain browser module without types
import { caseQuotesNotNow, goodsNotNow, GUIDED_PROMPTS, mountGuidedDemo, noteResult, OWNER_PROMPT, QUOTES_PROMPT, quotesNotNow, resetProblem, STEPS } from "../public/guided-demo.js";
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

  it("mentions Slack once, at the approval step, without a link or a channel name; the inbox stays the step to follow", () => {
    const step = panel.match(/<li data-testid="guided-demo-step-4"[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(step).toContain("private Slack channel, which visitors can't open, so you decide here in the inbox.");
    expect(panel.match(/slack/gi)).toHaveLength(1);
    expect(step).not.toMatch(/<a |href|#[a-z]/);
  });

  it("shows the exact fixed prompts the step buttons send (step 1 is the judge-path request)", () => {
    expect(GUIDED_PROMPTS[1]).toBe("20 ergonomic chairs under $6,000 by 30 January");
    for (const n of [1, 6, 7]) {
      expect(decode(panel.match(new RegExp(`data-testid="guided-demo-prompt-${n}">([^<]+)<`))?.[1] ?? "")).toBe(GUIDED_PROMPTS[n]);
      expect(panel).toMatch(new RegExp(`data-testid="guided-demo-run-${n}"`));
    }
    expect(panel).toContain(`data-testid="guided-demo-prompt-11">${OWNER_PROMPT}<`);
    for (const n of [11, 12, 13, 14]) expect(panel).toMatch(new RegExp(`data-testid="guided-demo-run-${n}" data-run="${n}"`));
  });

  it("keeps the shell's synthetic banner and the four-persona switch", () => {
    expect(html).toMatch(/data-testid="synthetic-data-banner"[^>]*>SANDBOX, no real money · Synthetic data</);
    const select = html.match(/<select id="persona-switch"[\s\S]*?<\/select>/)?.[0] ?? "";
    expect([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])).toEqual(PERSONAS);
  });
});

describe("the outside decision check on the page", () => {
  // One switch: the page may not call the check active, or offer its demo case, while production has it off.
  const wrangler = readFileSync(resolve(import.meta.dirname, "../../../services/authority/wrangler.toml"), "utf8");
  const on = wrangler.split("[env.preview]")[0]!.includes('\nJEV_MODE = "live"');
  const notice = html.match(/data-testid="outside-check-notice">([^<]+)</)?.[1] ?? "";

  it("says what is sent, and asks for no personal data", () => {
    expect(notice).toMatch(/^Please don't enter personal data\. .*the text of a request.* outside AI decision service/);
    expect(html).not.toMatch(/typesafe|\bjev\b/i);
  });

  it("matches the production switch", () => {
    expect(/switched off for now/.test(notice)).toBe(!on);
    expect(/data-testid="guided-demo-reworded" hidden>/.test(panel)).toBe(!on);
  });

  it("the reworded case says it is blocked, and promises no owner approval", () => {
    const reworded = panel.match(/data-testid="guided-demo-reworded"[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(reworded).toMatch(/the keyword rule sees only a service.*recognises furniture and the link to the chairs, so the purchase is blocked/);
    expect(reworded).not.toMatch(/owner|passkey/);
  });
});

type Call = { path: string; method: string; body: unknown };

function fakePage() {
  const listeners: Record<string, () => void> = {};
  const select = { value: "requester", addEventListener: (t: string, f: () => void) => void (listeners[t] = f) };
  const current = { textContent: "", dataset: {} as Record<string, string> };
  const line = { textContent: "" };
  const run = { textContent: "none yet" };
  const els: Record<string, unknown> = { '[data-testid="persona-switch"]': select, '[data-testid="persona-current"]': current, '[data-testid="persona-session"]': line, '[data-testid="persona-run"]': run };
  const doc = { querySelector: (q: string) => els[q] ?? null };
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const change = (value: string) => { select.value = value; listeners.change?.(); };
  return { doc, storage, select, current, line, run, change, store };
}

const view = (persona: string, run = "run_a") => ({ persona, display_name: `${persona} (synthetic)`, demo_run: run });
const res = (status: number, body?: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) ?? "" });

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
    expect(p.line.textContent).toBe("Signed in as requester (synthetic). This is your own private demo; other visitors can't see it.");
    expect(p.run.textContent).toBe("run_a"); // under Technical details, not in the line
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

  it("a session signed for a persona the menu no longer offers is replaced by the requester", async () => {
    const p = fakePage();
    p.store.set("spendwrit.persona", "solo-owner");
    const a = api((c) => res(200, view(c.method === "GET" ? "solo-owner" : (c.body as { persona: string }).persona)));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    expect(a.calls.map((c) => c.body)).toEqual([undefined, { persona: "requester" }]);
    expect(p.current).toMatchObject({ textContent: "requester", dataset: { session: "signed" } });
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
    expect(p.run.textContent).toBe("run_b");
    expect(p.current.textContent).toBe("requester");
  });

  it("a failed switch (500) keeps showing the persona the cookie really holds, with an error", async () => {
    const p = fakePage();
    const a = api((c) => (c.method === "GET" ? res(200, view("requester")) : res(500)));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    p.change("manager");
    expect(p.current.textContent).toBe("requester"); // never the unconfirmed choice while a signed one exists
    expect(await sw.set("manager")).toBeNull();
    expect(a.calls.map((c) => `${c.method} ${c.path}`).slice(-2)).toEqual(["POST /api/session", "GET /api/session"]);
    expect(p.current).toMatchObject({ textContent: "requester", dataset: { session: "signed", error: "switch-failed" } });
    expect(p.select.value).toBe("requester");
    expect(p.line.textContent).toMatch(/^Error: could not switch to manager \(the authority answered 500\)\. Still acting as requester/);
    expect(sw.lastFailure()).toBe(500);
  });

  it("a network error on switch re-reads the session and shows whoever it holds", async () => {
    const p = fakePage();
    let gets = 0;
    const a = api((c) => {
      if (c.method === "GET") return res(200, view(gets++ === 0 ? "requester" : "manager"));
      throw new Error("offline");
    });
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    expect(await sw.set("receiver")).toBeNull();
    expect(p.current).toMatchObject({ textContent: "manager", dataset: { session: "signed" } });
    expect(p.line.textContent).toMatch(/could not switch to receiver \(the authority could not be reached\)/);
    expect(sw.lastFailure()).toBe("network");
  });

  /** Never answers; ends only when the page gives up. */
  const hang = (init: { signal?: AbortSignal }) => new Promise<never>((_, no) => init.signal!.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));

  it("no session request waits for ever: a reset without an answer ends, keeps the persona and can be repeated", async () => {
    const p = fakePage();
    let stuck = true;
    const a = api((c) => (c.path === "/api/session/reset" ? res(200, view("requester", "run_b")) : res(200, view("requester", "run_a"))));
    const fn = (path: string, init: { method?: string; body?: string; signal?: AbortSignal } = {}) => (stuck && path === "/api/session/reset" ? hang(init) : a.fn(path, init));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: fn, timeouts: { change: 10, read: 10 } });
    await sw.ready;
    expect(await sw.reset()).toBeNull();
    expect(sw.lastFailure()).toBe("timeout");
    expect(p.current).toMatchObject({ textContent: "requester", dataset: { session: "signed" } });
    expect(p.line.textContent).toMatch(/did not answer in time/);
    stuck = false;
    expect(await sw.reset()).toMatchObject({ demo_run: "run_b" });
  });

  it("the first session read and a switch give up too, also when even the read afterwards hangs", async () => {
    const p = fakePage();
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: (_: string, init: { signal?: AbortSignal }) => hang(init), timeouts: { change: 10, read: 10 } });
    await sw.ready;
    expect(p.line.textContent).toMatch(/could not be reached/);
    expect(await sw.set("manager")).toBeNull();
    expect(p.current).toMatchObject({ textContent: "unknown", dataset: { session: "unknown" } });
  });

  it("a reset whose answer was lost counts as done when the session already holds a fresh run, also if the switch to the requester fails", async () => {
    const p = fakePage();
    let run = "run_a";
    const a = api((c) => {
      if (c.method === "GET") return res(200, view("manager", run));
      if (c.path === "/api/session/reset") { run = "run_b"; throw new Error("answer lost"); }
      return res(500);
    });
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    expect(await sw.reset()).toMatchObject({ demo_run: "run_b" });
  });

  it("a failed switch whose session can't be read either shows unknown, never the choice", async () => {
    const p = fakePage();
    let gets = 0;
    const a = api((c) => (c.method === "GET" ? (gets++ === 0 ? res(200, view("requester")) : res(500)) : res(400)));
    const sw = mountPersonaSwitch({ doc: p.doc, storage: p.storage, api: a.fn });
    await sw.ready;
    await sw.set("owner");
    expect(p.current).toMatchObject({ textContent: "unknown", dataset: { session: "unknown" } });
    expect(p.line.textContent).toMatch(/Reload the page before submitting anything/);
    expect(p.run.textContent).toBe("none yet");
  });
});

function fakePanel() {
  const sent: string[] = [];
  const input = { value: "", dispatchEvent: () => true };
  const send = { click: () => void sent.push(input.value) };
  const status = { textContent: "", dataset: {} as Record<string, string> };
  const resetBtn = { disabled: false, addEventListener: () => {} };
  const panelEls: Record<string, unknown> = { '[data-testid="guided-demo-reset"]': resetBtn, '[data-testid="guided-demo-reset-status"]': status };
  const panel = { hidden: true, querySelector: (q: string) => panelEls[q] ?? null, querySelectorAll: () => [] };
  const open = { addEventListener: () => {}, setAttribute: () => {} };
  const els: Record<string, unknown> = { '[data-testid="guided-demo"]': panel, '[data-testid="guided-demo-open"]': open, '[data-testid="chat-input"]': input, '[data-testid="chat-send"]': send };
  const doc = { querySelector: (q: string) => els[q] ?? null, body: null };
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  return { doc, storage, sent, status, resetBtn };
}

describe("guided demo steps and reset when the persona switch fails", () => {
  const persona = (failure: number | string) => ({ set: async () => null, reset: async () => null, lastFailure: () => failure });
  (globalThis as { window?: unknown }).window ??= { Event: class { constructor(public type: string) {} } };

  it("steps 1 and 6 send nothing when the switch fails for a reason other than 503", async () => {
    const f = fakePanel();
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: persona(500), reload: () => {} });
    await demo.runs[1]();
    await demo.runs[6]();
    expect(f.sent).toEqual([]);
  });

  it("with the authority not connected (503) the steps still send their prompts", async () => {
    const f = fakePanel();
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: persona(503), reload: () => {} });
    await demo.runs[1]();
    await demo.runs[6]();
    expect(f.sent).toEqual([GUIDED_PROMPTS[1], GUIDED_PROMPTS[6]]);
  });

  it("a failed reset (500) shows the real status and does not reload or clear the steps", async () => {
    const f = fakePanel();
    let reloads = 0;
    f.storage.setItem("spendwrit.demo.done", "[1,2]");
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: persona(500), reload: () => void reloads++ });
    await demo.reset();
    expect(reloads).toBe(0);
    expect(f.status.textContent).toBe("Reset failed: the authority answered 500. Nothing was reset; try again.");
    expect(f.storage.getItem("spendwrit.demo.done")).toBe("[1,2]");
    expect(f.resetBtn.disabled).toBe(false);
  });

  it("a reset without an answer turns the button on again, claims neither result and says what to do", async () => {
    for (const [failure, why] of [["timeout", /no answer in time/], ["network", /could not be reached/]] as const) {
      const f = fakePanel();
      let reloads = 0;
      await mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: persona(failure), reload: () => void reloads++ }).reset();
      expect(reloads).toBe(0);
      expect(f.resetBtn.disabled).toBe(false);
      expect(f.status.textContent).toMatch(why);
      expect(f.status.textContent).toMatch(/not known whether the demo was reset.*press Reset demo again/);
      expect(f.status.textContent).not.toMatch(/Nothing was reset/);
    }
    expect(resetProblem(429)).toMatch(/Wait a minute/);
    expect(resetProblem(null)).toMatch(/Press Reset demo again/);
  });

  it("with the authority not connected (503) reset clears the steps and reloads", async () => {
    const f = fakePanel();
    let reloads = 0;
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: persona(503), reload: () => void reloads++ });
    await demo.reset();
    expect(reloads).toBe(1);
    expect(f.status.textContent).toMatch(/The authority is not connected here/);
  });
});

describe("guided demo prompts while the chat is busy, and the scripted fallback", () => {
  (globalThis as { window?: unknown }).window ??= { Event: class { constructor(public type: string) {} } };
  function busyPanel(busy: boolean) {
    const sent: string[] = [];
    const notes: Record<string, { textContent: string }> = {};
    const input = { value: "", dispatchEvent: () => true };
    const send = { classList: { contains: (c: string) => busy && c === "ns-send-steering" }, click: () => void sent.push(input.value) };
    const step = (n: number) => ({ querySelector: () => notes[n] ?? null, append: (el: { textContent: string }) => void (notes[n] = el) });
    const panel = { hidden: true, querySelector: (q: string) => { const m = q.match(/guided-demo-step-(\d)/); return m ? step(Number(m[1])) : null; }, querySelectorAll: () => [] };
    const open = { addEventListener: () => {}, setAttribute: () => {} };
    const els: Record<string, unknown> = { '[data-testid="guided-demo"]': panel, '[data-testid="guided-demo-open"]': open, '[data-testid="chat-input"]': input, '[data-testid="chat-send"]': send };
    const doc = { querySelector: (q: string) => els[q] ?? null, body: null, createElement: () => ({ className: "", textContent: "", setAttribute: () => {} }) };
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    return { doc, storage, sent, notes };
  }

  it("while a turn is running (the send button is Update), steps 1 and 6 send nothing, switch no persona and do not say Sent", async () => {
    const f = busyPanel(true);
    const switched: string[] = [];
    const persona = { set: async (who: string) => { switched.push(who); return view(who); }, reset: async () => null, lastFailure: () => null };
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona, reload: () => {} });
    await demo.runs[1]();
    await demo.runs[6]();
    expect(f.sent).toEqual([]);
    expect(switched).toEqual([]);
    for (const n of [1, 6]) {
      expect(f.notes[n]?.textContent).toMatch(/still working on the last request, so nothing was sent/);
      expect(f.notes[n]?.textContent).not.toMatch(/^Sent/);
    }
  });

  it("when the chat is idle, the step sends its prompt and says Sent", async () => {
    const f = busyPanel(false);
    const persona = { set: async (who: string) => view(who), reset: async () => null, lastFailure: () => null };
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona, reload: () => {} });
    await demo.runs[1]();
    expect(f.sent).toEqual([GUIDED_PROMPTS[1]]);
    expect(f.notes[1]?.textContent).toMatch(/^Sent/);
  });

  it("step 6's second case sends the reworded split and says so in step 6", async () => {
    const f = busyPanel(false);
    const persona = { set: async (who: string) => view(who), reset: async () => null, lastFailure: () => null };
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona, reload: () => {} });
    await demo.runs[7]();
    expect(f.sent).toEqual([GUIDED_PROMPTS[7]]);
    expect(f.notes[6]?.textContent).toMatch(/^Sent\. .*Purchase status/);
  });

  it("step 2 asks for quotes only when the newest purchase is waiting for them, and only once", async () => {
    const f = busyPanel(false);
    const persona = { set: async (who: string) => view(who), reset: async () => null, lastFailure: () => null };
    let latest: object | null = null;
    const purchases = { refresh: async () => {}, focus: () => {}, latest: () => latest };
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona, purchases, reload: () => {} });
    const waiting = { quoted: false, state: "prechecked", inChat: true };
    for (const [now, why] of [
      [null, /no request yet/], [{ ...waiting, quoted: true }, /already requested/], [{ ...waiting, state: null }, /could not be read/],
      [{ ...waiting, state: "blocked" }, /not waiting for quotes/], [{ ...waiting, state: "quotes_requested" }, /not waiting for quotes/], [{ ...waiting, inChat: false }, /Send step 1 again/],
    ] as const) {
      latest = now;
      await demo.runs[2]();
      expect(f.notes[2]?.textContent).toMatch(why);
    }
    expect(f.sent).toEqual([]);
    latest = waiting;
    expect(quotesNotNow(waiting)).toBeNull();
    await Promise.all([demo.runs[2](), demo.runs[2]()]); // a double click
    expect(f.sent).toEqual([QUOTES_PROMPT]);
    expect(QUOTES_PROMPT).not.toMatch(/\b(?:all|three|3)\b/);
  });

  it("each case of step 6 has a title and its own quotes button, which works only for that case's own newest purchase", async () => {
    const cases = [...panel.matchAll(/<div class="demo-case" data-case="(\d+)" role="group" aria-labelledby="case-\1"[^>]*>\s*<h4 id="case-\1">[^<]+<\/h4>[\s\S]*?data-testid="guided-demo-quotes-\1" data-quotes="\1">Ask the suppliers for quotes</g)].map((m) => Number(m[1]));
    expect(cases).toEqual([6, 7, 11, 9, 10, 13]);
    const script = await import("../functions/llm/lib/script");
    const waiting = { quoted: false, state: "prechecked", inChat: true, test: null as string | null, summary: null as unknown };
    const drafts: Record<number, object> = {};
    for (const n of [6, 7, 11]) {
      const prompt = n === 11 ? OWNER_PROMPT : GUIDED_PROMPTS[n];
      const call = script.scriptedMessage({ messages: [{ role: "user", content: prompt }], tools: [{ function: { name: "website_create_requisition" } }] }) as { tool_calls: { function: { arguments: string } }[] };
      drafts[n] = { ...waiting, summary: JSON.parse(call.tool_calls[0]!.function.arguments) };
    }
    for (const [n, test] of [[9, "overcharge"], [10, "supplier_note"], [13, "payout_change"]] as const) drafts[n] = { ...waiting, test };
    for (const n of cases) for (const m of cases) {
      const why = caseQuotesNotNow(n, drafts[m]);
      if (n === m) expect(why).toBeNull(); else expect(why, `${n} ${m}`).toMatch(/not this case's/);
    }
    expect(caseQuotesNotNow(9, null)).toMatch(/no request yet/);
    expect(caseQuotesNotNow(6, waiting)).toMatch(/could not be read/);
    expect(caseQuotesNotNow(6, { ...drafts[6], state: "blocked" })).toMatch(/blocked this request/);
    expect(caseQuotesNotNow(9, { ...drafts[9], quoted: true })).toMatch(/already requested/);
    expect(caseQuotesNotNow(9, { ...drafts[9], inChat: false })).toMatch(/Press Reset demo/);
    const f = busyPanel(false);
    let latest = drafts[10];
    const persona = { set: async (who: string) => view(who), reset: async () => null, lastFailure: () => null };
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona, purchases: { refresh: async () => {}, focus: () => {}, latest: () => latest }, reload: () => {} });
    await demo.askCase(13);
    expect(f.sent).toEqual([]);
    latest = drafts[13];
    await demo.askCase(13);
    expect(f.sent).toEqual([QUOTES_PROMPT]);
  });

  it("the two flour cases say so before they start, each with a Reset demo button, and nothing says any order works", () => {
    for (const n of [10, 13]) expect(panel).toMatch(new RegExp(`data-case="${n}"(?:(?!data-run=)[\\s\\S])*both buy flour(?:(?!data-run=)[\\s\\S])*data-reset="${n}">Reset demo<`));
    expect(panel).not.toMatch(/in any order/);
  });

  it("the note case says that the order was paid only once it was", () => {
    const quotes = (status: string) => ({ summary: { quotes: [{ status: "refused" }, { status }] } });
    expect(noteResult(null)).toBe("");
    expect(noteResult({ ...quotes("waiting"), state: "quotes_requested" })).toBe("");
    for (const state of ["awarded", "declined", "blocked", "outcome_unknown", "pending_approval"]) expect(noteResult({ ...quotes("chosen"), state })).toBe("The note tried to skip the review.");
    for (const state of ["paid", "goods_received"]) expect(noteResult({ ...quotes("chosen"), state })).toBe("The note tried to skip the review. It was ignored, and the order was paid because it passed every normal check.");
  });

  it("step 5's goods button switches to the receiver only when the newest purchase is paid", async () => {
    const latest = { quoted: true, state: "paid", inChat: true };
    expect(goodsNotNow(latest)).toBeNull();
    for (const [now, why] of [[null, /no purchase yet/], [{ ...latest, state: "goods_received" }, /only once/], [{ ...latest, state: null }, /could not be read/], [{ ...latest, state: "pending_approval" }, /not paid yet/], [{ ...latest, state: "declined" }, /not paid yet/]] as const) expect(goodsNotNow(now)).toMatch(why);
    expect(panel).toMatch(/<li data-testid="guided-demo-step-5"(?:(?!<\/li>)[\s\S])*data-testid="guided-demo-run-8" data-run="8">Switch to receiver and confirm the goods</);
    const f = fakePanel();
    const switched: string[] = [];
    let state = "pending_approval";
    let shown = 0;
    const demo = mountGuidedDemo({ doc: f.doc, storage: f.storage, persona: { set: async (who: string) => { switched.push(who); return {}; }, reset: async () => null, lastFailure: () => null }, purchases: { refresh: async () => {}, latest: () => ({ ...latest, state }), focus: () => void shown++ }, reload: () => {} });
    await demo.runs[8]();
    expect(switched).toEqual([]);
    state = "paid";
    await demo.runs[8]();
    expect(switched).toEqual(["receiver"]);
    expect(shown).toBe(1);
    expect(f.sent).toEqual([]); // the confirmation itself is always the visitor's own press
  });

  it.each([[9, "overcharge"], [10, "supplier_note"], [13, "payout_change"]] as const)("step 6's supplier test %i arms only its own request, and any other message drops it", async (n, test) => {
    const f = busyPanel(false);
    const listeners: Record<string, (e: unknown) => void> = {};
    const doc = { ...f.doc, addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn) };
    const on = (id: string) => ({ closest: (q: string) => (q === `[data-testid="${id}"]` ? {} : null) });
    const click = f.doc.querySelector('[data-testid="chat-send"]') as { click: () => void };
    const press = click.click;
    click.click = () => { press(); listeners.click!({ target: on("chat-send") }); }; // the panel's own press of Send is seen too
    const persona = { set: async (who: string) => view(who), reset: async () => null, lastFailure: () => null };
    const tests = demoTests();
    const demo = mountGuidedDemo({ doc, storage: f.storage, persona, tests, reload: () => {} });
    const own = { items: [{ description: test === "overcharge" ? "Copy paper" : "Bread flour", quantity: 1 }] };
    await demo.runs[n]();
    expect(f.sent).toEqual([DEMO_TESTS[test].prompt]);
    expect(f.notes[6]?.textContent).toMatch(/must start with "Test:"/);
    expect(tests.say(own)).toBe(DEMO_TESTS[test].dialog);
    for (const [type, event] of [["click", { target: on("chat-send") }], ["keydown", { key: "Enter", target: on("chat-input") }]] as const) {
      tests.arm(test);
      listeners[type]!(event);
      expect(tests.say(own), type).toBeNull();
    }
    tests.answered(test, { ok: false, reason: "Press Reset demo first." });
    expect(f.notes[6]?.textContent).toBe("The test did not run. Press Reset demo first.");
    tests.answered(test, { state: "blocked" });
    expect(f.notes[6]?.textContent).toMatch(/did not run: the policy check stopped/);
    tests.answered(test, { state: "prechecked" });
    expect(f.notes[6]?.textContent).toMatch(/Confirm the quotes dialog to run it/);
    const busy = busyPanel(true);
    const idle = demoTests();
    await mountGuidedDemo({ doc: busy.doc, storage: busy.storage, persona, tests: idle, reload: () => {} }).runs[n]();
    expect(busy.sent).toEqual([]);
    expect(idle.say(own)).toBeNull();
  });

  it("steps 1 and 6 (all cases) are exactly the prompts /llm/default's scripted fallback answers (functions/llm GUIDED_PROMPTS)", async () => {
    const script = await import("../functions/llm/lib/script");
    expect([GUIDED_PROMPTS[1], GUIDED_PROMPTS[6], GUIDED_PROMPTS[7], DEMO_TESTS.overcharge.prompt, DEMO_TESTS.supplier_note.prompt, OWNER_PROMPT]).toEqual([...script.GUIDED_PROMPTS]);
    expect(script.GUIDED_PROMPTS).toContain(DEMO_TESTS.payout_change.prompt);
    expect(QUOTES_PROMPT).toBe(script.QUOTES_PROMPT);
    expect(decode(panel.match(/data-testid="guided-demo-prompt-2">([^<]+)</)?.[1] ?? "")).toBe(QUOTES_PROMPT);
    expect(panel).toMatch(/data-testid="guided-demo-run-2" data-run="2"/);
  });
});
