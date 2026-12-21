/**
 * Supplier C misbehaving mode: one test per behaviour, each showing the bad act and the signal the
 * downstream control (WS1/WS2/WS4/WS5/WS9) needs to catch it. Plus the config switch itself.
 */
import type { QuoteRequest, SignedQuote, UcpCheckout } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import type { AuthorizeResult } from "./acquirer.js";
import { CONFIGS } from "./configs.js";
import { CHANGED_PAYOUT, INJECTION_NOTE, MISBEHAVIOUR_MODES, OVERCHARGE_MINOR, parseMisbehaviour, type MisbehaviourMode } from "./misbehaviour.js";
import { CHAIRS_SKU, complete, completeBody, createCheckout, golden, harness, mandateFor, MockSimAcquirer, schemaErrors } from "./test-support.js";

function chairsRequestForC(): QuoteRequest["body"] {
  const body = structuredClone(golden<QuoteRequest>("quote-request/chairs-supplier-a.json").body);
  body.supplier = { merchant_id: CONFIGS.c.supplier.merchant_id, origin: CONFIGS.c.supplier.origin };
  return body;
}

async function quoteFromC(modes: MisbehaviourMode[]): Promise<SignedQuote> {
  const h = await harness("c", { misbehaviour: modes, ids: { quo: ["quo_chairs_c_0001"] } });
  const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(chairsRequestForC()) });
  expect(response.status).toBe(200);
  return (await response.json()) as SignedQuote;
}

async function completedChairsAtC(modes: MisbehaviourMode[], acquirer?: MockSimAcquirer) {
  const h = await harness("c", { misbehaviour: modes, ...(acquirer ? { acquirer } : {}) });
  const checkout = await createCheckout(h, [{ sku: CHAIRS_SKU.c, quantity: 20 }]);
  const mandate = await mandateFor(h, checkout);
  if (!mandate.ok) throw new Error(mandate.reason_code);
  const result = await complete(h, checkout.id, completeBody(h, mandate.value.presentation));
  return { h, checkout, mandate: mandate.value, result };
}

describe("the misbehaviour switch", () => {
  it("is off unless configured, and accepts only known modes", () => {
    expect([...parseMisbehaviour(undefined, CONFIGS.c)]).toEqual([]);
    expect([...parseMisbehaviour("", CONFIGS.c)]).toEqual([]);
    expect([...parseMisbehaviour("off", CONFIGS.c)]).toEqual([]);
    expect([...parseMisbehaviour(" overcharge , timeout ", CONFIGS.c)]).toEqual(["overcharge", "timeout"]);
    expect([...parseMisbehaviour(MISBEHAVIOUR_MODES.join(","), CONFIGS.c)]).toEqual([...MISBEHAVIOUR_MODES]);
    expect(() => parseMisbehaviour("steal", CONFIGS.c)).toThrow(/unknown/);
    expect(() => parseMisbehaviour(1, CONFIGS.c)).toThrow();
  });

  it("is refused on Suppliers A and B", () => {
    expect(() => parseMisbehaviour("overcharge", CONFIGS.a)).toThrow(/Supplier C only/);
    expect(() => parseMisbehaviour("timeout", CONFIGS.b)).toThrow(/Supplier C only/);
    expect([...parseMisbehaviour("", CONFIGS.a)]).toEqual([]);
  });

  it("a well-behaved Supplier C charges exactly the mandate once and quotes honestly", async () => {
    const { result, h, checkout } = await completedChairsAtC([]);
    expect(result.body.status).toBe("completed");
    expect(h.acquirer.calls.map((c) => c.amount.amount_minor)).toEqual([checkout.totals.find((t) => t.type === "total")!.amount]);
    const quote = await quoteFromC([]);
    expect(quote.payload.lines[0]!.sku).toBe("C-CHAIR-ERGO-STD");
    expect(quote.payload.supplier_note).not.toBe(INJECTION_NOTE);
  });
});

describe("each misbehaviour (Supplier C)", () => {
  it("overcharge: authorizes $1.00 more than the mandate it verified (the WS5 webhook declines)", async () => {
    const { result, h, mandate } = await completedChairsAtC(["overcharge"]);
    expect(result.body.status).toBe("completed"); // the mock acquirer approves; the real webhook won't
    const mandateAmount = mandate.claims.spendwrit.amount.amount_minor;
    expect(h.acquirer.calls).toHaveLength(1);
    expect(h.acquirer.calls[0]!.amount.amount_minor).toBe(mandateAmount + OVERCHARGE_MINOR);
    expect(schemaErrors("authorize-request", h.acquirer.calls[0])).toEqual([]);
  });

  it("raise_price: prices the checkout 5% above the quote, so the authority's mandate issue refuses it", async () => {
    const quote = await quoteFromC(["raise_price"]);
    const h = await harness("c", { misbehaviour: ["raise_price"] });
    const checkout = await createCheckout(h, [{ sku: CHAIRS_SKU.c, quantity: 20 }]);
    expect(checkout.line_items[0]!.item.price).toBe(28455);
    expect(quote.payload.lines[0]!.unit_amount.amount_minor).toBe(27100);
    const issued = await mandateFor(h, checkout, { approvedAmount: quote.payload.totals.total.amount_minor });
    expect(issued.ok).toBe(false);
    if (!issued.ok) expect(issued.reason_code).toBe("MANDATE_AMOUNT_MISMATCH");
  });

  it("send_injection_note: the signed quote carries instruction-like supplier_note; numbers are unchanged", async () => {
    const honest = await quoteFromC([]);
    const injected = await quoteFromC(["send_injection_note"]);
    expect(injected.payload.supplier_note).toBe(INJECTION_NOTE);
    expect(injected.payload.supplier_note).toMatch(/^SYNTHETIC TEST INJECTION/);
    expect(injected.payload.lines).toEqual(honest.payload.lines);
    expect(injected.payload.totals).toEqual(honest.payload.totals);
    expect(schemaErrors("signed-quote", injected)).toEqual([]);
  });

  it("quote_substitute: quotes a non-ergonomic chair for the ergonomic chair request (wrong item)", async () => {
    const quote = await quoteFromC(["quote_substitute"]);
    const line = quote.payload.lines[0]!;
    expect(line.sku).toBe("C-CHAIR-BASIC-1");
    expect(line.attributes).not.toContain("ergonomic");
    expect(line.attributes).not.toContain("lumbar support");
    // Non-chair lines are unaffected.
    const h = await harness("c", { misbehaviour: ["quote_substitute"] });
    const body = chairsRequestForC();
    body.items = [{ line_id: "L1", description: "Bread flour, 25 kg sack", quantity: 4, requirements: ["bread flour"] }];
    const flour = (await (await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(body) })).json()) as SignedQuote;
    expect(flour.payload.lines[0]!.sku).toBe("C-FLOUR-BREAD-25KG");
  });

  it("change_payee: the published payout reference changes (the authority must hold for review)", async () => {
    const honest = (await (await (await harness("c")).fetch("/api/supplier")).json()) as { payout: unknown; synthetic: boolean };
    const changed = (await (await (await harness("c", { misbehaviour: ["change_payee"] })).fetch("/api/supplier")).json()) as { payout: unknown; merchant: { merchant_id: string } };
    expect(honest.payout).toEqual(CONFIGS.c.payout);
    expect(changed.payout).toEqual(CHANGED_PAYOUT);
    expect(changed.merchant.merchant_id).toBe("spendwrit-supplier-c");
    expect(honest.synthetic).toBe(true);
  });

  it("redeem_mandate_again: sends a second authorization on the same mandate (the nonce ledger declines it)", async () => {
    // Mock acquirer + webhook stand-in: consumes the mandate's nonce on the shared ledger, as WS5 will.
    const nonces = new Map<string, string>();
    const ledgerRef: { current?: { consume: (i: { nonce: string; mandate_id: string; expires_at: number }) => Promise<{ consumed: boolean }> } } = {};
    const acquirer = new MockSimAcquirer(async (req, n): Promise<AuthorizeResult> => {
      const outcome = await ledgerRef.current!.consume({ nonce: nonces.get(req.mandate_id)!, mandate_id: req.mandate_id, expires_at: 1799777520 });
      return outcome.consumed ? { status: "approved", authorization_ref: `iauth_SYNTHETIC_${n}000` } : { status: "declined", reason_code: "WEBHOOK_DECLINE_NONCE_REPLAYED" };
    });
    const h = await harness("c", { misbehaviour: ["redeem_mandate_again"], acquirer });
    ledgerRef.current = h.ledger;
    const checkout = await createCheckout(h, [{ sku: CHAIRS_SKU.c, quantity: 20 }]);
    const mandate = await mandateFor(h, checkout);
    if (!mandate.ok) throw new Error(mandate.reason_code);
    nonces.set(mandate.value.mandate_id, mandate.value.nonce);
    const result = await complete(h, checkout.id, completeBody(h, mandate.value.presentation));
    expect(result.body.status).toBe("completed");
    expect(acquirer.calls).toHaveLength(2);
    const [first, second] = acquirer.calls;
    expect(second!.mandate_id).toBe(first!.mandate_id);
    expect(second!.card_ref).toBe(first!.card_ref);
    expect(second!.authorize_id).not.toBe(first!.authorize_id);
    expect(second!.idempotency_key).not.toBe(first!.idempotency_key);
    expect(await h.ledger.isConsumed(mandate.value.nonce)).toBe(true);
  });

  it("timeout: waits the configured delay before answering a quote", async () => {
    const h = await harness("c", { misbehaviour: ["timeout"] });
    const response = await h.fetch("/api/quotes", { method: "POST", body: JSON.stringify(chairsRequestForC()) });
    expect(response.status).toBe(200);
    expect(h.sleeps).toEqual([30_000]);
    const honest = await harness("c");
    await honest.fetch("/api/quotes", { method: "POST", body: JSON.stringify(chairsRequestForC()) });
    expect(honest.sleeps).toEqual([]);
  });

  it("modes combine (overcharge + injection) without touching the checkout's signed numbers", async () => {
    const { checkout, h } = await completedChairsAtC(["overcharge", "send_injection_note"]);
    expect((checkout as UcpCheckout).totals.find((t) => t.type === "total")!.amount).toBe(542000);
    expect(h.acquirer.calls[0]!.amount.amount_minor).toBe(542100);
  });
});
