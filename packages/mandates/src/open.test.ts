import { beforeAll, describe, expect, it } from "vitest";
import type { PurchaseMandateRar } from "@spendwrit/contracts";
import { SYNTHETIC, makeKeys, type TestKeys } from "../test/helpers.js";
import { canonicalize } from "./jcs.js";
import { b64uEncodeText } from "./encoding.js";
import { signEs256 } from "./jws.js";
import { OPEN_MANDATE_MAX_LIFETIME_SECONDS, checkOpenMandatePurchase, issueOpenMandate, presentOpenMandate, verifyOpenMandate, type IssueOpenMandateInput, type OpenMandatePurchase } from "./open.js";
import { makeDisclosure } from "./sd-jwt.js";

const SUPPLIER_C = { merchant_id: "spendwrit-supplier-c", name: "Supplier C (synthetic)", origin: "https://spendwrit-supplier-c.pages.dev" } as const;
const ISSUED_AT = 1797868800; // 2026-12-21T16:00:00Z
const DAY = 86400;

const rar: PurchaseMandateRar = {
  type: "https://spendwrit.dev/rar/purchase-mandate/v1",
  actions: ["purchase"],
  locations: [SUPPLIER_C.origin],
  identifier: "mdo_flour_weekly_01",
  merchant: SUPPLIER_C,
  category: "baking_ingredients",
  allowed_items: [{ sku: "C-FLOUR-BREAD-25KG", title: "Bread flour, 25 kg sack", max_quantity: 5 }],
  per_order_max: { amount_minor: 20000, currency: "USD" },
  period: { interval: "P7D", max_amount: { amount_minor: 20000, currency: "USD" }, max_orders: 1 },
  card: { kind: "velocity", card_ref: "ic_SYNTHETIC_velocity_flour_01", merchant_locked: true },
  requires_verified_vendor: true
};

let keys: TestKeys;
beforeAll(async () => {
  keys = await makeKeys();
});

function input(over: Partial<IssueOpenMandateInput> = {}): IssueOpenMandateInput {
  return {
    owner: { iss: SYNTHETIC.buyerOrigin, kid: keys.owner.kid, privateKey: keys.owner.privateKey, actor_id: "usr_owner_jun", role: "owner" },
    agent: { sub: "agt_buyer_network", jwk: keys.agent.publicJwk },
    mandate_id: "mdo_flour_weekly_01",
    authorization_details: rar,
    now: ISSUED_AT,
    exp: ISSUED_AT + 28 * DAY,
    ...over
  };
}

const verifyCtx = () => ({ ownerJwks: { keys: [keys.owner.publicJwk] }, expectedIssuer: SYNTHETIC.buyerOrigin, now: ISSUED_AT + DAY });

describe("open mandate", () => {
  it("issues and verifies (with and without key binding)", async () => {
    const issued = await issueOpenMandate(input());
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const plain = await verifyOpenMandate(issued.value.sdJwt, verifyCtx());
    expect(plain.ok, plain.ok ? "" : plain.detail).toBe(true);
    if (plain.ok) expect(plain.value.rar).toEqual(rar);
    const nonce = "c3ludGhldGljLW9wZW4tbm9uY2UtMDAwMQ";
    const presented = await presentOpenMandate({ sdJwt: issued.value.sdJwt, agentPrivateKey: keys.agent.privateKey, aud: SUPPLIER_C.origin, nonce, now: ISSUED_AT + DAY });
    expect((await verifyOpenMandate(presented, { ...verifyCtx(), keyBinding: { aud: SUPPLIER_C.origin, nonce } })).ok).toBe(true);
    const wrongNonce = await verifyOpenMandate(presented, { ...verifyCtx(), keyBinding: { aud: SUPPLIER_C.origin, nonce: "c3ludGhldGljLW90aGVyLW5vbmNlLTAwMDE" } });
    expect(wrongNonce.ok ? "accepted" : wrongNonce.reason_code).toBe("MANDATE_KB_NONCE_MISMATCH");
    const noKb = await verifyOpenMandate(issued.value.sdJwt, { ...verifyCtx(), keyBinding: { aud: SUPPLIER_C.origin, nonce } });
    expect(noKb.ok ? "accepted" : noKb.reason_code).toBe("MANDATE_KEY_BINDING_MISSING");
  });

  it("says explicitly whether the holder was bound", async () => {
    const issued = await issueOpenMandate(input());
    if (!issued.ok) throw new Error(issued.detail);
    const plain = await verifyOpenMandate(issued.value.sdJwt, verifyCtx());
    expect(plain.ok && plain.value.holder_bound).toBe(false);
    const nonce = "c3ludGhldGljLW9wZW4tbm9uY2UtMDAwMQ";
    const presented = await presentOpenMandate({ sdJwt: issued.value.sdJwt, agentPrivateKey: keys.agent.privateKey, aud: SUPPLIER_C.origin, nonce, now: ISSUED_AT + DAY });
    const bound = await verifyOpenMandate(presented, { ...verifyCtx(), keyBinding: { aud: SUPPLIER_C.origin, nonce } });
    expect(bound.ok && bound.value.holder_bound).toBe(true);
  });

  it("bounds KB-JWT age by kbMaxAgeSeconds (default 300) plus clockSkewSeconds", async () => {
    const issued = await issueOpenMandate(input());
    if (!issued.ok) throw new Error(issued.detail);
    const nonce = "c3ludGhldGljLW9wZW4tbm9uY2UtMDAwMQ";
    const keyBinding = { aud: SUPPLIER_C.origin, nonce };
    const now = ISSUED_AT + DAY;
    const presentedAt = (iat: number) => presentOpenMandate({ sdJwt: issued.value.sdJwt, agentPrivateKey: keys.agent.privateKey, aud: SUPPLIER_C.origin, nonce, now: iat });
    const verifyAt = async (iat: number, over: { clockSkewSeconds?: number; kbMaxAgeSeconds?: number } = {}) => {
      const result = await verifyOpenMandate(await presentedAt(iat), { ...verifyCtx(), now, keyBinding, ...over });
      return result.ok ? "ok" : result.reason_code;
    };
    // Defaults: 300 s max age + 60 s skew.
    expect(await verifyAt(now - 360)).toBe("ok");
    expect(await verifyAt(now - 361)).toBe("MANDATE_SIGNATURE_INVALID");
    // Skew widens the lower bound too, not just the upper one.
    expect(await verifyAt(now - 400, { clockSkewSeconds: 100 })).toBe("ok");
    expect(await verifyAt(now - 401, { clockSkewSeconds: 100 })).toBe("MANDATE_SIGNATURE_INVALID");
    expect(await verifyAt(now - 30, { clockSkewSeconds: 0, kbMaxAgeSeconds: 30 })).toBe("ok");
    expect(await verifyAt(now - 31, { clockSkewSeconds: 0, kbMaxAgeSeconds: 30 })).toBe("MANDATE_SIGNATURE_INVALID");
    expect(await verifyAt(now, { kbMaxAgeSeconds: -1 })).toBe("MANDATE_SIGNATURE_INVALID");
  });

  it("refuses to issue over 90 days, and accepts exactly 90", async () => {
    const over = await issueOpenMandate(input({ exp: ISSUED_AT + OPEN_MANDATE_MAX_LIFETIME_SECONDS + 1 }));
    expect(over.ok ? "accepted" : over.reason_code).toBe("MANDATE_LIFETIME_TOO_LONG");
    expect((await issueOpenMandate(input({ exp: ISSUED_AT + OPEN_MANDATE_MAX_LIFETIME_SECONDS }))).ok).toBe(true);
  });

  it("rejects an owner-signed open mandate over 90 days on verify", async () => {
    // Forge a correctly signed mandate that the issuer API would refuse.
    const claims = { iss: SYNTHETIC.buyerOrigin, sub: "agt_buyer_network", vct: "spendwrit.mandate.open.1", iat: ISSUED_AT, nbf: ISSUED_AT, exp: ISSUED_AT + 91 * DAY, cnf: { jwk: keys.agent.publicJwk }, mandate_id: "mdo_flour_weekly_01", owner: { actor_id: "usr_owner_jun", role: "owner" } };
    const disclosure = await makeDisclosure("authorization_details", [rar]);
    const header = b64uEncodeText(JSON.stringify({ alg: "ES256", kid: keys.owner.kid, typ: "dc+sd-jwt" }));
    const payload = b64uEncodeText(canonicalize({ ...claims, _sd: [disclosure.digest], _sd_alg: "sha-256" }));
    const jwt = `${header}.${payload}.${await signEs256(keys.owner.privateKey, `${header}.${payload}`)}`;
    const result = await verifyOpenMandate(`${jwt}~${disclosure.encoded}~`, verifyCtx());
    expect(result.ok ? "accepted" : result.reason_code).toBe("MANDATE_LIFETIME_TOO_LONG");
  });

  it("rejects non-USD envelopes, a merchant origin outside locations, and expiry", async () => {
    const eur = await issueOpenMandate(input({ authorization_details: { ...rar, per_order_max: { amount_minor: 20000, currency: "EUR" as "USD" } } }));
    expect(eur.ok ? "accepted" : eur.reason_code).toBe("MANDATE_CURRENCY_MISMATCH");
    const elsewhere = await issueOpenMandate(input({ authorization_details: { ...rar, merchant: { ...SUPPLIER_C, origin: "https://spendwrit-supplier-a.pages.dev" } } }));
    expect(elsewhere.ok ? "accepted" : elsewhere.reason_code).toBe("MANDATE_MERCHANT_MISMATCH");
    const issued = await issueOpenMandate(input());
    if (!issued.ok) throw new Error(issued.detail);
    const expired = await verifyOpenMandate(issued.value.sdJwt, { ...verifyCtx(), now: ISSUED_AT + 28 * DAY });
    expect(expired.ok ? "accepted" : expired.reason_code).toBe("MANDATE_EXPIRED");
    const wrongOwner = await verifyOpenMandate(issued.value.sdJwt, { ...verifyCtx(), ownerJwks: { keys: [keys.issuer.publicJwk] } });
    expect(wrongOwner.ok ? "accepted" : wrongOwner.reason_code).toBe("MANDATE_SIGNATURE_INVALID");
  });
});

describe("open mandate envelope", () => {
  const purchase = (over: Partial<OpenMandatePurchase> = {}): OpenMandatePurchase => ({
    merchant_id: SUPPLIER_C.merchant_id,
    origin: SUPPLIER_C.origin,
    card_ref: rar.card.card_ref,
    lines: [{ sku: "C-FLOUR-BREAD-25KG", quantity: 4, unit_amount: { amount_minor: 4200, currency: "USD" } }],
    total: { amount_minor: 16800, currency: "USD" },
    period_spent: { amount: { amount_minor: 0, currency: "USD" }, orders: 0 },
    verified_vendor_ids: [SUPPLIER_C.merchant_id],
    ...over
  });

  it("accepts the weekly flour order inside the envelope", () => {
    expect(checkOpenMandatePurchase(rar, purchase())).toEqual({ within: true, reason_code: "OPEN_MANDATE_WITHIN_ENVELOPE", violations: [] });
  });

  it.each([
    ["unverified vendor", { verified_vendor_ids: [] }],
    ["look-alike merchant", { merchant_id: "spendwrit-supplier-cc" }],
    ["another card", { card_ref: "ic_SYNTHETIC_other_card_01" }],
    ["sku not allowed", { lines: [{ sku: "C-RYE-25KG", quantity: 1, unit_amount: { amount_minor: 4200, currency: "USD" } }], total: { amount_minor: 4200, currency: "USD" } }],
    ["too many sacks", { lines: [{ sku: "C-FLOUR-BREAD-25KG", quantity: 6, unit_amount: { amount_minor: 3000, currency: "USD" } }], total: { amount_minor: 18000, currency: "USD" } }],
    ["over per-order cap", { lines: [{ sku: "C-FLOUR-BREAD-25KG", quantity: 5, unit_amount: { amount_minor: 4200, currency: "USD" } }], total: { amount_minor: 21000, currency: "USD" } }],
    ["period cap", { period_spent: { amount: { amount_minor: 5000, currency: "USD" }, orders: 0 } }],
    ["second order this week", { period_spent: { amount: { amount_minor: 0, currency: "USD" }, orders: 1 } }],
    ["caller total differs from lines", { total: { amount_minor: 100, currency: "USD" } }],
    ["non-USD", { total: { amount_minor: 16800, currency: "EUR" } }]
  ] as [string, Partial<OpenMandatePurchase>][])("puts %s outside the envelope", (_name, over) => {
    const result = checkOpenMandatePurchase(rar, purchase(over));
    expect(result.within).toBe(false);
    expect(result.reason_code).toBe("OPEN_MANDATE_OUTSIDE_ENVELOPE");
    expect(result.violations.length).toBeGreaterThan(0);
  });
});
