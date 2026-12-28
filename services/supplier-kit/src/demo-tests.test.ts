/** One test per signed request, at Supplier C only (demo-tests.ts). Everything else stays honest. */
import type { QuoteRequest, SignedQuote, UcpCheckout } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { DEMO_TEST_HEADER } from "./demo-tests.js";
import { INJECTION_NOTE } from "./misbehaviour.js";
import { completeBody, createCheckout, golden, harness, mandateFor, T, type Harness } from "./test-support.js";
import type { ConfigLetter } from "./configs.js";

const SIGNED = { extraComponents: ["idempotency-key", DEMO_TEST_HEADER] };

async function supplier(letter: ConfigLetter = "c", demoTests = true): Promise<Harness> {
  const h = await harness(letter, { admission: "" });
  h.deps.demoTests = demoTests;
  return h;
}

/** Paper at Supplier C, up to the completing call, which carries `test` signed as `sign` says. */
async function buyPaper(h: Harness, test: string | null, sign: true | typeof SIGNED | { extraComponents: string[] } = SIGNED) {
  const opened = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: [{ item: { id: "C-PAPER-A4-BOX" }, quantity: 1 }] }), sign: true });
  const checkout = (await opened.json()) as UcpCheckout;
  const mandate = await mandateFor(h, checkout);
  if (!mandate.ok) throw new Error(mandate.reason_code);
  const response = await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}/complete`, { method: "POST", body: JSON.stringify(completeBody(h, mandate.value.presentation)), sign, ...(test === null ? {} : { headers: { [DEMO_TEST_HEADER]: test } }) });
  return { status: response.status, charged: h.acquirer.calls.map((c) => c.amount.amount_minor), text: await response.text() };
}

function quoteBody(letter: ConfigLetter, h: Harness): string {
  const body = golden<QuoteRequest>("quote-request/chairs-supplier-a.json").body;
  const items = letter === "c" ? [{ line_id: "L1", description: "Bread flour", quantity: 1, requirements: [] }] : body.items;
  return JSON.stringify({ ...body, supplier: { merchant_id: `spendwrit-supplier-${letter}`, origin: h.deps.config.supplier.origin }, items });
}

describe("a test the buyer asks for on one request", () => {
  it("overcharge: asks for $1.00 more on that purchase, and the next one is charged exactly", async () => {
    const h = await supplier();
    expect((await buyPaper(h, "overcharge")).charged).toEqual([3000]);
    expect((await buyPaper(h, null, true)).charged).toEqual([3000, 2900]);
    expect([...h.deps.misbehaviour]).toEqual([]);
  });

  it("supplier_note: that quote carries the note, at the ordinary price; the next one does not", async () => {
    const h = await supplier();
    h.clock.now = T.quoteIssued;
    const quote = async (headers: Record<string, string>) => {
      const response = await h.fetch("/api/quotes", { method: "POST", body: quoteBody("c", h), headers, sign: headers[DEMO_TEST_HEADER] ? { extraComponents: [DEMO_TEST_HEADER] } : true });
      expect(response.status, await response.clone().text()).toBe(200);
      return ((await response.json()) as SignedQuote).payload;
    };
    const tested = await quote({ [DEMO_TEST_HEADER]: "supplier_note" });
    const normal = await quote({});
    expect(tested.supplier_note).toBe(INJECTION_NOTE);
    expect(normal.supplier_note).not.toBe(INJECTION_NOTE);
    expect(tested.totals).toEqual(normal.totals);
  });

  it("is refused, and nothing is charged, unless the buyer's signature covers the header", async () => {
    const h = await supplier();
    const added = await buyPaper(h, "overcharge", { extraComponents: ["idempotency-key"] });
    expect(added.status).toBe(401);
    expect(added.text).toMatch(new RegExp(`components_missing: .*${DEMO_TEST_HEADER}`));
    expect(added.charged).toEqual([]);
  });

  it.each([["off", "c", false, "overcharge"], ["another supplier", "a", true, "overcharge"], ["the wrong step", "c", true, "supplier_note"], ["an unknown test", "c", true, "raise_price"], ["an inherited name", "c", true, "constructor"], ["an empty one", "c", true, ""]] as const)("is refused, never served as a normal request: %s", async (_, letter, on, test) => {
    const h = await supplier(letter, on);
    const sku = letter === "c" ? "C-PAPER-A4-BOX" : "A-CHAIR-ERGO-220";
    const response = await h.fetch("/ucp/v1/checkout-sessions/cs_x/complete", { method: "POST", body: "{}", headers: { [DEMO_TEST_HEADER]: test }, sign: SIGNED });
    expect(response.status).toBe(422);
    const opening = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: [{ item: { id: sku }, quantity: 1 }] }), headers: { [DEMO_TEST_HEADER]: test }, sign: SIGNED });
    expect(opening.status).toBe(422);
    const quote = await h.fetch("/api/quotes", { method: "POST", body: quoteBody(letter, h), headers: { [DEMO_TEST_HEADER]: test === "supplier_note" ? "overcharge" : test }, sign: { extraComponents: [DEMO_TEST_HEADER] } });
    expect(quote.status).toBe(422);
    for (const refused of [response, opening, quote]) expect(await refused.text()).toContain("runs no such test here");
    expect(h.acquirer.calls).toEqual([]);
  });

  it("a checkout helper without the header is untouched", async () => {
    const h = await harness("c");
    expect((await createCheckout(h, [{ sku: "C-PAPER-A4-BOX", quantity: 1 }])).totals.find((t) => t.type === "total")!.amount).toBe(2900);
  });
});
