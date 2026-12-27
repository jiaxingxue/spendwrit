// The fixed checks around supplier questions (src/consent/supplier-guard.js) and the date every
// agent is told (public/assistant.js). Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain browser module without types
import { amountsIn, guardSuppliers, offCatalogue, questionProblems, unreadCatalogue, wrongAnswer } from "./consent/supplier-guard.js";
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
    "Is the desk height adjustable within 1200 mm, and is it under 1,600 mm wide?",
    "Does it hold up to 1,000 lb and last up to 10,000 cycles?",
    "Do you have budget-friendly ergonomic chairs, or a budget model?",
    "What is the maximum we can order per month?",
    "Do you have other offers or bulk discounts?",
    "Is it cheaper than your mesh model?",
    "Does the ErgoLine 220 (A-CHAIR-ERGO-220) have lumbar support?",
    "Do you sell 4K screens, and does the monitor support 4K resolution?",
    "Is the ClearView 27-inch monitor 4K, or does the screen support 1920 x 1080?",
    "Does the chair recline up to 135 degrees, and is the fabric up to 100% recycled?",
    "Is your company a small business?",
    "Can it be delivered in 2027, or within 2027?",
    "Do you offer 2027 models, and does the warranty run up to 2030?",
    "Can you deliver 200 total?",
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
    ["We have 6000 to spend on 20 chairs", "an amount of money"],
    ["20 chairs for 5999?", "an amount of money"],
    ["We have 6k to work with", "an amount of money"],
    ["We have 6 000 total", "an amount of money"],
    ["We have 6\u00a0000 total", "an amount of money"],
    ["We have 6.000 total", "an amount of money"],
    ["We have 6'000 total", "an amount of money"],
    ["We have six thousand", "an amount of money"],
    ["Can you do it for under six grand?", "an amount of money"],
    ["Can you go below 300 per chair?", "an amount of money"],
    ["At most 300 for one", "an amount of money"],
    ["Can you beat 279.00?", "an amount of money"],
    ["We were quoted 279 each", "an amount of money"],
    ["We have 6\u034f000", "an amount of money"],
    ["We have \u0666\u0660\u0660\u0660", "an amount of money"],
    ["What fits our budget?", "the budget"],
    ["Our ceiling is fixed", "the budget"],
    ["Is it better than B's chair?", "another supplier"],
    ["Vendor B quoted less", "another supplier"],
    ["The other company was cheaper", "another supplier"],
    ["It is for REQ-12345678", "an internal ID"],
    ["What is the most we can pay?", "the budget"],
    ["Is it within the spending limit?", "the budget"],
    ["Can you beat Supplier B?", "another supplier"],
    ["Which of Suppliers A, B and C is best?", "another supplier"],
    ["Another supplier offered less, can you match it?", "another supplier"],
    ["Is it cheaper than spendwrit-supplier-c?", "another supplier"],
    ["Quote for req_3q2-7wEXAMPLEab please", "an internal ID"],
    ["About 3f2b8c1e-5d4a-4b6f-9a7e-0c1d2e3f4a5b: is it in stock?", "an internal ID"],
    ["Our requisition ID is 12", "an internal ID"],
    ["We have 4k to spend on screens", "an amount of money"],
    ["Can you do them for under 2030?", "an amount of money"],
    ["We have 2030 to spend on chairs", "an amount of money"],
    ["Can you do 20 chairs for Just 5000?", "an amount of money"],
    ["Can you work with 3 x 2500?", "an amount of money"],
    ["Is Company A cheaper, or Company B?", "another supplier"],
  ])("refuses: %s", (q, why) => expect(problems(q)).toContain(why));

  it("sees Company A in a question to Supplier B, in any case", () => {
    const toB = (q: string): string[] => questionProblems(q, { label: "Supplier B", host: "spendwrit-supplier-b.pages.dev" });
    for (const q of ["Is Company A cheaper?", "Does company A sell it for less?", "Can you beat company a on price?"]) expect(toB(q), q).toEqual(["another supplier"]);
    expect(toB("Is your company a small business?")).toEqual([]);
  });

  it("refuses an amount the visitor named even as a bare number, but not the quantity", () => {
    const known = amountsIn("20 ergonomic chairs under $6,000 by 30 January, or 7k USD");
    expect([...known]).toEqual([6000, 7000]);
    expect([...amountsIn("the most I will spend is 750, by 30 January 2027, desks 1400 mm wide")]).toEqual([750]);
    expect(problems("20 chairs, 6000 all in?", known)).toEqual(["an amount of money"]);
    expect(problems("20 chairs by 30 January?", known)).toEqual([]);
    expect([...amountsIn("750")]).toEqual([750]);
    expect([...amountsIn("I have 2030 to spend on 300 for each")]).toEqual([2030, 300]);
  });

  it("does not take a model number or a quantity from the visitor for an amount", () => {
    const known = amountsIn("I want the ErgoLine 220, and we have 200 new staff. 200 ergonomic chairs, 4K screens.");
    expect([...known]).toEqual([]);
    for (const q of ["Does the ErgoLine 220 have lumbar support?", "Can you deliver 200 ergonomic chairs?"]) expect(problems(q, known)).toEqual([]);
    for (const q of ["Will 5999 buy chairs?", "Would 6000 cover twenty chairs?", "Can 750 get us chairs?", "750 nice chairs?"]) expect(problems(q, new Set([5999, 6000, 750])), q).toEqual(["an amount of money"]);
    expect([...amountsIn("6000 buys chairs for the team")]).toEqual([6000]);
    expect(problems("Is 2030 enough?", amountsIn("I have 2030 to spend"))).toEqual(["an amount of money"]);
    expect(problems("Is the ErgoLine 750 in stock?", amountsIn("at most 750"))).toEqual(["an amount of money"]);
  });
});

const INVENTED = { cruse: 1, text: "The AeroFlex costs $389.", presentation: { components: [] }, protocol: { Response: "AeroFlex at $389" }, unrenderedProposals: ["AeroFlex $389"], source: { agent: "storefront" } };
function fakeEngine(read: "items" | "refused" | "failed" | "none", result: Any = INVENTED) {
  const base = "https://spendwrit-supplier-a.pages.dev";
  const asked: string[] = [];
  const entry = { name: "get_catalogue", base };
  const results = {
    items: { status: "succeeded", result: { items: [{ sku: "A-CHAIR-1", unit_amount: { amount_minor: 38900 } }], volume_rules: [{ min_quantity: 20, discount_bp: 400 }] } },
    refused: { status: "succeeded", result: { ok: false, status: 404 } },
    failed: { status: "unknown", error: "HTTP 503" },
    none: null,
  };
  const engine: Any = {
    actions: { execute: async () => [results[read]] },
    streamTurn: () => ({ steer: () => true }),
    runTurn: async () => ({ text: "" }),
    requestConsent: async (info: Any) => { asked.push(info.requestText); return "allow"; },
    resolveRemote: async () => session,
    trace: { note: vi.fn() },
  };
  const session: Any = {
    base,
    invoke: async () => {
      if (results[read]) await engine.actions.execute([{ entry, args: {} }]);
      return { result, slyData: {} };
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
    expect((await (await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke()).result.text).toBe("The AeroFlex costs $389.");
  });

  it.each(["refused", "failed", "none"] as const)("replaces the answer when the catalogue read was: %s", async (read) => {
    const { engine } = fakeEngine(read);
    guardSuppliers(engine);
    await engine.requestConsent(card("Lumbar support?"));
    const { result } = await (await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke();
    expect(result).toEqual({ cruse: 1, text: unreadCatalogue(A.label), presentation: null, source: { agent: "storefront" } });
    expect(result.text).not.toMatch(/AeroFlex|\d/);
    const error = { refused: "get_catalogue: 404", failed: "get_catalogue: HTTP 503", none: null }[read];
    if (error) expect(engine.trace.note).toHaveBeenCalledWith("supplier_failed", { peerOrigin: A.host, error });
  });

  it("leaves out an answer that names an SKU or price its catalogue does not have, in any field", async () => {
    for (const bad of [{ text: "The A-MESH-9 has it." }, { text: "It costs $410." }, { text: "Yes.", protocol: { Response: "It costs $410." } }]) {
      const { engine } = fakeEngine("items", bad);
      guardSuppliers(engine);
      await engine.requestConsent(card("Lumbar support?"));
      expect((await (await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke()).result.text).toBe(wrongAnswer(A.label));
    }
    const catalogue = { items: [{ sku: "A-CHAIR-1", unit_amount: { amount_minor: 24900 } }], volume_rules: [{ discount_bp: 400 }] };
    expect(offCatalogue("A-CHAIR-1 is $249.00, or $239.04 each from 20: $4,780.80, saving $9.96 each.", catalogue)).toBe(false);
  });

  it("finds an SKU on a new line, and a price that is only a multiple of a catalogue price", () => {
    const catalogue = { items: [{ sku: "C-CHAIR-1", unit_amount: { amount_minor: 27100 } }, { sku: "C-FLOUR-1", unit_amount: { amount_minor: 4500 } }], volume_rules: [{ min_quantity: 20, discount_bp: 200 }] };
    const off = (text: string, question = "") => offCatalogue(JSON.stringify({ text }), catalogue, question);
    for (const bad of ["We have:\nC-MESH-900 mesh chair", "Options:\n\nC-CHAIR-1 and\tC-DESK-PRO", "C-CHAIR-1 costs $279.00 each", "It is $189 each.", "10 of them at $450 each", "It is $900.", "5 for $1,327.90"]) expect(off(bad), bad).toBe(true);
    for (const good of ["We have:\n- C-CHAIR-1: $271.00 each\n- C-FLOUR-1: $45", "10 sacks cost $450.", "20 chairs: $5,311.60 in total, or $265.58 each, saving $108.40."]) expect(off(good), good).toBe(false);
    for (const good of ["20 or more get a $5.42 per chair reduction.", "20 chairs: $5,311.60, which is $108.40 lower than list.", "$5,311.60 per order of 20.", "For twenty chairs the total is $5,311.60."]) expect(off(good), good).toBe(false);
    expect(off("The total is $5,311.60.", "Price for 20 chairs?")).toBe(false);
  });

  it("gives the fixed sentence when the supplier cannot be loaded or its run fails", async () => {
    for (const part of ["resolveRemote", "invoke"] as const) {
      const { engine, session } = fakeEngine("items");
      if (part === "invoke") session.invoke = async () => { throw new Error("HTTP 500 AeroFlex"); };
      else engine.resolveRemote = async () => { throw new Error("manifest fetch 500"); };
      guardSuppliers(engine);
      await engine.requestConsent(card("Lumbar support?"));
      const failed = await (async () => (await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke())().catch((e: Any) => e);
      expect(failed.toolResult, part).toBe(unreadCatalogue(A.label));
    }
  });

  it("does not tell one supplier another's list price, or what the visitor adds mid-turn", async () => {
    const { engine } = fakeEngine("items");
    guardSuppliers(engine);
    await (await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke();
    const toB = { kind: "network", peerLabel: "Supplier B", peerOrigin: "spendwrit-supplier-b.pages.dev", requestText: "Is 389 normal?" };
    await expect(engine.requestConsent(toB)).rejects.toThrow("Question not sent");
    await expect(engine.requestConsent({ ...toB, requestText: "Is 373 normal?" })).rejects.toThrow("Question not sent"); // $373.44 from 20 units
    engine.streamTurn("hi").steer("make it 450 at most");
    await expect(engine.requestConsent(card("Is 450 normal?"))).rejects.toThrow("Question not sent");
  });

  it("needs a read in each call, and wraps a cached session once", async () => {
    const { engine, session } = fakeEngine("items");
    const onSession = vi.fn();
    guardSuppliers(engine, { onSession });
    const first = await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x");
    await first.invoke();
    const { invoke } = first;
    expect((await engine.resolveRemote("https://spendwrit-supplier-a.pages.dev/x")).invoke).toBe(invoke);
    expect(onSession).toHaveBeenCalledExactlyOnceWith(session);
    engine.actions.execute = async () => [];
    expect((await first.invoke()).result.text).toMatch(/could not be read/);
  });

  it("is put on the engine by the Buyer Desk page, statically imported", () => {
    const site = readFileSync(resolve(import.meta.dirname, "../public/site.js"), "utf8");
    expect(site).toMatch(/^import \{ guardSuppliers \} from "\.\/consent\/supplier-guard\.js";$/m);
    expect(site).toMatch(/const engine = await startAssistant\([^;]*\);[\s\S]*if \(engine\) guardSuppliers\(engine/);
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
