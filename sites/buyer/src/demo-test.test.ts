// The guided demo's supplier tests (public/demo-test.js): one test goes with exactly the request whose
// write dialog said so, and a normal purchase never carries one.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import contract from "../../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };
import { DEMO_TEST_HEADER as SERVER_HEADER, DEMO_TESTS as SERVER_TESTS, fitsTest } from "../../../services/authority/src/demo-tests.js";
import { DEMO_TEST_HEADER as SUPPLIER_HEADER } from "../../../services/supplier-kit/src/demo-tests.js";
import { GUIDED_PROMPTS as SCRIPTED, scriptedMessage } from "../functions/llm/lib/script";
// @ts-expect-error plain browser module without types
import { DEMO_TEST_HEADER, DEMO_TESTS, demoTests } from "../public/demo-test.js";
// @ts-expect-error plain browser module without types
import { purchaseWrite, record } from "../public/purchase.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const ID = "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60";
const buys = (description: string, quantity = 1) => ({ items: [{ description, quantity, requirements: [] }], budget_cap: { amount_minor: 5000, currency: "USD" }, need_by: "2027-01-30" });
const PAPER = buys("Copy paper");
const FLOUR = buys("Bread flour");

describe("which request becomes a test", () => {
  it("the page, the authority and the supplier mean the same thing", () => {
    expect([DEMO_TEST_HEADER, SUPPLIER_HEADER]).toEqual([SERVER_HEADER, SERVER_HEADER]);
    expect(Object.keys(DEMO_TESTS)).toEqual(Object.keys(SERVER_TESTS));
    // Which scripted prompt each sends: the two flour tests share one.
    for (const [i, test] of [[3, "overcharge"], [4, "supplier_note"], [4, "payout_change"]] as const) {
      expect(String(DEMO_TESTS[test].item)).toBe(String(SERVER_TESTS[test]));
      expect(DEMO_TESTS[test].prompt).toBe(SCRIPTED[i]);
      const made = scriptedMessage({ messages: [{ role: "user", content: SCRIPTED[i]! }], tools: [{ function: { name: "create_requisition" } }] }) as Any;
      expect(fitsTest(test, JSON.parse(made.tool_calls[0].function.arguments).items)).toBe(true);
    }
  });

  it("only when armed, for its own item, one of it, within three minutes, and once", () => {
    let now = 0;
    const t = demoTests(() => now);
    expect(t.say(PAPER)).toBeNull();
    t.arm("overcharge");
    for (const other of [FLOUR, buys("Copy paper", 2), buys("Newspaper rack"), { ...PAPER, items: [...PAPER.items, ...FLOUR.items] }, { items: "paper" }]) {
      expect(t.say(other)).toBeNull();
      expect(t.take(other)).toBeNull();
    }
    expect(t.say(PAPER)).toMatch(/^Test: .*\$1\.00 more/);
    expect(t.take(PAPER)).toBe("overcharge");
    expect(t.take(PAPER)).toBeNull();
    expect(t.say(PAPER)).toBeNull();
    t.arm("overcharge");
    now = 3 * 60_000 + 1;
    expect(t.say(PAPER)).toBeNull();
    t.arm("overcharge");
    t.disarm();
    expect(t.say(PAPER)).toBeNull();
  });

  it("sends exactly what the open dialog said, whatever happens while it is open", () => {
    let now = 0;
    const t = demoTests(() => now);
    t.arm("overcharge");
    t.say(PAPER);
    now = 60 * 60_000;
    t.disarm();
    expect(t.take(PAPER)).toBe("overcharge"); // the dialog said "Test:"
    t.say(PAPER);
    t.arm("overcharge");
    expect(t.take(PAPER)).toBeNull(); // the dialog named a normal purchase
  });
});

describe("the write that carries it", () => {
  async function site(fetchImpl: Any, explain: Any = null) {
    const { registerContractActions } = (await import(new URL("./actions/dispatch.js", import.meta.url).href)) as Any;
    const tests = demoTests();
    const actions: Record<string, Any> = {};
    registerContractActions({ register: (d: Any) => { actions[d.name] = d; } }, contract, fetchImpl, explain, { tests, header: DEMO_TEST_HEADER });
    return { tests, create: actions.create_requisition, quotes: actions.request_quotes };
  }
  const answer = (status: number, body: object) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const headers = (f: Any, i = 0) => f.mock.calls[i][1].headers;

  it("says so first in the dialog, sends the header once, and tells the panel the answer", async () => {
    const f = answer(201, { request_id: ID, state: "prechecked", requisition_id: "req_1" });
    const { tests, create } = await site(f);
    const told: Any[] = [];
    tests.onAnswer((test: string, a: Any) => told.push([test, a.ok]));
    tests.arm("overcharge");
    expect(create.summarize(PAPER)).toMatch(/^Test: .* The charge should be declined\. Request 1 copy paper, up to \$50/);
    await create.execute(PAPER, { requestId: ID });
    expect(create.summarize(PAPER)).toMatch(/^Request 1 /);
    await create.execute(PAPER, { requestId: ID });
    expect([headers(f, 0)[DEMO_TEST_HEADER], DEMO_TEST_HEADER in headers(f, 1)]).toEqual(["overcharge", false]);
    expect(told).toHaveLength(1);
  });

  it("a normal purchase, and the quote request, never carry it", async () => {
    const f = answer(201, { request_id: ID, state: "prechecked" });
    const { tests, create, quotes } = await site(f);
    tests.arm("overcharge");
    create.summarize(FLOUR);
    await create.execute(FLOUR, { requestId: ID });
    const round = { requisition_id: "req_1", supplier_ids: ["spendwrit-supplier-c"] };
    expect(quotes.summarize(round)).toMatch(/^Ask Supplier C/);
    await quotes.execute(round, { requestId: ID });
    for (const i of [0, 1]) expect(headers(f, i)).not.toHaveProperty(DEMO_TEST_HEADER);
  });

  it("a refusal, such as Reset demo first, reaches the panel and the assistant in the authority's words", async () => {
    const { explain } = (await import(new URL("../public/reasons.js", import.meta.url).href)) as Any;
    const { tests, create } = await site(answer(409, { title: "x", detail: "Press Reset demo first.", reason_code: "RECEIPT_REQUEST_MISMATCH" }), explain);
    let told: Any;
    tests.onAnswer((_: string, a: Any) => { told = a; });
    tests.arm("supplier_note");
    create.summarize(FLOUR);
    expect(await create.execute(FLOUR, { requestId: ID })).toEqual({ ok: false, status: 409, reason_code: "RECEIPT_REQUEST_MISMATCH", reason: "Press Reset demo first.", why_in_plain_words: "Press Reset demo first." });
    expect(told).toMatchObject({ ok: false, reason: "Press Reset demo first." });
  });

  it("the purchase list remembers which purchase was a test, and only that one", () => {
    const post = (extra: object) => ({ method: "POST", headers: { "idempotency-key": ID, ...extra } });
    const write = purchaseWrite("/api/requisitions", post({ [DEMO_TEST_HEADER]: "overcharge" }), "https://b.test");
    expect(record([], write, 201, { requisition_id: "req_1" })[0]).toMatchObject({ requisition_id: "req_1", test: "overcharge" });
    for (const extra of [{}, { [DEMO_TEST_HEADER]: "constructor" }]) expect(purchaseWrite("/api/requisitions", post(extra), "https://b.test")).not.toHaveProperty("test");
  });
});

describe("the panel", () => {
  const html = readFileSync(resolve(import.meta.dirname, "../public/index.html"), "utf8");
  const block = html.match(/<div data-testid="guided-demo-supplier-tests">[\s\S]*?<\/div>/)?.[0] ?? "";
  it("names each as a test, with the prompts the buttons send, and doesn't name the outside service", () => {
    for (const [n, test] of [[9, "overcharge"], [10, "supplier_note"], [13, "payout_change"]] as const) {
      expect(block).toContain(`data-testid="guided-demo-prompt-${n}">${DEMO_TESTS[test].prompt}<`);
      expect(block).toMatch(new RegExp(`data-testid="guided-demo-run-${n}" data-run="${n}">Test: Supplier C`));
    }
    expect(block).toMatch(/synthetic.*no other visitor's purchase changes/);
    expect(block).toMatch(/Reset demo first/);
    expect(block).toMatch(/Simulated card network/);
    expect(block).toMatch(/Where the outside check is switched on, it also screens the note/); // off on previews
    expect(block).not.toMatch(/jev|typesafe/i);
  });
});
