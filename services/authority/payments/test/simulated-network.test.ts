/**
 * Simulated card network (CARD_NETWORK_MODE = "simulated"; label "Simulated card network"). The
 * WS5 acceptance tests again, end to end through the real sim-acquirer: a supplier's authorize
 * request → SimulatedCardNetwork (Stripe-shaped event, Stripe-style signature with
 * SIM_NETWORK_WEBHOOK_SECRET) → the AUTHORITY binding → the same authority router and webhook
 * handler Stripe reaches. Plus: no mode fails closed, a mode mismatch is refused, and a Stripe
 * error never falls back to the simulated network. SYNTHETIC data throughout; no network, no keys.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CARD_NETWORK_LABELS, type AuthorizeRequest, type WebhookDecision } from "@spendwrit/contracts";
import { handle as simAcquirer } from "../../../sim-acquirer/src/index.js";
import { SimulatedCardNetwork } from "../../../sim-acquirer/src/simulated.js";
import { MockStripeTestHelpers } from "../../../sim-acquirer/src/stripe.js";
import { Store } from "../../src/store.js";
import { expectSchema } from "../../test/schemas.js";
import { MintRefused, spendingControlsFor } from "../src/cards.js";
import { cardNetworkModeFrom, Payments, PREVIEW_SIM_NETWORK_SECRET, SIMULATED_CARD_NETWORK_LABEL, simNetworkSecretFor, stripeClientFor, usableSimNetworkSecret } from "../src/index.js";
import { StripeApiError } from "../src/stripe.js";
import { authEvent, chairsMandate, counterIds, newRequestId, paymentsHarness, STEP_UP } from "./helpers.js";

const AUTHORIZE_FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../../packages/contracts/fixtures/valid/authorize-request/chairs-supplier-a.json"), "utf8")) as AuthorizeRequest;
const ENGAGE = { action: "engage", step_up: STEP_UP, drill: true };

type Harness = ReturnType<typeof paymentsHarness>;

/** A supplier's authorize request for a minted card (new idempotency key unless given). */
function authorizeRequest(card_ref: string, overrides: Partial<AuthorizeRequest> = {}): AuthorizeRequest {
  return { ...AUTHORIZE_FIXTURE, card_ref: card_ref as `ic_${string}`, idempotency_key: newRequestId(), ...overrides };
}

function network(h: Harness, timeoutMs?: number): SimulatedCardNetwork {
  return new SimulatedCardNetwork(h.authorityBinding, h.simSecret!, () => h.clock.now, timeoutMs);
}

/** POST /authorize on the real sim-acquirer handler, as a supplier Worker would over its binding. */
async function charge(backend: Parameters<typeof simAcquirer>[1], req: AuthorizeRequest) {
  const res = await simAcquirer(new Request("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) }), backend);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function decisions(h: Harness, authorization_ref: string): Promise<WebhookDecision[]> {
  await h.settle();
  const list = await h.payments.store.decisions(authorization_ref);
  for (const r of list) expectSchema("webhook-decision", r);
  return list;
}

async function simulatedSetup(options: Parameters<typeof paymentsHarness>[0] = {}) {
  const h = paymentsHarness({ network: "simulated", ...options });
  const card = await h.payments.mintCard(chairsMandate());
  return { h, card, net: network(h) };
}

describe("simulated card network: mode is explicit and fails closed", () => {
  it("accepts exactly \"stripe\" or \"simulated\"; anything else (including no value) is no mode", () => {
    expect(cardNetworkModeFrom("stripe")).toBe("stripe");
    expect(cardNetworkModeFrom("simulated")).toBe("simulated");
    for (const v of [undefined, "", "Simulated", " simulated", "mock", "auto", "stripe,simulated"]) expect(cardNetworkModeFrom(v)).toBeNull();
  });

  it("with no mode: refuses to mint, calls no network, and refuses every authorization whichever secret signed it", async () => {
    const h = paymentsHarness({ network: null });
    await expect(h.payments.mintCard(chairsMandate())).rejects.toBeInstanceOf(MintRefused);
    expect(h.stripe.calls).toEqual([]);
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
    for (const secret of [h.secret!, h.simSecret!]) {
      const res = await h.deliver(authEvent(), { signWith: secret });
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ approved: false });
    }
    expect((await h.call("GET", "/api/kill-switch")).status).toBe(200);
  });

  it("with no mode the sim-acquirer refuses too", async () => {
    const { default: worker } = await import("../../../sim-acquirer/src/index.js");
    for (const CARD_NETWORK_MODE of [undefined, "", "mock", "SIMULATED"]) {
      const res = await worker.fetch(new Request("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(AUTHORIZE_FIXTURE) }), {
        DEPLOYMENT: "preview",
        SIM_ACQUIRER_MODE: "mock",
        SIM_NETWORK_WEBHOOK_SECRET: PREVIEW_SIM_NETWORK_SECRET,
        AUTHORITY: { fetch: async () => new Response(JSON.stringify({ approved: true })) },
        ...(CARD_NETWORK_MODE === undefined ? {} : { CARD_NETWORK_MODE })
      });
      expect(res.status).toBe(503);
    }
  });

  it("builds no Stripe client outside stripe mode, even with STRIPE_MODE=mock", () => {
    expect(stripeClientFor({ DEPLOYMENT: "preview", STRIPE_MODE: "mock" })).toBeNull();
    expect(stripeClientFor({ DEPLOYMENT: "preview", STRIPE_MODE: "mock", CARD_NETWORK_MODE: "simulated" })).toBeNull();
    expect(stripeClientFor({ DEPLOYMENT: "preview", STRIPE_MODE: "mock", CARD_NETWORK_MODE: "stripe" })).not.toBeNull();
  });

  it("never shares a secret with Stripe, and production refuses the public preview value", () => {
    const strong = "SYNTHETIC_simnet_0123456789abcdefghijklmnop";
    expect(usableSimNetworkSecret(strong, { deployment: "production", stripeWebhookSecret: undefined })).toBe(strong);
    expect(usableSimNetworkSecret("too-short", { deployment: "preview", stripeWebhookSecret: undefined })).toBeUndefined();
    expect(usableSimNetworkSecret(strong, { deployment: "preview", stripeWebhookSecret: strong })).toBeUndefined();
    expect(usableSimNetworkSecret(PREVIEW_SIM_NETWORK_SECRET, { deployment: "preview", stripeWebhookSecret: undefined })).toBe(PREVIEW_SIM_NETWORK_SECRET);
    expect(usableSimNetworkSecret(PREVIEW_SIM_NETWORK_SECRET, { deployment: "production", stripeWebhookSecret: undefined })).toBeUndefined();
    expect(simNetworkSecretFor({ DEPLOYMENT: "production", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: PREVIEW_SIM_NETWORK_SECRET })).toBeUndefined();
  });

  it("refuses every authorization in simulated mode when the simulated secret is missing", async () => {
    const h = paymentsHarness({ network: "simulated", simSecret: null });
    const res = await h.deliver(authEvent(), { signWith: h.secret! });
    expect(res.status).toBe(503);
  });
});

describe("simulated card network: no automatic fallback", () => {
  it("a Stripe error while minting stays an error: no simulated card, still stripe mode, simulated signatures still refused", async () => {
    const h = paymentsHarness({ network: "stripe" });
    h.stripe.fault = "error";
    await expect(h.payments.mintCard(chairsMandate())).rejects.toBeInstanceOf(StripeApiError);
    expect(h.payments.network).toBe("stripe");
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
    const simCards = await h.d1.prepare("SELECT COUNT(*) AS n FROM payment_simulated_cards").first<{ n: number }>();
    expect(simCards?.n).toBe(0);
    expect((await h.deliver(authEvent(), { signWith: h.simSecret! })).status).toBe(401);
    // And a retry once Stripe is back still goes to Stripe.
    h.stripe.fault = "none";
    const card = await h.payments.mintCard(chairsMandate());
    expect(card.card_ref).toMatch(/^ic_SYNTHETIC_mock_/);
    expect(h.stripe.calls.filter((c) => c.op === "createCard")).toHaveLength(2);
  });

  it("a Stripe test-helper failure in the sim-acquirer is a 502 error and never reaches the simulated network", async () => {
    let simulatedCalls = 0;
    const stripe = new MockStripeTestHelpers(() => {
      throw new Error("synthetic Stripe outage");
    });
    const res = await charge(stripe, authorizeRequest("ic_SYNTHETIC_single_use_0001"));
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ status: "error" });
    // The simulated network is a separate backend that only CARD_NETWORK_MODE=simulated selects.
    const { backendFor } = await import("../../../sim-acquirer/src/index.js");
    const env = { DEPLOYMENT: "preview", CARD_NETWORK_MODE: "stripe", SIM_ACQUIRER_MODE: "mock", SIM_NETWORK_WEBHOOK_SECRET: PREVIEW_SIM_NETWORK_SECRET, AUTHORITY: { fetch: async () => (simulatedCalls++, new Response("{}")) } };
    expect(backendFor(env)).toBeInstanceOf(MockStripeTestHelpers);
    expect(simulatedCalls).toBe(0);
  });

  it("a kill switch freeze that fails at Stripe is recorded as a failure, not done on the simulated network", async () => {
    const h = paymentsHarness({ network: "stripe", freezeTimeoutMs: 50 });
    await h.payments.mintCard(chairsMandate());
    h.stripe.fault = "error";
    expect((await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: ENGAGE })).status).toBe(201);
    const receipt = h.receipts.records.find((r) => r.event === "kill_switch_changed");
    expect(receipt?.checks).toContainEqual({ check: "kill_switch.cards_frozen", result: "fail" });
    expect(receipt).toMatchObject({ card_network: "stripe_issuing_sandbox", card_network_label: "Stripe Issuing sandbox" });
    const simCards = await h.d1.prepare("SELECT COUNT(*) AS n FROM payment_simulated_cards").first<{ n: number }>();
    expect(simCards?.n).toBe(0);
  });
});

describe("simulated card network: a mode mismatch is refused", () => {
  it("simulated mode 401s a Stripe-signed event; stripe mode 401s a simulated-signed one", async () => {
    const sim = paymentsHarness({ network: "simulated" });
    expect((await sim.deliver(authEvent(), { signWith: sim.secret! })).status).toBe(401);
    const stripe = paymentsHarness({ network: "stripe" });
    expect((await stripe.deliver(authEvent(), { signWith: stripe.simSecret! })).status).toBe(401);
  });

  it("the sim-acquirer reports an authority in stripe mode as an error, not a decline", async () => {
    const h = paymentsHarness({ network: "stripe" });
    const card = await h.payments.mintCard(chairsMandate());
    const res = await charge(network(h), authorizeRequest(card.card_ref));
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ status: "error" });
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("open");
  });

  it("a card minted on the other network is declined as unknown, and its mandate can't be re-minted across networks", async () => {
    const h = paymentsHarness({ network: "stripe" });
    const stripeCard = await h.payments.mintCard(chairsMandate());
    // Same database, redeployed with CARD_NETWORK_MODE = "simulated".
    const switched = new Payments({ db: h.d1, core: new Store(h.d1), network: "simulated", stripe: h.stripe, webhookSecret: h.secret, simNetworkSecret: h.simSecret, cardholder: undefined, now: () => h.clock.now, ids: counterIds(), receipts: h.receipts, versions: { policy_version: "juniper-bakery-2026.12", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" } });
    await expect(switched.mintCard(chairsMandate())).rejects.toThrow(/other card network/);
    const background: Promise<unknown>[] = [];
    const { signStripePayload } = await import("../src/signature.js");
    const body = authEvent({ card: stripeCard.card_ref, authorization: "iauth_SYNTHETIC_cross_01" });
    const res = await switched.webhook(new Request("https://spendwrit-buyer.pages.dev/api/stripe/issuing-authorization", { method: "POST", headers: { "stripe-signature": await signStripePayload(body, h.simSecret!, Math.floor(h.clock.now / 1000)) }, body }), (w) => background.push(w));
    expect(await res.json()).toEqual({ approved: false });
    await Promise.all(background);
    const [record] = await switched.store.decisions("iauth_SYNTHETIC_cross_01");
    expectSchema("webhook-decision", record);
    expect(record).toMatchObject({ reason_code: "WEBHOOK_DECLINE_UNKNOWN_CARD", card_network: "simulated", checks: { mandate: "fail" } });
    expect((await h.payments.store.card(stripeCard.card_ref))?.state).toBe("open");
  });
});

describe("simulated card network: WS5 acceptance tests, end to end through the sim-acquirer", () => {
  it("mints a synthetic card with the same spending controls and no Stripe call, labelled on the receipt", async () => {
    const { h, card } = await simulatedSetup();
    expect(card.card_ref).toMatch(/^ic_SIMNET_[0-9a-f]{24}$/);
    expect(h.stripe.calls).toEqual([]);
    const issuer = h.payments.issuer as unknown as { card(id: string): Promise<Record<string, unknown> | null> };
    expect(await issuer.card(card.card_ref)).toMatchObject({ status: "active", spending_controls: spendingControlsFor(chairsMandate()), lifecycle_controls: { cancel_after: { payment_count: 1 } }, metadata: { spendwrit_mandate_id: "mdc_chairs_0001", card_network: "simulated", synthetic: "true" } });
    expect(await h.payments.store.card(card.card_ref)).toMatchObject({ card_network: "simulated", state: "open", amount_minor: 478080 });
    const minted = h.receipts.records.find((r) => r.event === "card_minted");
    expect(minted).toMatchObject({ card_network: "simulated", card_network_label: "Simulated card network" });
    // Idempotent per mandate, like Stripe's idempotency key.
    expect((await h.payments.mintCard(chairsMandate())).card_ref).toBe(card.card_ref);
  });

  it("happy path: approves the exact mandate amount at the mandate's merchant, with every check run", async () => {
    const { h, card, net } = await simulatedSetup();
    const res = await charge(net, authorizeRequest(card.card_ref));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "approved", simulated: true, synthetic: true, card_network: "simulated", card_network_label: SIMULATED_CARD_NETWORK_LABEL });
    const ref = res.json.authorization_ref as string;
    expect(ref).toMatch(/^iauth_SIMNET_[0-9a-f]{24}$/);
    const [record] = await decisions(h, ref);
    expect(record).toMatchObject({
      decision: "approve",
      reason_code: "WEBHOOK_APPROVED",
      card_network: "simulated",
      mandate_id: "mdc_chairs_0001",
      expected_merchant_id: "spendwrit-supplier-a",
      merchant: { merchant_id: "spendwrit-supplier-a", network_id: "SYNTHA0001" },
      amount: { amount_minor: 478080, currency: "USD" },
      checks: { amount: "pass", merchant: "pass", mandate: "pass", nonce: "pass", kill_switch: "pass" }
    });
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("used");
    const receipt = h.receipts.records.find((r) => r.event === "authorization_decided");
    expect(receipt).toMatchObject({ reason_codes: ["WEBHOOK_APPROVED"], card_network: "simulated", card_network_label: CARD_NETWORK_LABELS.simulated, subject: { authorization_ref: ref } });
    expect(h.stripe.calls).toEqual([]);
  });

  it("over-mandate declined (and leaves the nonce unused); wrong currency and another merchant declined", async () => {
    const { h, card, net } = await simulatedSetup();
    const over = await charge(net, authorizeRequest(card.card_ref, { amount: { amount_minor: 478180, currency: "USD" } }));
    expect(over.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, over.json.authorization_ref as string))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH", checks: { amount: "fail", nonce: "not_run" }, card_network: "simulated" });
    const eur = await charge(net, authorizeRequest(card.card_ref, { amount: { amount_minor: 478080, currency: "EUR" } }));
    expect(eur.json).toMatchObject({ status: "declined" });
    const other = await charge(net, authorizeRequest(card.card_ref, { merchant: { ...AUTHORIZE_FIXTURE.merchant, merchant_id: "spendwrit-supplier-b", network_id: "SYNTHB0001", name: "SUPPLIER B SYNTH" } }));
    expect(other.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, other.json.authorization_ref as string))[0]?.reason_code).toBe("WEBHOOK_DECLINE_MERCHANT_MISMATCH");
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("open");
    expect((await charge(net, authorizeRequest(card.card_ref))).json).toMatchObject({ status: "approved" });
  });

  it("replay declined: a second charge on the used card is declined; a retry of the same request gets the same answer", async () => {
    const { h, card, net } = await simulatedSetup();
    const first = authorizeRequest(card.card_ref);
    const ok = await charge(net, first);
    expect(ok.json).toMatchObject({ status: "approved" });
    expect((await charge(net, first)).json).toEqual(ok.json);
    h.clock.now += 1000;
    const again = await charge(net, authorizeRequest(card.card_ref));
    expect(again.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, again.json.authorization_ref as string))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_NONCE_REPLAYED", checks: { nonce: "fail" } });
    // A retry that reaches a fresh sim-acquirer isolate re-sends the event: declined, never a second charge.
    expect((await charge(network(h), first)).json).toMatchObject({ status: "declined", authorization_ref: ok.json.authorization_ref });
  });

  it("timeout declines: the authority's deadline declines by default, and so does no answer within the network's 2 s", async () => {
    const { h, card, net } = await simulatedSetup({ deadlineMs: 30 });
    const original = h.payments.store.cardForAuthorization.bind(h.payments.store);
    h.payments.store.cardForAuthorization = async (ref) => {
      await new Promise((r) => setTimeout(r, 120));
      return original(ref);
    };
    const res = await charge(net, authorizeRequest(card.card_ref));
    expect(res.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, res.json.authorization_ref as string))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_TIMEOUT", default_applied: true, card_network: "simulated" });
    await new Promise((r) => setTimeout(r, 150));
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("open");

    const hanging = new SimulatedCardNetwork({ fetch: (_url, init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))) }, h.simSecret!, () => h.clock.now, 40);
    expect((await charge(hanging, authorizeRequest(card.card_ref))).json).toMatchObject({ status: "declined" });
  });

  it("an expired mandate is declined", async () => {
    const { h, card, net } = await simulatedSetup();
    h.clock.now = Date.parse("2027-01-13T17:30:00Z");
    const res = await charge(net, authorizeRequest(card.card_ref));
    expect(res.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, res.json.authorization_ref as string))[0]?.reason_code).toBe("WEBHOOK_DECLINE_MANDATE_INVALID");
  });

  it("kill switch: revokes, records each simulated freeze, labels the receipt, then every charge is declined", async () => {
    const { h, card: chairs, net } = await simulatedSetup();
    const desk = await h.payments.mintCard(chairsMandate({ mandate_id: "mdc_desk_0002", nonce: "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtZGVzay0wMDAy", amount: { amount_minor: 12999, currency: "USD" } }));
    const started = Date.now();
    const key = newRequestId();
    const res = await h.call("POST", "/api/kill-switch", { key, body: ENGAGE });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.status).toBe(201);
    const state = await h.call("GET", "/api/kill-switch");
    expectSchema("kill-switch", state.json);
    expect(state.json).toMatchObject({ active: true, frozen_cards: 2, revoked_mandates: 2 });
    const issuer = h.payments.issuer as unknown as { card(id: string): Promise<Record<string, unknown> | null> };
    for (const ref of [chairs.card_ref, desk.card_ref]) {
      expect(await h.payments.store.card(ref)).toMatchObject({ state: "revoked", stripe_status: "inactive" });
      expect(await issuer.card(ref)).toMatchObject({ status: "inactive", frozen_at: expect.stringMatching(/Z$/) });
    }
    const receipt = h.receipts.records.find((r) => r.event === "kill_switch_changed");
    expect(receipt).toMatchObject({ receipt_id: res.json?.receipt_id, card_network: "simulated", card_network_label: "Simulated card network" });
    expect(receipt?.checks).toContainEqual({ check: "kill_switch.cards_frozen", result: "pass" });
    expect(h.stripe.calls).toEqual([]);

    const after = await charge(net, authorizeRequest(chairs.card_ref));
    expect(after.json).toMatchObject({ status: "declined" });
    expect((await decisions(h, after.json.authorization_ref as string))[0]).toMatchObject({ reason_code: "WEBHOOK_DECLINE_KILL_SWITCH", checks: { kill_switch: "fail" } });
    await expect(h.payments.mintCard(chairsMandate({ mandate_id: "mdc_new_0003", nonce: "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtbmV3LTAwMDM" }))).rejects.toBeInstanceOf(MintRefused);
  });

  it("bad signatures are still 401: a tampered body or a stale timestamp from the simulated network decides nothing", async () => {
    const { h, card } = await simulatedSetup();
    const body = authEvent({ card: card.card_ref });
    expect((await h.deliver(body, { tamper: (b) => b.replace("478080", "4780") })).status).toBe(401);
    expect((await h.deliver(body, { signedAt: Math.floor(h.clock.now / 1000) - 301 })).status).toBe(401);
    expect((await h.deliver(body, { header: null })).status).toBe(401);
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("open");
    expect((await h.deliver(body)).json).toEqual({ approved: true });
  });

  it("labels every authority API response with the network", async () => {
    const sim = paymentsHarness({ network: "simulated" });
    for (const res of [await sim.call("GET", "/api/kill-switch"), await sim.call("GET", "/api/nothing-here")]) {
      expect(res.headers.get("spendwrit-card-network")).toBe("simulated");
      expect(res.headers.get("spendwrit-card-network-label")).toBe("Simulated card network");
    }
    expect(sim.payments.networkHeaders()).toEqual({ "spendwrit-card-network": "simulated", "spendwrit-card-network-label": "Simulated card network" });
    expect(paymentsHarness({ network: "stripe" }).payments.networkHeaders()).toEqual({ "spendwrit-card-network": "stripe_issuing_sandbox", "spendwrit-card-network-label": "Stripe Issuing sandbox" });
    expect(paymentsHarness({ network: null }).payments.networkHeaders()).toEqual({ "spendwrit-card-network": "unset" });
  });
});

describe("simulated card network: review fixes (#36)", () => {
  async function decisionCount(h: Harness): Promise<number> {
    await h.settle();
    return (await h.d1.prepare("SELECT COUNT(*) AS n FROM payment_webhook_decisions").first<{ n: number }>())?.n ?? -1;
  }

  it("a reused idempotency key with another charge is refused (409) and never approved; the same charge gets the stored decision", async () => {
    const { h, card, net } = await simulatedSetup();
    const first = authorizeRequest(card.card_ref);
    const ok = await charge(net, first);
    expect(ok.json).toMatchObject({ status: "approved" });
    const before = await decisionCount(h);
    for (const forged of [
      { ...first, amount: { amount_minor: 99999999, currency: "USD" as const } },
      { ...first, card_ref: "ic_SIMNET_000000000000000000000000" as const },
      { ...first, merchant: { ...first.merchant, merchant_id: "spendwrit-supplier-b", network_id: "SYNTHB0001", name: "SUPPLIER B SYNTH" } }
    ]) {
      const res = await charge(net, forged);
      expect(res.status).toBe(409);
      expect(res.json.status).toBe("error");
    }
    expect(await decisionCount(h)).toBe(before);
    expect((await charge(net, first)).json).toEqual(ok.json);
    expect(await decisionCount(h)).toBe(before);
  });

  it("enforces the card's merchant category and country locks before the webhook, as Stripe would", async () => {
    const { h, card, net } = await simulatedSetup();
    const cases: Partial<AuthorizeRequest>[] = [
      { merchant: { ...AUTHORIZE_FIXTURE.merchant, category_code: "5999" } },
      { merchant: { ...AUTHORIZE_FIXTURE.merchant, country: "RU" } },
      { merchant: { ...AUTHORIZE_FIXTURE.merchant, category_code: "5999", country: "RU" } }
    ];
    for (const overrides of cases) {
      const res = await charge(net, authorizeRequest(card.card_ref, overrides));
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ status: "declined", network_decline_reason: "spending_controls", card_network: "simulated" });
      // Stripe would not have called the webhook: no decision record, nonce untouched.
      expect(await decisions(h, res.json.authorization_ref as string)).toEqual([]);
    }
    expect((await h.payments.store.card(card.card_ref))?.state).toBe("open");
    // A forged event whose category disagrees with its MCC is declined at the network too.
    const forged = authEvent({ card: card.card_ref, category_code: "5999", authorization: "iauth_SYNTHETIC_forged_mcc" });
    expect((await h.deliver(forged)).json).toEqual({ approved: false, network_decline: "spending_controls" });
    // The right category and country still reach the webhook and are approved.
    const good = await charge(net, authorizeRequest(card.card_ref));
    expect(good.json).toMatchObject({ status: "approved" });
    expect(good.json).not.toHaveProperty("network_decline_reason");
  });

  it("stripe mode has no network spending-control step: Stripe does that, and the webhook decides as before", async () => {
    const h = paymentsHarness({ network: "stripe" });
    const card = await h.payments.mintCard(chairsMandate());
    const res = await h.deliver(authEvent({ card: card.card_ref, category_code: "5999", authorization: "iauth_SYNTHETIC_stripe_5999" }));
    expect(res.json).toEqual({ approved: true });
  });

  it("every card_minted and authorization_decided receipt and every webhook decision carries card_network, in both modes", async () => {
    for (const mode of ["stripe", "simulated"] as const) {
      const h = paymentsHarness({ network: mode });
      const card = await h.payments.mintCard(chairsMandate());
      const deliveries = [
        authEvent({ card: card.card_ref, amount: 478180, authorization: "iauth_SYNTHETIC_cn_over" }),
        authEvent({ card: card.card_ref, network_id: "SYNTHB0001", authorization: "iauth_SYNTHETIC_cn_merchant" }),
        authEvent({ card: "ic_SYNTHETIC_unknown_card", authorization: "iauth_SYNTHETIC_cn_unknown" }),
        authEvent({ card: card.card_ref, authorization: "iauth_SYNTHETIC_cn_ok" }),
        authEvent({ card: card.card_ref, authorization: "iauth_SYNTHETIC_cn_replay" })
      ];
      for (const body of deliveries) await h.deliver(body);
      await h.settle();
      const expected = mode === "stripe" ? "stripe_issuing_sandbox" : "simulated";
      const { results } = await h.d1.prepare("SELECT record_json FROM payment_webhook_decisions").all<{ record_json: string }>();
      expect(results).toHaveLength(deliveries.length);
      for (const r of results) {
        const record = JSON.parse(r.record_json) as WebhookDecision;
        expectSchema("webhook-decision", record);
        expect(record.card_network).toBe(expected);
      }
      const marked = h.receipts.records.filter((r) => r.event === "card_minted" || r.event === "authorization_decided");
      expect(marked.filter((r) => r.event === "authorization_decided")).toHaveLength(deliveries.length - 1);
      for (const r of marked) expect(r).toMatchObject({ card_network: expected, card_network_label: CARD_NETWORK_LABELS[expected] });
    }
  });

  it("after a mode change the kill switch reports a card it can't freeze on the other network as not frozen", async () => {
    const h = paymentsHarness({ network: "stripe" });
    await h.payments.mintCard(chairsMandate());
    const switched = paymentsHarness({ network: "simulated" });
    const simulatedPayments = new Payments({ db: h.d1, core: new Store(h.d1), network: "simulated", stripe: null, webhookSecret: h.secret, simNetworkSecret: h.simSecret, cardholder: undefined, now: () => h.clock.now, ids: counterIds(), receipts: switched.receipts, versions: { policy_version: "juniper-bakery-2026.12", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" } });
    await simulatedPayments.mintCard(chairsMandate({ mandate_id: "mdc_desk_0002", nonce: "c3ludGhldGljLW1hbmRhdGUtbm9uY2UtZGVzay0wMDAy", amount: { amount_minor: 12999, currency: "USD" } }));
    const persona = { actor_id: "usr_SYNTHETIC_owner", org_id: chairsMandate().org_id, role: "owner" } as Parameters<typeof simulatedPayments.killSwitch.set>[0];
    const res = await simulatedPayments.killSwitch.set(persona, newRequestId(), ENGAGE);
    expect(res.status).toBe(201);
    const receipt = switched.receipts.records.find((r) => r.event === "kill_switch_changed");
    expect(receipt?.checks.filter((c) => c.check === "kill_switch.card_frozen")).toEqual([
      { check: "kill_switch.card_frozen", result: "pass" },
      { check: "kill_switch.card_frozen", result: "fail" }
    ]);
    expect(receipt?.checks).toContainEqual({ check: "kill_switch.cards_frozen", result: "fail" });
    expect(h.stripe.calls.filter((c) => c.op !== "createCard")).toEqual([]);
  });
});
