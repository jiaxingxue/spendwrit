import { beforeAll, describe, expect, it } from "vitest";
import { POLICY_ALLOWANCE_STATEMENT } from "@spendwrit/contracts";
import { CLOSED_CLAIMS, SYNTHETIC, chairsCheckout, makeKey, makeKeys, type TestKeys } from "../test/helpers.js";
import { checkoutHash, checkoutJwtFromCheckout, signCheckout } from "./checkout.js";
import { CLOSED_MANDATE_DISCLOSED, issueClosedMandate, presentClosedMandate, verifyClosedMandate, verifyCompleteRequest, type VerifyClosedMandateContext } from "./closed.js";
import { b64uDecode, b64uEncodeText, fromUtf8 } from "./encoding.js";
import { signEs256 } from "./jws.js";
import { InMemoryNonceStore } from "./nonce-ledger.js";
import type { Result } from "./result.js";
import { appendKeyBinding, issueSdJwt } from "./sd-jwt.js";

let keys: TestKeys;
let checkout: Record<string, unknown>;

beforeAll(async () => {
  keys = await makeKeys();
  checkout = await signCheckout(chairsCheckout(), { kid: keys.supplier.kid, privateKey: keys.supplier.privateKey });
});

function ctx(over: Partial<VerifyClosedMandateContext> = {}): VerifyClosedMandateContext {
  return {
    issuerJwks: { keys: [keys.issuer.publicJwk] },
    expectedIssuer: SYNTHETIC.buyerOrigin,
    supplierJwks: { keys: [keys.supplier.publicJwk] },
    supplierMerchantId: SYNTHETIC.supplierMerchantId,
    supplierOrigin: SYNTHETIC.supplierOrigin,
    checkout,
    now: SYNTHETIC.now + 60,
    nonceLedger: new InMemoryNonceStore(),
    ...over
  };
}

async function issue(over: Record<string, unknown> = {}) {
  const result = await issueClosedMandate({
    issuer: { iss: SYNTHETIC.buyerOrigin, kid: keys.issuer.kid, privateKey: keys.issuer.privateKey },
    holderJwk: keys.holder.publicJwk,
    checkout,
    supplierJwks: { keys: [keys.supplier.publicJwk] },
    merchantId: SYNTHETIC.supplierMerchantId,
    claims: CLOSED_CLAIMS,
    now: SYNTHETIC.now,
    ...over
  });
  if (!result.ok) throw new Error(`issue failed: ${result.reason_code} ${result.detail}`);
  return result.value;
}

async function present(sdJwt: string, over: { aud?: string; now?: number; key?: CryptoKey } = {}) {
  return presentClosedMandate({ sdJwt, holderPrivateKey: over.key ?? keys.holder.privateKey, aud: over.aud ?? SYNTHETIC.supplierOrigin, now: over.now ?? SYNTHETIC.now + 5 });
}

function expectReject(result: Result<unknown>, code: string): void {
  expect(result.ok ? "accepted" : result.reason_code, result.ok ? "" : result.detail).toBe(code);
}

describe("closed mandate issue → present → verify", () => {
  it("round-trips with claims taken from the signed checkout", async () => {
    const issued = await issue();
    expect(issued.claims.exp - issued.claims.iat).toBe(1800);
    expect(issued.claims.spendwrit.amount).toEqual({ amount_minor: 478080, currency: "USD" });
    expect(issued.claims.spendwrit.line_items).toEqual([{ sku: "A-CHAIR-ERGO-220", quantity: 20, unit_amount: { amount_minor: 23904, currency: "USD" } }]);
    expect(issued.claims.checkout_hash).toBe(await checkoutHash(checkoutJwtFromCheckout(checkout)));
    expect(issued.sdJwt.split("~")).toHaveLength(4); // jwt, two disclosures, empty KB slot

    const verified = await verifyClosedMandate(await present(issued.sdJwt), ctx());
    expect(verified.ok, verified.ok ? "" : verified.detail).toBe(true);
    if (!verified.ok) return;
    expect(verified.value.nonce).toBe(issued.nonce);
    expect(verified.value.mandate.key_binding.claims.nonce).toBe(issued.nonce);
    expect(verified.value.signedCheckout.total).toEqual({ amount_minor: 478080, currency: "USD" });
  });

  it("issues with a fresh 256-bit nonce each time", async () => {
    const a = await issue();
    const b = await issue();
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses to issue for more than 30 minutes, for a tampered checkout or against the approved award", async () => {
    const tooLong = await issueClosedMandate({ issuer: { iss: SYNTHETIC.buyerOrigin, kid: keys.issuer.kid, privateKey: keys.issuer.privateKey }, holderJwk: keys.holder.publicJwk, checkout, supplierJwks: { keys: [keys.supplier.publicJwk] }, merchantId: SYNTHETIC.supplierMerchantId, claims: CLOSED_CLAIMS, now: SYNTHETIC.now, lifetimeSeconds: 1801 });
    expectReject(tooLong, "MANDATE_LIFETIME_TOO_LONG");
    const tampered = { ...checkout, totals: [{ type: "subtotal", amount: 100 }, { type: "total", amount: 100 }] };
    await expect(issue({ checkout: tampered })).rejects.toThrow(/MERCHANT_AUTHORIZATION_INVALID/);
    await expect(issue({ checkout: chairsCheckout() })).rejects.toThrow(/MERCHANT_AUTHORIZATION_MISSING/);
    await expect(issue({ approved: { amount: { amount_minor: 478079, currency: "USD" } } })).rejects.toThrow(/MANDATE_AMOUNT_MISMATCH/);
    await expect(issue({ approved: { amount: { amount_minor: 478080, currency: "USD" }, line_items: [{ sku: "A-CHAIR-ERGO-220", quantity: 19, unit_amount: { amount_minor: 23904, currency: "USD" } }] } })).rejects.toThrow(/MANDATE_LINE_ITEMS_MISMATCH/);
    await expect(issue({ merchantId: "" })).rejects.toThrow(/MANDATE_MERCHANT_ID_EMPTY/);
  });
});

describe("closed mandate verification failures", () => {
  it("rejects a presentation for another supplier origin (aud)", async () => {
    const issued = await issue();
    expectReject(await verifyClosedMandate(await present(issued.sdJwt, { aud: "https://spendwrit-supplier-b.pages.dev" }), ctx()), "MANDATE_MERCHANT_MISMATCH");
  });

  it("rejects an issuer key that is not in the pinned JWKS and a KB-JWT signed by another key", async () => {
    const issued = await issue();
    const other = await makeKey(keys.issuer.kid);
    expectReject(await verifyClosedMandate(await present(issued.sdJwt), ctx({ issuerJwks: { keys: [other.publicJwk] } })), "MANDATE_SIGNATURE_INVALID");
    expectReject(await verifyClosedMandate(await present(issued.sdJwt), ctx({ issuerJwks: { keys: [] } })), "MANDATE_SIGNATURE_INVALID");
    const thief = await makeKey("thief");
    // presentClosedMandate refuses a key that is not cnf.jwk, so forge the KB-JWT directly.
    const stolen = await appendKeyBinding(issued.sdJwt, { aud: SYNTHETIC.supplierOrigin, nonce: issued.nonce, iat: SYNTHETIC.now + 5, holderKey: thief.privateKey });
    expectReject(await verifyClosedMandate(stolen, ctx()), "MANDATE_SIGNATURE_INVALID");
  });

  it("refuses to present with a holder key that is not the mandate's cnf.jwk", async () => {
    const issued = await issue();
    const thief = await makeKey("thief");
    await expect(present(issued.sdJwt, { key: thief.privateKey })).rejects.toThrow(/does not match the mandate's cnf.jwk/);
  });

  it("rejects a JWKS whose key says another alg, or holds the kid twice", async () => {
    const issued = await issue();
    const presentation = await present(issued.sdJwt);
    expectReject(await verifyClosedMandate(presentation, ctx({ issuerJwks: { keys: [{ ...keys.issuer.publicJwk, alg: "EdDSA" }] } })), "MANDATE_SIGNATURE_INVALID");
    expectReject(await verifyClosedMandate(presentation, ctx({ issuerJwks: { keys: [keys.issuer.publicJwk, keys.issuer.publicJwk] } })), "MANDATE_SIGNATURE_INVALID");
  });

  it("rejects dropped or swapped disclosures and an edited KB sd_hash", async () => {
    const issued = await issue();
    const [jwt, d1, d2] = issued.sdJwt.split("~") as [string, string, string];
    const withoutSpendwrit = await appendKeyBinding(`${jwt}~${d1}~`, { aud: SYNTHETIC.supplierOrigin, nonce: issued.nonce, iat: SYNTHETIC.now + 5, holderKey: keys.holder.privateKey });
    expectReject(await verifyClosedMandate(withoutSpendwrit, ctx()), "MANDATE_SIGNATURE_INVALID");
    const other = await issue();
    const [, , foreign] = other.sdJwt.split("~") as [string, string, string];
    const swapped = await appendKeyBinding(`${jwt}~${d1}~${foreign}~`, { aud: SYNTHETIC.supplierOrigin, nonce: other.nonce, iat: SYNTHETIC.now + 5, holderKey: keys.holder.privateKey });
    expectReject(await verifyClosedMandate(swapped, ctx()), "MANDATE_SIGNATURE_INVALID");
    // Presentation made for one disclosure set, then a disclosure removed after the KB-JWT was signed.
    const full = await present(issued.sdJwt);
    const kb = full.split("~").pop() as string;
    expectReject(await verifyClosedMandate(`${jwt}~${d2}~${kb}`, ctx()), "MANDATE_SIGNATURE_INVALID");
  });

  it("rejects extra header members (kid-only key selection) on the issuer JWT", async () => {
    const issued = await issue();
    const [jwt, ...rest] = issued.sdJwt.split("~");
    const [, payload] = (jwt as string).split(".") as [string, string];
    for (const extra of [{ jku: "https://attacker.example/jwks.json" }, { x5u: "https://attacker.example/x" }, { crit: ["b64"], b64: false }, { jwk: keys.holder.publicJwk }, { x5c: ["AA"] }]) {
      const header = b64uEncodeText(JSON.stringify({ alg: "ES256", kid: keys.issuer.kid, typ: "dc+sd-jwt", ...extra }));
      const signature = await signEs256(keys.issuer.privateKey, `${header}.${payload}`);
      const forged = [`${header}.${payload}.${signature}`, ...rest].join("~");
      expectReject(await verifyClosedMandate(await present(forged), ctx()), "MANDATE_ALG_NOT_ALLOWED");
    }
  });

  it("rejects the wrong issuer, wrong checkout session, KB-JWT from the future and a not-yet-valid mandate", async () => {
    const issued = await issue();
    const presentation = await present(issued.sdJwt);
    expectReject(await verifyClosedMandate(presentation, ctx({ expectedIssuer: "https://spendwrit-other.pages.dev" })), "MANDATE_SIGNATURE_INVALID");
    const otherSession = await signCheckout({ ...chairsCheckout(), id: "chk_synthetic_a_0002" }, { kid: keys.supplier.kid, privateKey: keys.supplier.privateKey });
    expectReject(await verifyClosedMandate(presentation, ctx({ checkout: otherSession })), "MANDATE_CHECKOUT_UNBOUND");
    expectReject(await verifyClosedMandate(await present(issued.sdJwt, { now: SYNTHETIC.now + 600 }), ctx()), "MANDATE_SIGNATURE_INVALID");
    expectReject(await verifyClosedMandate(presentation, ctx({ now: SYNTHETIC.now - 600 })), "MANDATE_SIGNATURE_INVALID");
  });

  it("rejects at exp exactly (no leeway on expiry)", async () => {
    const issued = await issue();
    const presentation = await present(issued.sdJwt);
    expect((await verifyClosedMandate(presentation, ctx({ now: issued.expires_at - 1 }))).ok).toBe(true);
    expectReject(await verifyClosedMandate(presentation, ctx({ now: issued.expires_at })), "MANDATE_EXPIRED");
  });

  it("rejects a supplier-signed checkout whose lines do not add up", async () => {
    const bad = chairsCheckout();
    (bad.totals as { type: string; amount: number }[])[2]!.amount = 1;
    const signed = await signCheckout(bad, { kid: keys.supplier.kid, privateKey: keys.supplier.privateKey });
    await expect(issue({ checkout: signed })).rejects.toThrow(/MANDATE_AMOUNT_MISMATCH/);
  });
});

describe("nonce: one per mandate, consumed once", () => {
  it("accepts once and rejects the replay through the ledger", async () => {
    const issued = await issue();
    const ledger = new InMemoryNonceStore();
    const presentation = await present(issued.sdJwt);
    const first = await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger, consumeNonce: true }));
    expect(first.ok).toBe(true);
    expectReject(await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger, consumeNonce: true })), "MANDATE_NONCE_REPLAYED");
    // A fresh KB-JWT over the same mandate is still the same nonce.
    expectReject(await verifyClosedMandate(await present(issued.sdJwt, { now: SYNTHETIC.now + 30 }), ctx({ nonceLedger: ledger })), "MANDATE_NONCE_REPLAYED");
  });

  it("consumes by default: a second use is rejected without passing consumeNonce", async () => {
    const issued = await issue();
    const ledger = new InMemoryNonceStore();
    const presentation = await present(issued.sdJwt);
    const first = await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger }));
    expect(first.ok, first.ok ? "" : first.detail).toBe(true);
    expect(await ledger.isConsumed(issued.nonce)).toBe(true);
    expectReject(await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger })), "MANDATE_NONCE_REPLAYED");
  });

  it("consumeNonce: false checks for a replay without spending the nonce", async () => {
    const issued = await issue();
    const ledger = new InMemoryNonceStore();
    const presentation = await present(issued.sdJwt);
    expect((await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger, consumeNonce: false }))).ok).toBe(true);
    expect(await ledger.isConsumed(issued.nonce)).toBe(false);
    expect((await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger }))).ok).toBe(true);
    expectReject(await verifyClosedMandate(presentation, ctx({ nonceLedger: ledger, consumeNonce: false })), "MANDATE_NONCE_REPLAYED");
  });

  it("fails closed when no nonce ledger is configured", async () => {
    const issued = await issue();
    const presentation = await present(issued.sdJwt);
    const { nonceLedger: _omitted, ...noLedger } = ctx();
    void _omitted;
    // Untyped callers (plain JS, a dropped binding) can still reach this; the type makes it a compile error.
    const unsafe = noLedger as unknown as VerifyClosedMandateContext;
    expectReject(await verifyClosedMandate(presentation, unsafe), "MANDATE_NONCE_REPLAYED");
    expectReject(await verifyClosedMandate(presentation, { ...unsafe, nonceLedger: undefined as unknown as InMemoryNonceStore }), "MANDATE_NONCE_REPLAYED");
    expectReject(await verifyClosedMandate(presentation, { ...unsafe, nonceLedger: {} as unknown as InMemoryNonceStore }), "MANDATE_NONCE_REPLAYED");
    const body = { ap2: { checkout_mandate: presentation } };
    expectReject(await verifyCompleteRequest(body, unsafe), "MANDATE_NONCE_REPLAYED");
    // The same presentation still verifies once a ledger is supplied: nothing was spent above.
    expect((await verifyClosedMandate(presentation, ctx())).ok).toBe(true);
  });

  it("lets exactly one of many concurrent verifications consume the nonce", async () => {
    const issued = await issue();
    const ledger = new InMemoryNonceStore();
    const presentation = await present(issued.sdJwt);
    const results = await Promise.all(Array.from({ length: 8 }, () => verifyClosedMandate(presentation, ctx({ nonceLedger: ledger, consumeNonce: true }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason_code === "MANDATE_NONCE_REPLAYED")).toHaveLength(7);
  });
});

describe("UCP complete request", () => {
  it("accepts the mandate and rejects caller totals, a missing mandate and a different mandate ID", async () => {
    const issued = await issue();
    const presentation = await present(issued.sdJwt);
    const body = {
      payment: { instruments: [{ id: "instr_chairs_0001", handler_id: "spendwrit_issuing_card_a", type: "card", selected: true, credential: { type: "spendwrit_issuing_card_ref", token: "ic_SYNTHETIC_single_use_0001", expiry: "2027-01-12T18:12:00Z", mandate_id: "mdc_chairs_0001" } }] },
      ap2: { checkout_mandate: presentation }
    };
    expect((await verifyCompleteRequest(body, ctx())).ok).toBe(true);
    expectReject(await verifyCompleteRequest({ ...body, totals: [{ type: "total", amount: 100 }] }, ctx()), "MANDATE_CALLER_SUPPLIED_TOTALS");
    expectReject(await verifyCompleteRequest({ ...body, line_items: [] }, ctx()), "MANDATE_CALLER_SUPPLIED_TOTALS");
    expectReject(await verifyCompleteRequest({ payment: body.payment }, ctx()), "MANDATE_REQUIRED");
    const otherMandate = structuredClone(body);
    otherMandate.payment.instruments[0]!.credential.mandate_id = "mdc_other_0001";
    const ledger = new InMemoryNonceStore();
    expectReject(await verifyCompleteRequest(otherMandate, ctx({ nonceLedger: ledger, consumeNonce: true })), "MANDATE_CHECKOUT_UNBOUND");
    expect(await ledger.isConsumed(issued.nonce)).toBe(false); // nothing consumed on a rejected request
  });

  it("keeps the mandate's checkout_jwt payload equal to JCS(checkout without ap2)", async () => {
    const issued = await issue();
    const payload = fromUtf8(b64uDecode(issued.claims.checkout_jwt.split(".")[1] as string));
    expect(payload.startsWith('{"currency":"USD","expires_at"')).toBe(true);
    expect(payload).not.toContain("ap2");
  });
});

describe("a mandate that names no approver", () => {
  const { approver_signature_ref: approver, ...ids } = CLOSED_CLAIMS;
  const allowed = { ...ids, policy_receipt_id: "rcpt_award_0001" };
  const allowance = { basis: "within_requester_limit", statement: POLICY_ALLOWANCE_STATEMENT, receipt_id: "rcpt_award_0001", limit: { amount_minor: 50000, currency: "USD" } };

  /** The supplier's signed checkout for one item at this price. */
  const priced = async (amount: number, currency = "USD") => {
    const c = chairsCheckout() as Record<string, unknown> & { line_items: { item: Record<string, unknown>; quantity: number; totals: unknown }[] };
    const totals = [{ type: "subtotal", amount }, { type: "total", amount }];
    c.currency = currency;
    c.line_items = [{ ...c.line_items[0]!, item: { ...c.line_items[0]!.item, price: amount }, quantity: 1, totals }];
    c.totals = [{ type: "subtotal", amount }, { type: "tax", amount: 0 }, { type: "total", amount }];
    return signCheckout(c, { kid: keys.supplier.kid, privateKey: keys.supplier.privateKey });
  };
  /** A mandate an authority would refuse to issue, signed with the real issuer key: what a supplier must catch by itself. */
  const forged = async (signed: Awaited<ReturnType<typeof priced>>, change: Record<string, unknown>) => {
    const good = await issue({ checkout: signed });
    const claims: Record<string, unknown> & { spendwrit: object } = { ...good.claims };
    delete claims._sd_alg;
    const spendwrit = Object.fromEntries(Object.entries({ ...claims.spendwrit, ...change }).filter(([, v]) => v !== undefined));
    return present(await issueSdJwt({ kid: keys.issuer.kid, claims: { ...claims, spendwrit }, disclose: CLOSED_MANDATE_DISCLOSED, privateKey: keys.issuer.privateKey }));
  };

  it("is accepted at $500, saying why in words and pointing to the policy receipt", async () => {
    const signed = await priced(50000);
    const issued = await issue({ checkout: signed, claims: allowed });
    expect(issued.claims.spendwrit.policy_allowance).toEqual(allowance);
    expect(issued.claims.spendwrit).not.toHaveProperty("approver_signature_ref");
    expect((await verifyClosedMandate(await present(issued.sdJwt), ctx({ checkout: signed }))).ok).toBe(true);
  });

  it("is refused one cent over, by the issuer and by the supplier", async () => {
    const signed = await priced(50001);
    await expect(issue({ checkout: signed, claims: allowed })).rejects.toThrow(/MANDATE_APPROVER_REQUIRED/);
    const without = { approver_signature_ref: undefined, policy_allowance: allowance };
    expectReject(await verifyClosedMandate(await forged(signed, without), ctx({ checkout: signed })), "MANDATE_APPROVER_REQUIRED");
    // The same amount with its approver named is fine: the format for larger purchases is unchanged.
    expect((await verifyClosedMandate(await forged(signed, {}), ctx({ checkout: signed }))).ok).toBe(true);
    // Another currency is not under the limit, however small the number.
    const yen = await priced(400, "JPY");
    expectReject(await verifyClosedMandate(await forged(yen, without), ctx({ checkout: yen })), "MANDATE_APPROVER_REQUIRED");
  });

  it("can't raise its own limit, say something else, or name both or neither", async () => {
    const signed = await priced(60000);
    for (const change of [
      { policy_allowance: { ...allowance, limit: { amount_minor: 500000, currency: "USD" } } },
      { policy_allowance: { ...allowance, statement: "Approved" } },
      { policy_allowance: { ...allowance, basis: "owner_said_so" } },
      { policy_allowance: { ...allowance, approver: "usr_manager_avery" } },
      { policy_allowance: { ...allowance, receipt_id: "" } },
      { policy_allowance: null },
      {}
    ]) expectReject(await verifyClosedMandate(await forged(signed, { approver_signature_ref: undefined, ...change }), ctx({ checkout: signed })), "MANDATE_SIGNATURE_INVALID");
    expectReject(await verifyClosedMandate(await forged(signed, { approver_signature_ref: approver, policy_allowance: allowance }), ctx({ checkout: signed })), "MANDATE_SIGNATURE_INVALID");
  });
});
