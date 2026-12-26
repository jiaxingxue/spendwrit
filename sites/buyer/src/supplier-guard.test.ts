// The fixed checks around supplier questions (src/consent/supplier-guard.js) and the date every
// agent is told (public/assistant.js). Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain browser module without types
import { amountsIn, guardSuppliers, questionProblems, unreadCatalogue } from "./consent/supplier-guard.js";
// @ts-expect-error plain browser module without types
import { addToday, todayText } from "../public/assistant.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const A = { label: "Supplier A (office furniture, synthetic)", host: "spendwrit-supplier-a.pages.dev" };
const problems = (q: string, known?: Set<number>): string[] => questionProblems(q, A, known);

describe("questions a supplier may get", () => {
  it.each([
    "Does your ergonomic chair have lumbar support?",
    "Supplier A: which ergonomic chairs do you have with lumbar support, and what is the list price per unit?",
    "Can you deliver 20 ergonomic chairs by 30 January 2027?",
    "Do you sell 27-inch monitors with 16 GB laptops, 25 kg flour sacks or 1400 mm desks?",
    "Is the warranty up to 5 years? Is it ISO 9001 or 1080p?",
    "Do you have a volume discount for 20 units or more?",
  ])("lets through: %s", (q) => expect(problems(q)).toEqual([]));

  it.each([
    ["20 chairs with a total budget cap of $5,999", "an amount of money"],
    ["Chairs for USD 6000 in total?", "an amount of money"],
    ["Chairs for 6,000 US dollars?", "an amount of money"],
    ["Chairs for six thousand dollars?", "an amount of money"],
    ["Chairs for 6k USD?", "an amount of money"],
    ["Can you do 20 chairs under 6,000?", "an amount of money"],
    ["20 chairs, max 5999", "an amount of money"],
    ["Chairs for $\u200b6,000?", "an amount of money"],
    ["Chairs for ＄６０００?", "an amount of money"],
    ["What fits our budget?", "the budget"],
    ["What is the most we can pay?", "the budget"],
    ["Is it within the spending limit?", "the budget"],
    ["Can you beat Supplier B?", "another supplier"],
    ["Which of Suppliers A, B and C is best?", "another supplier"],
    ["Another supplier offered less, can you match it?", "another supplier"],
    ["Is it cheaper than spendwrit-supplier-c?", "another supplier"],
    ["Quote for req_3q2-7wEXAMPLEab please", "an internal ID"],
    ["About 3f2b8c1e-5d4a-4b6f-9a7e-0c1d2e3f4a5b: is it in stock?", "an internal ID"],
    ["Our requisition ID is 12", "an internal ID"],
  ])("refuses: %s", (q, why) => expect(problems(q)).toContain(why));

  it("refuses an amount the visitor named even as a bare number, but not the quantity", () => {
    const known = amountsIn("20 ergonomic chairs under $6,000 by 30 January, or 7k USD");
    expect([...known]).toEqual([6000, 7000]);
    expect(problems("20 chairs, 6000 all in?", known)).toEqual(["an amount of money"]);
    expect(problems("20 chairs by 30 January?", known)).toEqual([]);
  });
});

function fakeEngine(read: "items" | "refused" | "failed" | "none") {
  const base = "https://spendwrit-supplier-a.pages.dev";
  const asked: string[] = [];
  const entry = { name: "get_catalogue", base };
  const results = {
    items: { status: "succeeded", result: { items: [{ sku: "A-1" }] } },
    refused: { status: "succeeded", result: { ok: false, status: 404 } },
    failed: { status: "unknown", error: "HTTP 503" },
    none: null,
  };
  const engine: Any = {
    actions: { execute: async () => [results[read]] },
    runTurn: async () => ({ text: "" }),
    requestConsent: async (info: Any) => { asked.push(info.requestText); return "allow"; },
    resolveRemote: async () => session,
    trace: { note: vi.fn() },
  };
  const session: Any = {
    base,
    invoke: async () => {
      if (results[read]) await engine.actions.execute([{ entry, args: {} }]);
      return { result: { text: "The AeroFlex costs $389.", presentation: { components: [] } }, slyData: {} };
    },
  };
  return { engine, session, asked };
}
const card = (requestText: string, kind = "network") => ({ kind, peerLabel: A.label, peerOrigin: A.host, requestText });

describe("guardSuppliers", () => {
  it("refuses before the consent card, says why without repeating it, and lets the clean retry ask", async () => {
    const { engine, asked } = fakeEngine("items");
    guardSuppliers(engine);
    const refused = await engine.requestConsent(card("Chairs? Our budget cap is $5,999.")).catch((e: Error) => e.message);
    expect(refused).toMatch(/^Question not sent: it contains an amount of money and the budget\./);
    expect(refused).not.toContain("5,999");
    expect(asked).toEqual([]);
    expect(await engine.requestConsent(card("Do your chairs have lumbar support?"))).toBe("allow");
    expect(asked).toEqual(["Do your chairs have lumbar support?"]);
  });

  it("remembers amounts from the visitor's message and the requisition", async () => {
    const { engine } = fakeEngine("items");
    guardSuppliers(engine);
    await engine.runTurn("20 chairs under $6,000");
    await engine.actions.execute([{ entry: { name: "create_requisition" }, args: { budget_cap: { amount_minor: 599900, currency: "USD" } } }]);
    for (const n of ["6000", "5,999", "599900"]) await expect(engine.requestConsent(card(`20 chairs, ${n}?`)), n).rejects.toThrow("Question not sent");
  });

  it("leaves consent for the site's MCP tools alone", async () => {
    const { engine } = fakeEngine("items");
    guardSuppliers(engine);
    expect(await engine.requestConsent(card("budget $5", "mcp"))).toBe("allow");
  });

  it("passes on the answer of a supplier whose catalogue was read", async () => {
    const { engine } = fakeEngine("items");
    guardSuppliers(engine);
    expect((await (await engine.resolveRemote()).invoke()).result.text).toBe("The AeroFlex costs $389.");
  });

  it.each(["refused", "failed", "none"] as const)("replaces the answer when the catalogue read was: %s", async (read) => {
    const { engine } = fakeEngine(read);
    guardSuppliers(engine);
    await engine.requestConsent(card("Lumbar support?"));
    const { result } = await (await engine.resolveRemote()).invoke();
    expect(result).toEqual({ text: unreadCatalogue(A.label), presentation: null });
    expect(result.text).not.toMatch(/AeroFlex|\d/);
  });

  it("needs a read in each call, and wraps a cached session once", async () => {
    const { engine, session } = fakeEngine("items");
    const onSession = vi.fn();
    guardSuppliers(engine, { onSession });
    const first = await engine.resolveRemote();
    await first.invoke();
    const { invoke } = first;
    expect((await engine.resolveRemote()).invoke).toBe(invoke);
    expect(onSession).toHaveBeenCalledExactlyOnceWith(session);
    engine.actions.execute = async () => [];
    expect((await first.invoke()).result.text).toMatch(/could not be read/);
  });

  it("is put on the engine by the Buyer Desk page, statically imported", () => {
    const site = readFileSync(resolve(import.meta.dirname, "../public/site.js"), "utf8");
    expect(site).toMatch(/^import \{ guardSuppliers \} from "\.\/consent\/supplier-guard\.js";$/m);
    expect(site).toMatch(/const engine = await startAssistant\(\);[\s\S]*if \(engine\) guardSuppliers\(engine/);
  });
});

describe("today's date", () => {
  it("is the visitor's own calendar day, added to agents with instructions at each call", () => {
    let now = new Date(2026, 11, 31, 23, 59);
    const specs: Any = { front: { instructions: "Help.\n" }, tool: { toolbox: "x" } };
    const network: Any = { getAgentSpec: (n: string) => specs[n] ?? null };
    addToday(network, () => now);
    expect(network.getAgentSpec("front").instructions).toMatch(/^Help\.\n\nToday's date is Thursday,? 31 December 2026 \(2026-12-31\)\.$/);
    now = new Date(2027, 0, 1, 0, 1);
    expect(network.getAgentSpec("front").instructions).toContain("(2027-01-01)");
    expect(specs.front.instructions).toBe("Help.\n");
    expect(network.getAgentSpec("tool")).toBe(specs.tool);
    expect(network.getAgentSpec("gone")).toBeNull();
    expect(todayText(now)).toContain("1 January 2027");
  });
});
