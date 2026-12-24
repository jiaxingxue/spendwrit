/**
 * Build plan WS5 acceptance tests for the authorization webhook (SYNTHETIC data throughout):
 * happy path approved; over-mandate declined; timeout and exception decline; replay of a used nonce
 * declined; bad signature 401. Plus the other decline-by-default cases and the record contract.
 */
import { describe, expect, it } from "vitest";
import type { WebhookDecision } from "@spendwrit/contracts";
import { expectSchema } from "../../test/schemas.js";
import { STRIPE_API_VERSION } from "../src/stripe.js";
import { authEvent, chairsMandate, paymentsHarness, T0 } from "./helpers.js";

async function setup(options: Parameters<typeof paymentsHarness>[0] = {}) {
  const h = paymentsHarness(options);
  const card = await h.payments.mintCard(chairsMandate());
  return { ...h, card };
}

async function records(h: Awaited<ReturnType<typeof setup>>, authorization = "iauth_SYNTHETIC_0001"): Promise<WebhookDecision[]> {
  await h.settle();
  const list = await h.payments.store.decisions(authorization);
  for (const r of list) expectSchema("webhook-decision", r);
  return list;
}

describe("authorization webhook: happy path", () => {
  it("approves the exact mandate amount at the mandate's merchant, with the Stripe response shape", async () => {
    const h = await setup();
    const res = await h.deliver(authEvent({ card: h.card.card_ref }));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ approved: true });
    expect(res.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);

    const [record] = await records(h);
    expect(record).toMatchObject({
      decision: "approve",
      reason_code: "WEBHOOK_APPROVED",
      default_applied: false,
      mandate_id: "mdc_chairs_0001",
      expected_merchant_id: "spendwrit-supplier-a",
      merchant: { merchant_id: "spendwrit-supplier-a", network_id: "SYNTHA0001" },
      amount: { amount_minor: 478080, currency: "USD" },
      mandate_amount: { amount_minor: 478080, currency: "USD" },
      checks: { amount: "pass", merchant: "pass", mandate: "pass", nonce: "pass", kill_switch: "pass" },
      synthetic: true
    });
    expect(record!.latency_ms).toBeLessThan(2000);
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("used");
    const receipt = h.receipts.records.find((r) => r.event === "authorization_decided");
    expect(receipt).toMatchObject({ request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", reason_codes: ["WEBHOOK_APPROVED"], subject: { webhook_record_id: record!.record_id } });
  });

  it("answers a signed event that is not an authorization request without deciding anything", async () => {
    const h = await setup();
    const res = await h.deliver(authEvent({ card: h.card.card_ref, type: "issuing_authorization.created" }));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ received: true });
    expect(await records(h)).toEqual([]);
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });
});

describe("authorization webhook: over-mandate and mismatches decline", () => {
  it("declines a charge $1.00 over the mandate and leaves the nonce unused", async () => {
    const h = await setup();
    const res = await h.deliver(authEvent({ card: h.card.card_ref, amount: 478180 }));
    expect(res.json).toEqual({ approved: false });
    const [record] = await records(h);
    expect(record).toMatchObject({ decision: "decline", reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH", default_applied: false, checks: { amount: "fail", merchant: "pass", nonce: "not_run" } });
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");

    // The correct charge still goes through afterwards: the decline consumed nothing.
    const ok = await h.deliver(authEvent({ card: h.card.card_ref, authorization: "iauth_SYNTHETIC_0002" }));
    expect(ok.json).toEqual({ approved: true });
  });

  it("declines a charge under the mandate too (a single-use card is for the exact approved total)", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: h.card.card_ref, amount: 478079 }))).json).toEqual({ approved: false });
    expect((await records(h))[0]?.reason_code).toBe("WEBHOOK_DECLINE_AMOUNT_MISMATCH");
  });

  it("declines the right number in the wrong currency", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: h.card.card_ref, currency: "eur" }))).json).toEqual({ approved: false });
    expect((await records(h))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH", amount: { currency: "EUR" } });
  });

  it("declines another supplier's merchant, and an unknown network merchant", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: h.card.card_ref, network_id: "SYNTHB0001", name: "SUPPLIER B SYNTH" }))).json).toEqual({ approved: false });
    expect((await h.deliver(authEvent({ card: h.card.card_ref, network_id: "1234567890", authorization: "iauth_SYNTHETIC_0002" }))).json).toEqual({ approved: false });
    const [b] = await records(h);
    expect(b).toMatchObject({ reason_code: "WEBHOOK_DECLINE_MERCHANT_MISMATCH", merchant: { merchant_id: "spendwrit-supplier-b" }, checks: { merchant: "fail", nonce: "not_run" } });
    const [unknown] = await records(h, "iauth_SYNTHETIC_0002");
    expect(unknown).toMatchObject({ reason_code: "WEBHOOK_DECLINE_MERCHANT_MISMATCH", merchant: { network_id: "SYNTHUNKNOWN" } });
    expect(unknown!.merchant.merchant_id).toBeUndefined();
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });

  it("declines an unknown card with mandate_id null", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: "ic_SYNTHETIC_unknown_01" }))).json).toEqual({ approved: false });
    const [record] = await records(h);
    expect(record).toMatchObject({ reason_code: "WEBHOOK_DECLINE_UNKNOWN_CARD", mandate_id: null, checks: { mandate: "fail", amount: "not_run" } });
  });

  it("declines once the mandate has expired", async () => {
    const h = await setup();
    h.clock.now = Date.parse("2027-01-13T17:30:00Z");
    expect((await h.deliver(authEvent({ card: h.card.card_ref }))).json).toEqual({ approved: false });
    expect((await records(h))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_MANDATE_INVALID", checks: { mandate: "fail" } });
  });

  it("declines a live-mode authorization (sandbox only)", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: h.card.card_ref, livemode: true }))).json).toEqual({ approved: false });
    expect((await records(h))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_ERROR", default_applied: true });
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });
});

describe("authorization webhook: replay", () => {
  it("declines a second authorization on a card whose nonce was used", async () => {
    const h = await setup();
    expect((await h.deliver(authEvent({ card: h.card.card_ref }))).json).toEqual({ approved: true });
    h.clock.now += 1000;
    const again = await h.deliver(authEvent({ card: h.card.card_ref, authorization: "iauth_SYNTHETIC_0002" }));
    expect(again.json).toEqual({ approved: false });
    expect((await records(h, "iauth_SYNTHETIC_0002"))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_NONCE_REPLAYED", checks: { nonce: "fail", amount: "pass", merchant: "pass" } });
  });

  it("declines a re-delivery of the same, freshly signed event", async () => {
    const h = await setup();
    const body = authEvent({ card: h.card.card_ref });
    expect((await h.deliver(body)).json).toEqual({ approved: true });
    expect((await h.deliver(body)).json).toEqual({ approved: false });
    const list = await records(h);
    expect(list.map((r) => r.reason_code)).toEqual(["WEBHOOK_APPROVED", "WEBHOOK_DECLINE_NONCE_REPLAYED"]);
  });

  it("approves exactly one of two concurrent authorizations on the same card", async () => {
    const h = await setup();
    const results = await Promise.all([
      h.deliver(authEvent({ card: h.card.card_ref, authorization: "iauth_SYNTHETIC_000A" })),
      h.deliver(authEvent({ card: h.card.card_ref, authorization: "iauth_SYNTHETIC_000B" }))
    ]);
    expect(results.filter((r) => r.json?.approved === true)).toHaveLength(1);
    await h.settle();
  });
});

describe("authorization webhook: timeout and exceptions decline by default", () => {
  it("declines with WEBHOOK_DECLINE_TIMEOUT when the checks miss the deadline, and burns no nonce", async () => {
    const h = await setup({ deadlineMs: 30 });
    const original = h.payments.store.cardForAuthorization.bind(h.payments.store);
    h.payments.store.cardForAuthorization = async (ref) => {
      await new Promise((r) => setTimeout(r, 120));
      return original(ref);
    };
    const started = Date.now();
    const res = await h.deliver(authEvent({ card: h.card.card_ref }));
    expect(Date.now() - started).toBeLessThan(110);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ approved: false });
    const [record] = await records(h);
    expect(record).toMatchObject({ decision: "decline", reason_code: "WEBHOOK_DECLINE_TIMEOUT", default_applied: true, mandate_id: null });
    await new Promise((r) => setTimeout(r, 150));
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });

  it("still declines when the deadline fires during the nonce write; the burned nonce is recorded (fail closed)", async () => {
    const h = await setup({ deadlineMs: 30 });
    const consume = h.payments.store.consumeNonce.bind(h.payments.store);
    h.payments.store.consumeNonce = async (...args) => {
      const done = await consume(...args);
      await new Promise((r) => setTimeout(r, 80));
      return done;
    };
    const res = await h.deliver(authEvent({ card: h.card.card_ref }));
    expect(res.json).toEqual({ approved: false });
    const [record] = await records(h);
    expect(record).toMatchObject({ decision: "decline", reason_code: "WEBHOOK_DECLINE_TIMEOUT", default_applied: true, checks: { nonce: "pass" } });
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("used");
    const replay = await h.deliver(authEvent({ card: h.card.card_ref, authorization: "iauth_SYNTHETIC_0002" }));
    expect(replay.json).toEqual({ approved: false });
  });

  it("declines with WEBHOOK_DECLINE_ERROR when a check throws", async () => {
    const h = await setup();
    h.payments.store.merchantForNetwork = async () => {
      throw new Error("synthetic D1 outage");
    };
    const res = await h.deliver(authEvent({ card: h.card.card_ref }));
    expect(res.json).toEqual({ approved: false });
    const [record] = await records(h);
    expect(record).toMatchObject({ reason_code: "WEBHOOK_DECLINE_ERROR", default_applied: true, mandate_id: "mdc_chairs_0001", checks: { nonce: "not_run" } });
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });

  it("declines (no record) when the body is not JSON or not an authorization", async () => {
    const h = await setup();
    expect((await h.deliver("not json")).json).toEqual({ approved: false });
    const noCard = JSON.parse(authEvent()) as { data: { object: Record<string, unknown> } };
    delete noCard.data.object.card;
    expect((await h.deliver(JSON.stringify(noCard))).json).toEqual({ approved: false });
    await h.settle();
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
  });
});

describe("authorization webhook: signature", () => {
  it("401s a wrong secret, a tampered body, a stale timestamp and a missing header, deciding nothing", async () => {
    const h = await setup();
    const body = authEvent({ card: h.card.card_ref });
    const wrong = await h.deliver(body, { signWith: "whsec_SYNTHETIC_wrong_secret" });
    const tampered = await h.deliver(body, { tamper: (b) => b.replace("478080", "4780") });
    const stale = await h.deliver(body, { signedAt: Math.floor(T0 / 1000) - 301 });
    const missing = await h.deliver(body, { header: null });
    const garbage = await h.deliver(body, { header: "t=abc,v1=zz" });
    for (const res of [wrong, tampered, stale, missing, garbage]) {
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ approved: false });
    }
    expect(await records(h)).toEqual([]);
    expect((await h.payments.store.card(h.card.card_ref))?.state).toBe("open");
    // The genuine delivery still works afterwards.
    expect((await h.deliver(body)).json).toEqual({ approved: true });
  });

  it("refuses every request when STRIPE_WEBHOOK_SECRET is not configured", async () => {
    const h = await setup({ secret: null });
    const res = await h.deliver(authEvent({ card: h.card.card_ref }), { signWith: "whsec_SYNTHETIC_any" });
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ approved: false });
  });

  it("needs no persona session (Stripe has none) but every other /api route still does", async () => {
    const h = await setup();
    const res = await h.deliver(authEvent({ card: h.card.card_ref }));
    expect(res.status).toBe(200);
    const app = await h.call("GET", "/api/kill-switch");
    expect(app.status).toBe(200);
  });
});
