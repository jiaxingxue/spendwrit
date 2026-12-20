/**
 * F2 must-reject suite (binding CI check `mandate-must-reject`).
 *
 * Loads the frozen packages/contracts/fixtures/must-reject/mandates.json, re-issues every case
 * as a real ES256 SD-JWT+KB with throwaway keys generated here (never stored), verifies with the
 * case's input.context, and asserts rejection with the case's expected_reason_code. A golden
 * control goes through the very same re-issue path and must be accepted, so a rejection can only
 * come from the case's defect. Also: replay through the nonce ledger, an open mandate over 90
 * days, and a library round trip.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { PurchaseMandateRar } from "@spendwrit/contracts";
import { InMemoryNonceStore, issueClosedMandate, issueOpenMandate, presentClosedMandate, signCheckout, verifyClosedMandate, verifyCompleteRequest, verifyOpenMandate, type Result, type VerifiedClosedMandate, type VerifyClosedMandateContext } from "../src/index.js";
import { canonicalize } from "../src/jcs.js";
import { b64uEncodeText } from "../src/encoding.js";
import { signEs256 } from "../src/jws.js";
import { makeDisclosure } from "../src/sd-jwt.js";
import { CLOSED_CLAIMS, SYNTHETIC, chairsCheckout, makeKey, type TestKey } from "./helpers.js";
import { jwsHeaderKid, reissueCase, type CaseInput, type ReissueKeys } from "./reissue.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MUST_REJECT_DIR = path.resolve(REPO_ROOT, process.env.MUST_REJECT_DIR ?? "packages/contracts/fixtures/must-reject");
const CONTRACT_FIXTURES = path.join(REPO_ROOT, "packages/contracts/fixtures");

interface MustRejectCase {
  id: string;
  title: string;
  input: CaseInput;
  expected_reason_code: string;
  detected_by: "schema" | "mandates-library";
}

const file = JSON.parse(readFileSync(path.join(MUST_REJECT_DIR, "mandates.json"), "utf8")) as { cases: MustRejectCase[]; contract_version: string };
const readFixture = <T>(rel: string): T => JSON.parse(readFileSync(path.join(CONTRACT_FIXTURES, rel), "utf8")) as T;

let keys: ReissueKeys;
beforeAll(async () => {
  keys = { issuer: await makeKey("issuer"), holder: await makeKey("holder"), supplier: await makeKey("supplier") };
});

const withKid = (key: TestKey, kid: string) => ({ ...key.publicJwk, kid });

function contextFor(input: CaseInput, checkout: Record<string, unknown>, ledger: InMemoryNonceStore): VerifyClosedMandateContext {
  return {
    issuerJwks: { keys: [withKid(keys.issuer, input.mandate.issuer_header.kid as string)] },
    expectedIssuer: input.mandate.claims.iss as string,
    supplierJwks: { keys: [withKid(keys.supplier, jwsHeaderKid(input.checkout.ap2.merchant_authorization))] },
    supplierMerchantId: input.context.supplier_merchant_id,
    supplierOrigin: input.context.supplier_origin,
    checkout,
    now: input.context.now,
    nonceLedger: ledger,
    consumeNonce: true
  };
}

async function runCase(input: CaseInput): Promise<Result<VerifiedClosedMandate>> {
  const ledger = new InMemoryNonceStore();
  for (const nonce of input.context.consumed_nonces) {
    await ledger.consume({ nonce, mandate_id: "mdc_prior_redemption", expires_at: input.context.now + 1800, now: input.context.now - 60 });
  }
  const reissued = await reissueCase(input, keys);
  const ctx = contextFor(input, reissued.checkout, ledger);
  return reissued.completeRequest ? verifyCompleteRequest(reissued.completeRequest, ctx) : verifyClosedMandate(reissued.presentation, ctx);
}

describe("F2 must-reject file", () => {
  it("is the frozen 17-case file for contract 1.0.0", () => {
    expect(file.contract_version).toBe("1.0.0");
    expect(file.cases.map((c) => c.id.slice(0, 5))).toEqual(Array.from({ length: 17 }, (_, i) => `F2-${String(i + 1).padStart(2, "0")}`));
  });

  it("golden control: the same re-issue path accepts the valid chairs mandate", async () => {
    const mandate = readFixture<CaseInput["mandate"]>("valid/closed-mandate-claims/chairs-supplier-a.json");
    const checkout = readFixture<CaseInput["checkout"]>("valid/ucp-checkout/chairs-supplier-a.json");
    const completeRequest = readFixture<NonNullable<CaseInput["complete_request"]>>("valid/ucp-complete-request/chairs-supplier-a.json");
    const context = { ...(file.cases[0] as MustRejectCase).input.context, consumed_nonces: [] };
    const direct = await runCase({ mandate, checkout, context });
    expect(direct.ok, direct.ok ? "" : `${direct.reason_code}: ${direct.detail}`).toBe(true);
    const viaComplete = await runCase({ mandate, checkout, complete_request: completeRequest, context });
    expect(viaComplete.ok, viaComplete.ok ? "" : `${viaComplete.reason_code}: ${viaComplete.detail}`).toBe(true);
  });

  for (const c of file.cases) {
    it(`${c.id}: ${c.title} → ${c.expected_reason_code}`, async () => {
      const result = await runCase(c.input);
      expect(result.ok ? "ACCEPTED" : result.reason_code, result.ok ? "the verifier accepted a must-reject case" : result.detail).toBe(c.expected_reason_code);
    });
  }
});

describe("replay through the nonce ledger", () => {
  it("accepts the first redemption and rejects the second with MANDATE_NONCE_REPLAYED", async () => {
    const issuer = await makeKey("authority-mandates-2027-01");
    const supplier = await makeKey("supplier-a-2027-01");
    const checkout = await signCheckout(chairsCheckout(), supplier);
    const issued = await issueClosedMandate({ issuer: { iss: SYNTHETIC.buyerOrigin, kid: issuer.kid, privateKey: issuer.privateKey }, holderJwk: keys.holder.publicJwk, checkout, supplierJwks: { keys: [supplier.publicJwk] }, merchantId: SYNTHETIC.supplierMerchantId, claims: CLOSED_CLAIMS, now: SYNTHETIC.now });
    if (!issued.ok) throw new Error(issued.detail);
    const presentation = await presentClosedMandate({ sdJwt: issued.value.sdJwt, holderPrivateKey: keys.holder.privateKey, aud: SYNTHETIC.supplierOrigin, now: SYNTHETIC.now + 5 });
    const ledger = new InMemoryNonceStore();
    const ctx: VerifyClosedMandateContext = { issuerJwks: { keys: [issuer.publicJwk] }, expectedIssuer: SYNTHETIC.buyerOrigin, supplierJwks: { keys: [supplier.publicJwk] }, supplierMerchantId: SYNTHETIC.supplierMerchantId, supplierOrigin: SYNTHETIC.supplierOrigin, checkout, now: SYNTHETIC.now + 60, nonceLedger: ledger, consumeNonce: true };
    const first = await verifyClosedMandate(presentation, ctx);
    expect(first.ok, first.ok ? "" : first.detail).toBe(true);
    const second = await verifyClosedMandate(presentation, ctx);
    expect(second.ok ? "ACCEPTED" : second.reason_code).toBe("MANDATE_NONCE_REPLAYED");
  });
});

describe("open mandate lifetime", () => {
  const rar: PurchaseMandateRar = {
    type: "https://spendwrit.dev/rar/purchase-mandate/v1",
    actions: ["purchase"],
    locations: ["https://spendwrit-supplier-c.pages.dev"],
    identifier: "mdo_flour_weekly_01",
    merchant: { merchant_id: "spendwrit-supplier-c", name: "Supplier C (synthetic)", origin: "https://spendwrit-supplier-c.pages.dev" },
    category: "baking_ingredients",
    allowed_items: [{ sku: "C-FLOUR-BREAD-25KG", title: "Bread flour, 25 kg sack", max_quantity: 5 }],
    per_order_max: { amount_minor: 20000, currency: "USD" },
    period: { interval: "P7D", max_amount: { amount_minor: 20000, currency: "USD" }, max_orders: 1 },
    card: { kind: "velocity", card_ref: "ic_SYNTHETIC_velocity_flour_01", merchant_locked: true },
    requires_verified_vendor: true
  };
  const iat = 1797868800;

  it("rejects an owner-signed open mandate over 90 days with MANDATE_LIFETIME_TOO_LONG (issue and verify)", async () => {
    const owner = await makeKey("owner-jun-2027-01");
    const refused = await issueOpenMandate({ owner: { iss: SYNTHETIC.buyerOrigin, kid: owner.kid, privateKey: owner.privateKey, actor_id: "usr_owner_jun", role: "owner" }, agent: { sub: "agt_buyer_network", jwk: keys.holder.publicJwk }, mandate_id: "mdo_flour_weekly_01", authorization_details: rar, now: iat, exp: iat + 7776001 });
    expect(refused.ok ? "ACCEPTED" : refused.reason_code).toBe("MANDATE_LIFETIME_TOO_LONG");

    const disclosure = await makeDisclosure("authorization_details", [rar]);
    const header = b64uEncodeText(JSON.stringify({ alg: "ES256", kid: owner.kid, typ: "dc+sd-jwt" }));
    const payload = b64uEncodeText(canonicalize({ iss: SYNTHETIC.buyerOrigin, sub: "agt_buyer_network", vct: "spendwrit.mandate.open.1", iat, nbf: iat, exp: iat + 7776001, cnf: { jwk: keys.holder.publicJwk }, mandate_id: "mdo_flour_weekly_01", owner: { actor_id: "usr_owner_jun", role: "owner" }, _sd: [disclosure.digest], _sd_alg: "sha-256" }));
    const jwt = `${header}.${payload}.${await signEs256(owner.privateKey, `${header}.${payload}`)}`;
    const verified = await verifyOpenMandate(`${jwt}~${disclosure.encoded}~`, { ownerJwks: { keys: [owner.publicJwk] }, expectedIssuer: SYNTHETIC.buyerOrigin, now: iat + 86400 });
    expect(verified.ok ? "ACCEPTED" : verified.reason_code).toBe("MANDATE_LIFETIME_TOO_LONG");
  });
});
