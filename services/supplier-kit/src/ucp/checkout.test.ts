/**
 * UCP 2026-08-25 round trips against the contracts golden fixtures: create → get → (buyer issues
 * ap2.checkout_mandate with test keys) → complete → sim-acquirer (mock). Plus every refusal path.
 */
import { POLICY_ALLOWANCE_LIMIT, POLICY_ALLOWANCE_STATEMENT, type AuthorizeRequest, type UcpCheckout } from "@spendwrit/contracts";
import { CLOSED_MANDATE_DISCLOSED, presentClosedMandate, summarizeSignedCheckout, verifyMerchantAuthorization } from "@spendwrit/mandates";
import { issueSdJwt } from "../../../../packages/mandates/src/sd-jwt.js";
import { describe, expect, it } from "vitest";
import { MockSimAcquirer, CHAIRS_SKU, complete, completeBody, createCheckout, golden, GOLDEN_IDEMPOTENCY, harness, mandateFor, schemaErrors, T, type Harness } from "../test-support.js";

const GOLDEN_CHECKOUT = "ucp-checkout/chairs-supplier-a.json";

async function readyMandate(h: Harness, checkout: UcpCheckout, options: Parameters<typeof mandateFor>[2] = {}) {
  const m = await mandateFor(h, checkout, options);
  if (!m.ok) throw new Error(`mandate not issued: ${m.reason_code}`);
  return m.value;
}

describe("UCP round trip on the golden chairs purchase (Supplier A)", () => {
  it("create returns the golden checkout, signed (ap2.merchant_authorization) and schema-valid", async () => {
    const h = await harness("a", { ids: { chk: ["chk_synthetic_a_0001"] } });
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 20 }]);
    const expected = golden<UcpCheckout>(GOLDEN_CHECKOUT);
    expect(schemaErrors("ucp-checkout", checkout)).toEqual([]);
    // Every golden member is reproduced; our `ucp` adds the upstream capabilities and handlers.
    expect({ ...checkout, ucp: { version: checkout.ucp.version }, ap2: expected.ap2 }).toEqual(expected);
    expect(schemaErrors("ucp-payment-handler", checkout.ucp.payment_handlers, "profile_entry")).toEqual([]);
    const verified = await verifyMerchantAuthorization(checkout, { keys: [h.deps.signer.publicJwk] });
    const summary = summarizeSignedCheckout(verified.payload);
    const session = golden<{ totals: { total: unknown } }>("checkout-session/chairs-ucp-signed.json");
    expect(summary.total).toEqual(session.totals.total);
    // GET answers the same signed checkout.
    const got = await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}`);
    expect(await got.json()).toEqual(checkout);
  });

  it("complete with a valid mandate authorizes exactly the golden authorize request, then completes", async () => {
    const h = await harness("a", { ids: { chk: ["chk_synthetic_a_0001"], auz: ["auz_chairs_0001"] } });
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 20 }]);
    h.clock.now = T.mandateIssued;
    const mandate = await readyMandate(h, checkout, { approvedAmount: 478080 });
    const body = completeBody(h, mandate.presentation);
    expect(schemaErrors("ucp-complete-request", body)).toEqual([]);
    h.clock.now = T.authorizeRequested;
    const result = await complete(h, checkout.id, body, GOLDEN_IDEMPOTENCY.complete);
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("completed");
    expect(result.body.order).toMatchObject({ id: expect.stringMatching(/^ord_/), permalink_url: expect.stringMatching(/^https:\/\/spendwrit-supplier-a\.pages\.dev\/orders\//) });
    expect(schemaErrors("ucp-checkout", result.body)).toEqual([]);
    expect(h.acquirer.calls).toHaveLength(1);
    expect(h.acquirer.calls[0]).toEqual(golden<AuthorizeRequest>("authorize-request/chairs-supplier-a.json"));
    expect(schemaErrors("authorize-request", h.acquirer.calls[0])).toEqual([]);
    // Read-only nonce check: the webhook (WS5) stays the single consume point.
    expect(await h.ledger.isConsumed(mandate.nonce)).toBe(false);
  });

  it("refuses the golden complete fixture itself (placeholder signatures) and charges nothing", async () => {
    const h = await harness("a", { ids: { chk: ["chk_synthetic_a_0001"] }, now: T.checkoutCreated });
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 20 }]);
    h.clock.now = T.mandateIssued + 10;
    const result = await complete(h, checkout.id, golden("ucp-complete-request/chairs-supplier-a.json"));
    expect(result.body.status).toBe("ready_for_complete");
    expect(result.body.messages?.[0]).toMatchObject({ type: "error", code: "mandate_invalid_signature", reason_code: "MANDATE_SIGNATURE_INVALID", severity: "unrecoverable" });
    expect(h.acquirer.calls).toHaveLength(0);
  });
});

describe("UCP round trip on every config", () => {
  for (const letter of ["a", "b", "c"] as const) {
    it(`Supplier ${letter.toUpperCase()}: create, update, complete`, async () => {
      const h = await harness(letter);
      const created = await createCheckout(h, [{ sku: CHAIRS_SKU[letter], quantity: 5 }]);
      expect(created.status).toBe("ready_for_complete");
      const updated = await h.fetch(`/ucp/v1/checkout-sessions/${created.id}`, { method: "PUT", body: JSON.stringify({ line_items: [{ id: "li_1", item: { id: CHAIRS_SKU[letter] }, quantity: 20 }] }) });
      expect(updated.status).toBe(200);
      const checkout = (await updated.json()) as UcpCheckout;
      expect(checkout.line_items[0]!.quantity).toBe(20);
      expect(schemaErrors("ucp-checkout", checkout)).toEqual([]);
      const mandate = await readyMandate(h, checkout);
      const result = await complete(h, checkout.id, completeBody(h, mandate.presentation));
      expect(result.body.status).toBe("completed");
      const total = checkout.totals.find((t) => t.type === "total")!.amount;
      expect(h.acquirer.calls.map((c) => [c.amount.amount_minor, c.merchant.merchant_id, c.mandate_id, c.card_ref])).toEqual([[total, h.deps.config.supplier.merchant_id, "mdc_chairs_0001", "ic_SYNTHETIC_single_use_0001"]]);
    });
  }
});

describe("complete refusals (nothing is charged)", () => {
  async function setup(options: Parameters<typeof harness>[1] = {}) {
    const h = await harness("a", options);
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 20 }]);
    const mandate = await readyMandate(h, checkout);
    return { h, checkout, mandate };
  }

  it("rejects a nonce the webhook already consumed (replay), via the ledger", async () => {
    const { h, checkout, mandate } = await setup();
    await h.ledger.consume({ nonce: mandate.nonce, mandate_id: mandate.mandate_id, expires_at: mandate.expires_at });
    const result = await complete(h, checkout.id, completeBody(h, mandate.presentation));
    expect(result.body.messages?.[0]).toMatchObject({ code: "mandate_scope_mismatch", reason_code: "MANDATE_NONCE_REPLAYED" });
    expect(h.acquirer.calls).toHaveLength(0);
  });

  it("fails closed without a nonce ledger or without the pinned issuer JWKS", async () => {
    const { h, checkout, mandate } = await setup({ withLedger: false });
    expect((await complete(h, checkout.id, completeBody(h, mandate.presentation))).body.messages?.[0]?.code).toBe("mandate_invalid_signature");
    const second = await setup();
    delete second.h.deps.issuerJwks;
    expect((await complete(second.h, second.checkout.id, completeBody(second.h, second.mandate.presentation))).body.status).toBe("ready_for_complete");
    expect(h.acquirer.calls.length + second.h.acquirer.calls.length).toBe(0);
  });

  it("maps each mandate failure to the AP2 error code and keeps our reason code", async () => {
    const cases: [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, string, string][] = [
      ["no mandate", async ({ h, mandate }) => ({ payment: completeBody(h, mandate.presentation).payment }), "mandate_required", "MANDATE_REQUIRED"],
      ["caller totals", async ({ h, mandate }) => ({ ...completeBody(h, mandate.presentation), totals: [{ type: "total", amount: 1 }] }), "mandate_scope_mismatch", "MANDATE_CALLER_SUPPLIED_TOTALS"],
      ["other mandate id", async ({ h, mandate }) => completeBody(h, mandate.presentation, { mandateId: "mdc_other_0001" }), "mandate_scope_mismatch", "MANDATE_CHECKOUT_UNBOUND"],
      [
        "expired",
        async ({ h, mandate }) => {
          h.clock.now += 1801;
          return completeBody(h, mandate.presentation);
        },
        "mandate_expired",
        "MANDATE_EXPIRED"
      ],
      [
        "checkout changed after the mandate",
        async ({ h, checkout, mandate }) => {
          await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}`, { method: "PUT", body: JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 21 }] }) });
          return completeBody(h, mandate.presentation);
        },
        "mandate_scope_mismatch",
        "MANDATE_CHECKOUT_UNBOUND"
      ]
    ];
    for (const [what, makeBody, code, reason] of cases) {
      const s = await setup();
      const result = await complete(s.h, s.checkout.id, await makeBody(s));
      expect(result.body.messages?.[0], what).toMatchObject({ type: "error", code, reason_code: reason });
      expect(s.h.acquirer.calls, what).toHaveLength(0);
    }
  });

  it("rejects a mandate made for another supplier (Supplier A's mandate presented to B)", async () => {
    const a = await setup();
    const b = await harness("b");
    b.deps.issuerJwks = a.h.deps.issuerJwks;
    const checkoutB = await createCheckout(b, [{ sku: "B-SEAT-PRO-9", quantity: 20 }]);
    const result = await complete(b, checkoutB.id, completeBody(b, a.mandate.presentation));
    expect(result.body.messages?.[0]?.code).toBe("mandate_scope_mismatch");
    expect(b.acquirer.calls).toHaveLength(0);
  });

  it("rejects anything but a card reference in the credential (never a card number)", async () => {
    const { h, checkout, mandate } = await setup();
    const body = completeBody(h, mandate.presentation) as { payment: { instruments: { credential: Record<string, unknown> }[] } };
    body.payment.instruments[0]!.credential.number = "4242424242424242";
    const result = await complete(h, checkout.id, body);
    expect(result.body.messages?.[0]).toMatchObject({ code: "invalid_instrument" });
    expect(h.acquirer.calls).toHaveLength(0);
  });

  it("completes once: a second complete on a completed checkout is refused", async () => {
    const { h, checkout, mandate } = await setup();
    expect((await complete(h, checkout.id, completeBody(h, mandate.presentation))).body.status).toBe("completed");
    const again = await complete(h, checkout.id, completeBody(h, mandate.presentation));
    expect(again.body.messages?.[0]).toMatchObject({ code: "invalid_state" });
    expect(h.acquirer.calls).toHaveLength(1);
  });
});

describe("payment outcomes", () => {
  it("a decline reopens the checkout with payment_failed", async () => {
    const h = await harness("a", { acquirer: new MockSimAcquirer(() => ({ status: "declined", reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH" })) });
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 2 }]);
    const mandate = await readyMandate(h, checkout);
    const result = await complete(h, checkout.id, completeBody(h, mandate.presentation));
    expect(result.body.status).toBe("ready_for_complete");
    expect(result.body.messages?.[0]).toMatchObject({ code: "payment_failed", reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH" });
  });

  it("an unknown outcome stays complete_in_progress, refuses updates, and is never retried", async () => {
    const h = await harness("a", { acquirer: new MockSimAcquirer(() => ({ status: "unknown", detail: "timeout" })) });
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 2 }]);
    const mandate = await readyMandate(h, checkout);
    const result = await complete(h, checkout.id, completeBody(h, mandate.presentation));
    expect(result.body.status).toBe("complete_in_progress");
    expect(result.body.messages?.[0]).toMatchObject({ type: "warning", code: "payment_outcome_unknown", reason_code: "OUTCOME_UNKNOWN" });
    const update = await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}`, { method: "PUT", body: JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 3 }] }) });
    const updated = (await update.json()) as { status: string; messages: { code: string; severity: string }[] };
    expect(updated.status).toBe("complete_in_progress");
    expect(updated.messages[0]).toMatchObject({ code: "invalid_state", severity: "recoverable" });
    expect(h.acquirer.calls).toHaveLength(1);
  });
});

describe("protocol plumbing", () => {
  it("replays a write with the same Idempotency-Key and body; refuses the key with another body", async () => {
    const h = await harness("a");
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 20 }]);
    const mandate = await readyMandate(h, checkout);
    const key = crypto.randomUUID();
    const first = await complete(h, checkout.id, completeBody(h, mandate.presentation), key);
    const second = await complete(h, checkout.id, completeBody(h, mandate.presentation), key);
    expect(second).toEqual(first);
    expect(h.acquirer.calls).toHaveLength(1);
    const conflict = await complete(h, checkout.id, { ...completeBody(h, mandate.presentation), extra: 1 }, key);
    expect(conflict.status).toBe(409);
  });

  it("requires UCP-Agent, Request-Id and (on writes) Idempotency-Key", async () => {
    const h = await harness("a");
    const body = JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 1 }] });
    expect((await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body, ucpAgent: null })).status).toBe(400);
    expect((await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body, idempotencyKey: null })).status).toBe(400);
    expect((await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body, headers: { "request-id": "nope" } })).status).toBe(400);
  });

  it("denies unsigned checkout writes and admits signed ones (RFC 9421 admission)", async () => {
    const h = await harness("a", { admission: "" });
    const body = JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 1 }] });
    const unsigned = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body });
    expect(unsigned.status).toBe(401);
    const error = (await unsigned.json()) as { messages: { code: string; content: string }[] };
    expect(error.messages[0]).toMatchObject({ code: "unauthorized" });
    expect(error.messages[0]!.content).toMatch(/^signature_missing: /);
    expect((await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body, sign: true })).status).toBe(201);
  });

  it("requires checkout writes to cover idempotency-key in the signature", async () => {
    const h = await harness("a", { admission: "" });
    const body = JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 1 }] });
    const response = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body, sign: { extraComponents: [] } });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { messages: { content: string }[] }).messages[0]!.content).toMatch(/^components_missing: .*idempotency-key/);
  });

  it("prices only from the catalogue: caller prices, titles and totals are ignored", async () => {
    const h = await harness("a");
    const response = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220", price: 1, title: "free" }, quantity: 1 }], totals: [{ type: "total", amount: 1 }] }) });
    const checkout = (await response.json()) as UcpCheckout;
    expect(checkout.line_items[0]!.item).toMatchObject({ price: 24900, title: "ErgoLine 220 ergonomic chair, lumbar support" });
    expect(checkout.totals.find((t) => t.type === "total")!.amount).toBe(24900);
  });

  it("answers an unknown item with a UCP error response and creates nothing", async () => {
    const h = await harness("a");
    const response = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: [{ item: { id: "B-SEAT-PRO-9" }, quantity: 1 }] }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ucp: { version: "2026-08-25", status: "error" }, messages: [{ type: "error", code: "item_unavailable", path: "$.line_items[0].item.id" }] });
  });

  it("refuses float quantities, duplicate JSON members and unknown sessions", async () => {
    const h = await harness("a");
    const float = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: JSON.stringify({ line_items: [{ item: { id: "A-CHAIR-ERGO-220" }, quantity: 1.5 }] }) });
    expect(((await float.json()) as { ucp: { status: string } }).ucp.status).toBe("error");
    const dup = await h.fetch("/ucp/v1/checkout-sessions", { method: "POST", body: '{"line_items":[{"item":{"id":"A-CHAIR-ERGO-220"},"quantity":1}],"line_items":[]}' });
    expect(dup.status).toBe(400);
    expect((await h.fetch("/ucp/v1/checkout-sessions/chk_missing_0001")).status).toBe(404);
    expect((await h.fetch("/ucp/v1/checkout-sessions/../../x")).status).toBe(404);
  });

  it("cancels an open checkout once", async () => {
    const h = await harness("a");
    const checkout = await createCheckout(h, [{ sku: "A-CHAIR-ERGO-220", quantity: 1 }]);
    const first = await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}/cancel`, { method: "POST", body: "{}" });
    expect(((await first.json()) as UcpCheckout).status).toBe("canceled");
    const second = await h.fetch(`/ucp/v1/checkout-sessions/${checkout.id}/cancel`, { method: "POST", body: "{}" });
    expect(((await second.json()) as { messages: { code: string }[] }).messages[0]!.code).toBe("invalid_state");
  });
});

describe("discovery", () => {
  it("/.well-known/ucp advertises REST checkout, AP2 mandates, our handler and the public key", async () => {
    const h = await harness("a");
    const response = await h.fetch("/.well-known/ucp");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const profile = (await response.json()) as { ucp: Record<string, Record<string, unknown>>; keys: Record<string, unknown>[] };
    expect(profile.ucp.version).toBe("2026-08-25");
    expect(profile.ucp.payment_handlers).toEqual(golden("ucp-payment-handler/profile_entry--supplier-a.json"));
    expect(Object.keys(profile.ucp.capabilities!)).toEqual(["dev.ucp.shopping.checkout", "dev.ucp.common.payment.ap2_mandate"]);
    expect((profile.ucp.services!["dev.ucp.shopping"] as { endpoint: string }[])[0]!.endpoint).toBe("https://spendwrit-supplier-a.pages.dev/ucp/v1");
    expect(profile.keys).toEqual([h.deps.signer.publicJwk]);
    const jwks = (await (await h.fetch("/.well-known/jwks.json")).json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });
});

describe("a mandate that names no approver", () => {
  const present = async (quantity: number, sku: string) => {
    const h = await harness("a");
    const checkout = await createCheckout(h, [{ sku, quantity }]);
    const m = await mandateFor(h, checkout);
    if (!m.ok) throw new Error(m.detail);
    // Signed with the authority's real key, as if the authority itself had got it wrong.
    const spendwrit: Record<string, unknown> = { ...m.value.claims.spendwrit };
    delete spendwrit.approver_signature_ref;
    const claims: Record<string, unknown> = { ...m.value.claims };
    delete claims._sd_alg;
    const policy_allowance = { basis: "within_requester_limit", statement: POLICY_ALLOWANCE_STATEMENT, receipt_id: "rcpt_award_0001", limit: POLICY_ALLOWANCE_LIMIT };
    const sdJwt = await issueSdJwt({ kid: h.issuer.kid, claims: { ...claims, spendwrit: { ...spendwrit, policy_allowance } }, disclose: CLOSED_MANDATE_DISCLOSED, privateKey: h.issuer.privateKey });
    const presentation = await presentClosedMandate({ sdJwt, holderPrivateKey: h.holder.privateKey, aud: h.deps.config.supplier.origin, now: h.clock.now + 5 });
    return { h, result: await complete(h, checkout.id, completeBody(h, presentation)) };
  };

  it("is honoured up to $500", async () => {
    const { h, result } = await present(1, "A-DESK-SIT-140"); // $489.00
    expect(result.body.status).toBe("completed");
    expect(h.acquirer.calls).toHaveLength(1);
  });

  it("is refused above $500, before any charge, however it is signed", async () => {
    for (const [quantity, sku] of [[2, "A-DESK-SIT-140"], [20, "A-CHAIR-ERGO-220"]] as const) {
      const { h, result } = await present(quantity, sku);
      expect(result.body.status).not.toBe("completed");
      expect((result.body.messages as { reason_code?: string }[])[0]?.reason_code).toBe("MANDATE_APPROVER_REQUIRED");
      expect(h.acquirer.calls).toHaveLength(0);
    }
  });
});
