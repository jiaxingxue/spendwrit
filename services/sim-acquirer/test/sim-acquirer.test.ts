/**
 * Sim-acquirer: passes the supplier's merchant data to the Stripe test helper and returns Stripe's
 * answer, deciding nothing; refuses to run without a test key. Stripe is mocked (no network, no
 * keys); every value is SYNTHETIC.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validatorFor } from "../../../packages/contracts/test/helpers.js";
import { MCC_TO_STRIPE_CATEGORY as AUTHORITY_MCC } from "../../authority/payments/src/mcc.js";
import { STRIPE_API_VERSION as AUTHORITY_STRIPE_VERSION } from "../../authority/payments/src/stripe.js";
import { MCC_TO_STRIPE_CATEGORY, STRIPE_API_VERSION, parseAuthorizeRequest } from "../src/authorize.js";
import worker, { handle } from "../src/index.js";
import { HttpStripeTestHelpers, KeyRefused, MockStripeTestHelpers } from "../src/stripe.js";

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/contracts/fixtures/valid/authorize-request/chairs-supplier-a.json"), "utf8")) as Record<string, unknown>;
// The supplier's idempotency key, read from the fixture (a request ID, not a secret).
const SUPPLIER_IDEMPOTENCY = FIXTURE.idempotency_key as string;
// Built at run time so no key-shaped literal sits in the repo; not a real key.
const FAKE_RESTRICTED_TEST_KEY = ["rk", "test", "SYNTHETIC0000notreal"].join("_");
const FAKE_LIVE_KEY = ["rk", "live", "SYNTHETIC0000notreal"].join("_");

function post(body: unknown, contentType = "application/json"): Request {
  return new Request("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

describe("sim-acquirer: authorize", () => {
  it("uses the contract's golden fixture as a valid request", () => {
    expect(validatorFor("authorize-request")(FIXTURE)).toBe(true);
    expect(parseAuthorizeRequest(FIXTURE)).not.toBeNull();
  });

  it("sends the supplier's merchant data and the supplier's idempotency key to the test helper, and returns Stripe's approval", async () => {
    const stripe = new MockStripeTestHelpers();
    const res = await handle(post(FIXTURE), stripe);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "approved", authorization_ref: "iauth_SYNTHETIC_sim_0001", simulated: true, synthetic: true });
    expect(stripe.calls).toEqual([
      {
        idempotencyKey: SUPPLIER_IDEMPOTENCY,
        params: {
          card: "ic_SYNTHETIC_single_use_0001",
          amount: 478080,
          currency: "usd",
          authorization_method: "online",
          merchant_data: { category: "office_and_commercial_furniture", name: "SUPPLIER A SYNTH", network_id: "SYNTHA0001", city: "Sandbox City", country: "US" }
        }
      }
    ]);
  });

  it("returns Stripe's decline unchanged (it decides nothing, even for an over-mandate amount)", async () => {
    const stripe = new MockStripeTestHelpers(() => ({ id: "iauth_SYNTHETIC_decl_01", approved: false }));
    const over = { ...FIXTURE, amount: { amount_minor: 478180, currency: "USD" } };
    const res = await handle(post(over), stripe);
    expect(await res.json()).toEqual({ status: "declined", authorization_ref: "iauth_SYNTHETIC_decl_01", simulated: true, synthetic: true });
    expect(stripe.calls[0]?.params.amount).toBe(478180);
  });

  it("forwards a retry with the same idempotency key as the same authorization", async () => {
    const stripe = new MockStripeTestHelpers();
    const a = await (await handle(post(FIXTURE), stripe)).json();
    const b = await (await handle(post(FIXTURE), stripe)).json();
    expect(b).toEqual(a);
  });

  it("reports a Stripe failure as an error (never approved)", async () => {
    const stripe = new MockStripeTestHelpers(() => {
      throw new Error("synthetic outage");
    });
    const res = await handle(post(FIXTURE), stripe);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ status: "error" });
  });

  it("refuses requests that do not match the contract", async () => {
    const stripe = new MockStripeTestHelpers();
    const bad = [
      { ...FIXTURE, simulated: false },
      { ...FIXTURE, amount: { amount_minor: 4780.8, currency: "USD" } },
      { ...FIXTURE, merchant: { ...(FIXTURE.merchant as object), network_id: "1234567890" } },
      { ...FIXTURE, extra: true },
      { ...FIXTURE, card_ref: "4242424242424242" },
      { ...FIXTURE, amount: { amount_minor: 478080, currency: "toString" } }
    ];
    for (const body of bad) expect((await handle(post(body), stripe)).status).toBe(400);
    expect((await handle(post(FIXTURE, "text/plain"), stripe)).status).toBe(415);
    expect((await handle(post("{"), stripe)).status).toBe(400);
    expect((await handle(new Request("https://sim-acquirer/authorize"), stripe)).status).toBe(405);
    expect((await handle(new Request("https://sim-acquirer/other", { method: "POST" }), stripe)).status).toBe(404);
    expect(stripe.calls).toHaveLength(0);
  });

  it("refuses an MCC it cannot map to a Stripe category", async () => {
    const res = await handle(post({ ...FIXTURE, merchant: { ...(FIXTURE.merchant as object), category_code: "0001" } }), new MockStripeTestHelpers());
    expect(res.status).toBe(422);
  });
});

describe("sim-acquirer: key handling", () => {
  it("refuses to run unless the key is a Stripe test key, and never echoes it", async () => {
    for (const env of [
      { DEPLOYMENT: "production", CARD_NETWORK_MODE: "stripe" },
      { DEPLOYMENT: "production", CARD_NETWORK_MODE: "stripe", STRIPE_SIM_ACQUIRER_KEY: FAKE_LIVE_KEY },
      { DEPLOYMENT: "production", CARD_NETWORK_MODE: "stripe", SIM_ACQUIRER_MODE: "mock" }
    ]) {
      const res = await worker.fetch(post(FIXTURE), env);
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).not.toContain("SYNTHETIC0000notreal");
    }
    expect(() => new HttpStripeTestHelpers(FAKE_LIVE_KEY)).toThrow(KeyRefused);
    expect(() => new HttpStripeTestHelpers(undefined)).toThrow(KeyRefused);
  });

  it("preview runs on the mock with no key", async () => {
    const res = await worker.fetch(post(FIXTURE), { DEPLOYMENT: "preview", CARD_NETWORK_MODE: "stripe", SIM_ACQUIRER_MODE: "mock" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "approved", simulated: true });
  });

  it("calls the test-helper endpoint with the pinned Stripe-Version and checks the answer (fake fetch)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ id: "iauth_SYNTHETIC_http_01", object: "issuing.authorization", approved: true, livemode: false, card: { id: "ic_SYNTHETIC_single_use_0001" } }));
    }) as unknown as typeof fetch;
    const stripe = new HttpStripeTestHelpers(FAKE_RESTRICTED_TEST_KEY, fetcher);
    const res = await handle(post(FIXTURE), stripe);
    expect(await res.json()).toMatchObject({ status: "approved", authorization_ref: "iauth_SYNTHETIC_http_01" });
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(seen[0]!.url).toBe("https://api.stripe.com/v1/test_helpers/issuing/authorizations");
    expect(headers["stripe-version"]).toBe(STRIPE_API_VERSION);
    expect(headers["idempotency-key"]).toBe(SUPPLIER_IDEMPOTENCY);
    const form = decodeURIComponent(seen[0]!.init.body as string);
    expect(form).toContain("merchant_data[network_id]=SYNTHA0001");
    expect(form).toContain("merchant_data[category]=office_and_commercial_furniture");
    expect(form).not.toContain("mandate");

    const liveAnswer = new HttpStripeTestHelpers(FAKE_RESTRICTED_TEST_KEY, (async () => new Response(JSON.stringify({ id: "iauth_SYNTHETIC_live_01", approved: true, livemode: true, card: "ic_SYNTHETIC_single_use_0001" }))) as unknown as typeof fetch);
    expect((await handle(post(FIXTURE), liveAnswer)).status).toBe(502);
  });

  it("keeps the same Stripe pins as the authority (MCC table and API version)", () => {
    expect(MCC_TO_STRIPE_CATEGORY).toEqual(AUTHORITY_MCC);
    expect(STRIPE_API_VERSION).toBe(AUTHORITY_STRIPE_VERSION);
  });
});
