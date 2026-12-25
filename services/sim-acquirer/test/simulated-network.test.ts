/**
 * Sim-acquirer, simulated card network (CARD_NETWORK_MODE = "simulated"): the event it builds, the
 * Stripe-style signature, and which backend each configuration selects. The end-to-end acceptance
 * tests against the authority are in services/authority/payments/test/simulated-network.test.ts.
 * SYNTHETIC data only; secrets are made at test time.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthorizeRequest } from "@spendwrit/contracts";
import { PREVIEW_SIM_NETWORK_SECRET as AUTHORITY_PREVIEW_SECRET, SIMULATED_CARD_NETWORK_LABEL as AUTHORITY_LABEL } from "../../authority/payments/src/network.js";
import { verifyStripeSignature } from "../../authority/payments/src/signature.js";
import { WEBHOOK_PATH } from "../../authority/payments/src/webhook.js";
import { backendFor } from "../src/index.js";
import { AUTHORITY_WEBHOOK_PATH, chargeFingerprint, MAX_REMEMBERED_KEYS, PREVIEW_SIM_NETWORK_SECRET, SIMULATED_CARD_NETWORK_LABEL, SimulatedCardNetwork, simulatedAuthorizationEvent, simulatedAuthorizationId, usableSimNetworkSecret } from "../src/simulated.js";
import { MockStripeTestHelpers } from "../src/stripe.js";

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/contracts/fixtures/valid/authorize-request/chairs-supplier-a.json"), "utf8")) as AuthorizeRequest;
const SECRET = `SYNTHETIC_simnet_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
const NOW = Date.parse("2027-01-12T17:43:00Z");

describe("simulated card network: the event and its signature", () => {
  it("builds a Stripe-shaped issuing_authorization.request from the supplier's request (sandbox, synthetic)", async () => {
    const fingerprint = await chargeFingerprint(FIXTURE);
    const id = await simulatedAuthorizationId(FIXTURE.idempotency_key, fingerprint);
    expect(id).toMatch(/^iauth_SIMNET_[0-9a-f]{24}$/);
    expect(await simulatedAuthorizationId(FIXTURE.idempotency_key, fingerprint)).toBe(id);
    expect(await simulatedAuthorizationId(FIXTURE.idempotency_key, await chargeFingerprint({ ...FIXTURE, amount: { amount_minor: 1, currency: "USD" } }))).not.toBe(id);
    const event = simulatedAuthorizationEvent(FIXTURE, id, Math.floor(NOW / 1000)) as { type: string; livemode: boolean; data: { object: Record<string, unknown> } };
    expect(event).toMatchObject({ type: "issuing_authorization.request", livemode: false, api_version: "2026-12-16.endive" });
    expect(event.data.object).toMatchObject({
      id,
      object: "issuing.authorization",
      livemode: false,
      card: { id: FIXTURE.card_ref },
      merchant_data: { name: "SUPPLIER A SYNTH", network_id: "SYNTHA0001", category_code: "5021", category: "office_and_commercial_furniture", country: "US" },
      pending_request: { amount: 478080, currency: "usd" },
      metadata: { spendwrit_card_network: "simulated" }
    });
    expect(JSON.stringify(event)).not.toContain(FIXTURE.mandate_id);
    expect(simulatedAuthorizationEvent({ ...FIXTURE, merchant: { ...FIXTURE.merchant, category_code: "0001" } }, id, 0)).toBeNull();
  });

  it("signs exactly as Stripe does, so the authority's unchanged verifier accepts it, at the authority's webhook path", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const net = new SimulatedCardNetwork({ fetch: async (url, init) => (seen.push({ url, init }), new Response(JSON.stringify({ approved: true }), { status: 200 })) }, SECRET, () => NOW);
    const res = await net.authorize(FIXTURE);
    expect(res).toMatchObject({ status: 200, body: { status: "approved", simulated: true, card_network: "simulated", card_network_label: "Simulated card network" } });
    expect(AUTHORITY_WEBHOOK_PATH).toBe(WEBHOOK_PATH);
    expect(new URL(seen[0]!.url).pathname).toBe(WEBHOOK_PATH);
    const headers = seen[0]!.init.headers as Record<string, string>;
    const ok = await verifyStripeSignature(seen[0]!.init.body as string, headers["stripe-signature"]!, SECRET, Math.floor(NOW / 1000));
    expect(ok.ok).toBe(true);
    const wrong = await verifyStripeSignature(seen[0]!.init.body as string, headers["stripe-signature"]!, `${SECRET}x`, Math.floor(NOW / 1000));
    expect(wrong.ok).toBe(false);
  });

  it("treats anything but {approved: true} as a decline, and a 401/503 as an error (mode or secret mismatch)", async () => {
    const answer = (status: number, body: unknown) => new SimulatedCardNetwork({ fetch: async () => new Response(JSON.stringify(body), { status }) }, SECRET, () => NOW);
    expect((await answer(200, { approved: false }).authorize(FIXTURE)).body).toMatchObject({ status: "declined" });
    expect((await answer(200, { approved: "yes" }).authorize(FIXTURE)).body).toMatchObject({ status: "declined" });
    expect((await answer(500, { approved: true }).authorize(FIXTURE)).body).toMatchObject({ status: "declined" });
    for (const status of [401, 503]) {
      const res = await answer(status, { approved: false }).authorize(FIXTURE);
      expect(res).toMatchObject({ status: 502, body: { status: "error" } });
    }
    const broken = new SimulatedCardNetwork({ fetch: async () => Promise.reject(new TypeError("synthetic binding failure")) }, SECRET, () => NOW);
    expect(await broken.authorize(FIXTURE)).toMatchObject({ status: 502, body: { status: "error" } });
  });

  it("uses the same label and preview value as the authority", () => {
    expect(SIMULATED_CARD_NETWORK_LABEL).toBe("Simulated card network");
    expect(SIMULATED_CARD_NETWORK_LABEL).toBe(AUTHORITY_LABEL);
    expect(PREVIEW_SIM_NETWORK_SECRET).toBe(AUTHORITY_PREVIEW_SECRET);
  });
});

describe("simulated card network: an idempotency key is bound to the exact charge", () => {
  /** An authority stand-in that counts deliveries and answers with `approved` (or waits for `gate`). */
  function counting(approved: () => boolean, gate?: Promise<void>) {
    const calls: string[] = [];
    const net = new SimulatedCardNetwork(
      {
        fetch: async (_url, init) => {
          calls.push(init.body as string);
          if (gate) await gate;
          return new Response(JSON.stringify({ approved: approved() }), { status: 200 });
        }
      },
      SECRET,
      () => NOW
    );
    return { net, calls };
  }

  it("refuses the same key with another amount, card, currency, merchant or mandate (409), without asking the authority", async () => {
    const { net, calls } = counting(() => true);
    const first = await net.authorize(FIXTURE);
    expect(first.body).toMatchObject({ status: "approved" });
    const variants: AuthorizeRequest[] = [
      { ...FIXTURE, amount: { amount_minor: 99999999, currency: "USD" } },
      { ...FIXTURE, card_ref: "ic_SYNTHETIC_does_not_exist" },
      { ...FIXTURE, amount: { amount_minor: FIXTURE.amount.amount_minor, currency: "EUR" } },
      { ...FIXTURE, merchant: { ...FIXTURE.merchant, merchant_id: "spendwrit-supplier-b", network_id: "SYNTHB0001" } },
      { ...FIXTURE, merchant: { ...FIXTURE.merchant, category_code: "5999" } },
      { ...FIXTURE, merchant: { ...FIXTURE.merchant, country: "RU" } },
      { ...FIXTURE, mandate_id: "mdc_some_other_mandate" }
    ];
    for (const req of variants) {
      const res = await net.authorize(req);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ status: "error" });
      expect(res.body.status).not.toBe("approved");
    }
    expect(calls).toHaveLength(1);
    // The original charge still gets its stored answer.
    expect(await net.authorize(FIXTURE)).toEqual(first);
  });

  it("the same charge under the same key returns the stored decision, never a fresh approval", async () => {
    let approve = false;
    const { net, calls } = counting(() => approve);
    const declined = await net.authorize(FIXTURE);
    expect(declined.body).toMatchObject({ status: "declined" });
    approve = true;
    // Fields that may differ between retries don't change the charge.
    const retry = await net.authorize({ ...FIXTURE, authorize_id: "auth_retry_0002", requested_at: "2027-01-12T17:43:05Z" });
    expect(retry).toEqual(declined);
    expect(calls).toHaveLength(1);
  });

  it("concurrent identical requests share one delivery and one answer", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let n = 0;
    const { net, calls } = counting(() => n++ === 0, gate);
    const both = Promise.all([net.authorize(FIXTURE), net.authorize(FIXTURE)]);
    open();
    const [a, b] = await both;
    expect(a).toEqual(b);
    expect(a.body).toMatchObject({ status: "approved" });
    expect(calls).toHaveLength(1);
  });

  it("does not store errors, so a retry after one is sent again; forgets the oldest key past its bound", async () => {
    let fail = true;
    const net = new SimulatedCardNetwork({ fetch: async () => (fail ? Promise.reject(new TypeError("synthetic binding failure")) : new Response(JSON.stringify({ approved: true }))) }, SECRET, () => NOW);
    expect((await net.authorize(FIXTURE)).status).toBe(502);
    fail = false;
    expect((await net.authorize(FIXTURE)).body).toMatchObject({ status: "approved" });

    let delivered = 0;
    const bounded = new SimulatedCardNetwork({ fetch: async () => (delivered++, new Response(JSON.stringify({ approved: false }))) }, SECRET, () => NOW);
    const key = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}` as AuthorizeRequest["idempotency_key"];
    for (let i = 0; i <= MAX_REMEMBERED_KEYS; i++) await bounded.authorize({ ...FIXTURE, idempotency_key: key(i) });
    expect(delivered).toBe(MAX_REMEMBERED_KEYS + 1);
    await bounded.authorize({ ...FIXTURE, idempotency_key: key(MAX_REMEMBERED_KEYS) });
    expect(delivered).toBe(MAX_REMEMBERED_KEYS + 1);
    await bounded.authorize({ ...FIXTURE, idempotency_key: key(0) });
    expect(delivered).toBe(MAX_REMEMBERED_KEYS + 2);
  });

  it("passes on a spending-controls decline from the authority as network_decline_reason", async () => {
    const net = new SimulatedCardNetwork({ fetch: async () => new Response(JSON.stringify({ approved: false, network_decline: "spending_controls" })) }, SECRET, () => NOW);
    expect((await net.authorize(FIXTURE)).body).toMatchObject({ status: "declined", network_decline_reason: "spending_controls", card_network: "simulated" });
    const plain = new SimulatedCardNetwork({ fetch: async () => new Response(JSON.stringify({ approved: false })) }, SECRET, () => NOW);
    expect((await plain.authorize(FIXTURE)).body).not.toHaveProperty("network_decline_reason");
  });
});

describe("simulated card network: configuration selects exactly one backend", () => {
  const binding = { fetch: async () => new Response(JSON.stringify({ approved: true })) };

  it("simulated mode needs the binding and a usable secret; the preview value is refused in production", () => {
    expect(backendFor({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: PREVIEW_SIM_NETWORK_SECRET, AUTHORITY: binding })).toBeInstanceOf(SimulatedCardNetwork);
    expect(backendFor({ DEPLOYMENT: "production", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SECRET, AUTHORITY: binding })).toBeInstanceOf(SimulatedCardNetwork);
    expect(backendFor({ DEPLOYMENT: "production", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: PREVIEW_SIM_NETWORK_SECRET, AUTHORITY: binding })).toBeNull();
    expect(backendFor({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: "short", AUTHORITY: binding })).toBeNull();
    expect(backendFor({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SECRET })).toBeNull();
    expect(usableSimNetworkSecret(undefined, "preview")).toBeUndefined();
  });

  it("stripe mode never yields the simulated network, whatever else is configured; no mode yields nothing", () => {
    const everything = { SIM_NETWORK_WEBHOOK_SECRET: SECRET, AUTHORITY: binding, SIM_ACQUIRER_MODE: "mock" };
    expect(backendFor({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "stripe", ...everything })).toBeInstanceOf(MockStripeTestHelpers);
    expect(backendFor({ DEPLOYMENT: "production", CARD_NETWORK_MODE: "stripe", ...everything })).toBeNull();
    expect(backendFor({ DEPLOYMENT: "preview", ...everything })).toBeNull();
    expect(backendFor({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "fallback", ...everything })).toBeNull();
  });
});
