/**
 * Card minting, the Stripe client and the signature check. Stripe is mocked (no network, no keys);
 * every card, key and amount is SYNTHETIC.
 */
import { describe, expect, it } from "vitest";
import { MintRefused } from "../src/cards.js";
import { signStripePayload, verifyStripeSignature } from "../src/signature.js";
import { formEncode, HttpStripeIssuingClient, isStripeTestKey, STRIPE_API_VERSION, StripeApiError } from "../src/stripe.js";
import { chairsMandate, newRequestId, paymentsHarness, STEP_UP, T0 } from "./helpers.js";

// Built at run time so no key-shaped literal sits in the repo; not a real key.
const FAKE_TEST_KEY = ["sk", "test", "SYNTHETIC0000notreal"].join("_");
const FAKE_LIVE_KEY = ["sk", "live", "SYNTHETIC0000notreal"].join("_");
const FAKE_PUBLISHABLE_KEY = ["pk", "test", "SYNTHETIC0000"].join("_");

describe("mintSingleUseCard", () => {
  it("mints one single-use card capped at the mandate amount, locked to the merchant category and country", async () => {
    const h = paymentsHarness();
    const card = await h.payments.mintCard(chairsMandate());
    expect(card).toEqual({ card_ref: "ic_SYNTHETIC_mock_0001", card_kind: "single_use", mandate_id: "mdc_chairs_0001", expires_at: "2027-01-13T17:30:00Z", synthetic: true });
    const [call] = h.stripe.calls;
    expect(call?.op).toBe("createCard");
    expect(call?.args[1]).toBe("spendwrit-card-mdc_chairs_0001");
    expect(call?.args[0]).toEqual({
      cardholder: "ich_SYNTHETIC_juniper",
      currency: "usd",
      type: "virtual",
      status: "active",
      spending_controls: {
        spending_limits: [
          { amount: 478080, interval: "per_authorization" },
          { amount: 478080, interval: "all_time" }
        ],
        allowed_categories: ["office_and_commercial_furniture"],
        allowed_merchant_countries: ["US"]
      },
      lifecycle_controls: { cancel_after: { payment_count: 1 } },
      metadata: { spendwrit_mandate_id: "mdc_chairs_0001", spendwrit_request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", spendwrit_merchant_id: "spendwrit-supplier-a", synthetic: "true" }
    });
    expect(await h.payments.store.card(card.card_ref)).toMatchObject({ state: "open", amount_minor: 478080, currency: "USD", merchant_id: "spendwrit-supplier-a", merchant_network_id: "SYNTHA0001" });
    expect(h.receipts.records.map((r) => r.event)).toEqual(["card_minted"]);
  });

  it("is idempotent per mandate and refuses different terms for the same mandate", async () => {
    const h = paymentsHarness();
    const a = await h.payments.mintCard(chairsMandate());
    const b = await h.payments.mintCard(chairsMandate());
    expect(b.card_ref).toBe(a.card_ref);
    expect(h.stripe.calls).toHaveLength(1);
    await expect(h.payments.mintCard(chairsMandate({ amount: { amount_minor: 478081, currency: "USD" } }))).rejects.toBeInstanceOf(MintRefused);
  });

  it("refuses open mandates, floats, unsupported currencies, expired mandates and non-synthetic merchants", async () => {
    const h = paymentsHarness();
    const refused = [
      chairsMandate({ mandate_id: "mdo_flour_0001" as never }),
      chairsMandate({ amount: { amount_minor: 4780.8, currency: "USD" } }),
      chairsMandate({ amount: { amount_minor: 0, currency: "USD" } }),
      chairsMandate({ amount: { amount_minor: 12000, currency: "JPY" } }),
      chairsMandate({ expires_at: new Date(T0 - 1000).toISOString() }),
      chairsMandate({ merchant: { merchant_id: "spendwrit-supplier-a", network_id: "1234567890" } })
    ];
    for (const input of refused) {
      await expect(h.payments.mintCard(input)).rejects.toBeInstanceOf(MintRefused);
    }
    expect(h.stripe.calls).toHaveLength(0);
  });

  it("leaves no card row when Stripe fails (the webhook would decline an unknown card)", async () => {
    const h = paymentsHarness();
    h.stripe.fault = "error";
    await expect(h.payments.mintCard(chairsMandate())).rejects.toBeInstanceOf(StripeApiError);
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
  });
});

describe("mintSingleUseCard and the kill switch", () => {
  it("refuses to mint while the kill switch is engaged, without calling Stripe", async () => {
    const h = paymentsHarness();
    const engaged = await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { action: "engage", step_up: STEP_UP } });
    expect(engaged.status).toBe(201);
    await expect(h.payments.mintCard(chairsMandate())).rejects.toThrow(/kill switch is engaged/);
    expect(h.stripe.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
    expect(h.receipts.records.map((r) => r.event)).not.toContain("card_minted");
  });

  it("writes no row and freezes the new card when the kill switch is engaged while Stripe mints it", async () => {
    const h = paymentsHarness();
    const createCard = h.stripe.createCard.bind(h.stripe);
    h.stripe.createCard = async (params, key) => {
      const card = await createCard(params, key);
      expect((await h.call("POST", "/api/kill-switch", { key: newRequestId(), body: { action: "engage", step_up: STEP_UP } })).status).toBe(201);
      return card;
    };
    await expect(h.payments.mintCard(chairsMandate())).rejects.toBeInstanceOf(MintRefused);
    expect(await h.payments.store.cardByMandate("mdc_chairs_0001")).toBeNull();
    expect(h.stripe.calls.filter((c) => c.op === "setCardStatus").map((c) => c.args)).toEqual([["ic_SYNTHETIC_mock_0001", "inactive"]]);
  });
});

describe("HttpStripeIssuingClient (fake fetch, no network)", () => {
  it("refuses anything but a Stripe test key, without echoing the key", () => {
    for (const key of [undefined, "", FAKE_LIVE_KEY, FAKE_PUBLISHABLE_KEY]) {
      let message = "";
      try {
        new HttpStripeIssuingClient(key);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/test key/);
      if (key) expect(message).not.toContain(key);
    }
    expect(isStripeTestKey(FAKE_TEST_KEY)).toBe(true);
    expect(isStripeTestKey(["rk", "test", "SYNTHETIC0000"].join("_"))).toBe(true);
  });

  it("posts form-encoded params with the pinned Stripe-Version and an idempotency key", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ id: "ic_SYNTHETIC_http_01", object: "issuing.card", status: "active", livemode: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new HttpStripeIssuingClient(FAKE_TEST_KEY, fetcher);
    const card = await client.createCard({ cardholder: "ich_SYNTHETIC_juniper", currency: "usd", type: "virtual", status: "active", spending_controls: { spending_limits: [{ amount: 478080, interval: "all_time" }] }, lifecycle_controls: { cancel_after: { payment_count: 1 } }, metadata: { synthetic: "true" } }, "spendwrit-card-mdc_chairs_0001");
    expect(card).toEqual({ id: "ic_SYNTHETIC_http_01", status: "active" });
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(seen[0]!.url).toBe("https://api.stripe.com/v1/issuing/cards");
    expect(headers["stripe-version"]).toBe(STRIPE_API_VERSION);
    expect(headers["idempotency-key"]).toBe("spendwrit-card-mdc_chairs_0001");
    expect(decodeURIComponent(seen[0]!.init.body as string)).toContain("spending_controls[spending_limits][0][amount]=478080");
    expect(decodeURIComponent(seen[0]!.init.body as string)).toContain("lifecycle_controls[cancel_after][payment_count]=1");
  });

  it("rejects a live-mode object and surfaces Stripe errors by status and code only", async () => {
    const live = new HttpStripeIssuingClient(FAKE_TEST_KEY, (async () => new Response(JSON.stringify({ id: "ic_SYNTHETIC_live_01", status: "inactive", livemode: true }))) as unknown as typeof fetch);
    await expect(live.setCardStatus("ic_SYNTHETIC_live_01", "inactive")).rejects.toThrow(/livemode_object/);
    const failing = new HttpStripeIssuingClient(FAKE_TEST_KEY, (async () => new Response(JSON.stringify({ error: { code: "resource_missing" } }), { status: 404 })) as unknown as typeof fetch);
    await expect(failing.setCardStatus("ic_SYNTHETIC_gone_01", "inactive")).rejects.toThrow("stripe answered 404 (resource_missing)");
  });

  it("form-encodes nested objects and arrays the way Stripe expects", () => {
    expect(decodeURIComponent(formEncode({ a: 1, b: { c: ["x", "y"] } }))).toBe("a=1&b[c][0]=x&b[c][1]=y");
  });
});

describe("verifyStripeSignature", () => {
  const secret = "whsec_SYNTHETIC_signature_test";
  const now = Math.floor(T0 / 1000);

  it("accepts any matching v1 entry and ignores other schemes", async () => {
    const good = await signStripePayload("{}", secret, now);
    const v1 = good.split(",")[1]!;
    expect(await verifyStripeSignature("{}", `t=${now},v0=abc,v1=${"0".repeat(64)},${v1}`, secret, now)).toEqual({ ok: true, timestamp: now });
  });

  it("refuses a signature outside the 5-minute tolerance, either way", async () => {
    expect(await verifyStripeSignature("{}", await signStripePayload("{}", secret, now - 301), secret, now)).toEqual({ ok: false, reason: "outside_tolerance" });
    expect(await verifyStripeSignature("{}", await signStripePayload("{}", secret, now + 301), secret, now)).toEqual({ ok: false, reason: "outside_tolerance" });
  });

  it("refuses a header with two timestamps or no v1", async () => {
    expect((await verifyStripeSignature("{}", `t=${now},t=${now},v1=${"0".repeat(64)}`, secret, now)).ok).toBe(false);
    expect((await verifyStripeSignature("{}", `t=${now}`, secret, now)).ok).toBe(false);
  });
});
