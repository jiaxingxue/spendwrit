/**
 * The frozen F2 must-reject file (design §4 Mandates; build plan WS2 acceptance): closed-mandate
 * inputs a verifier MUST reject, each with its reason code. build.ts writes
 * fixtures/must-reject/mandates.json. Inputs are decoded views: WS2 re-issues each mandate as a
 * real ES256 SD-JWT+KB with throwaway test keys, then runs its verifier. Signatures here are
 * placeholders. All data is synthetic.
 *
 * detected_by "schema": the JSON Schemas alone reject the named part.
 * detected_by "mandates-library": every part is schema-valid; only the mandates library
 * (binding, ledger, clock, exact comparison) can reject it.
 */
import type { ReasonCode } from "../src/reason-codes.js";
import type { SchemaName } from "../src/schemas.js";
import * as G from "./golden.js";
import { b64u, clone, fakeSignature, jcs, mutate, sha256b64u } from "./support.js";

export type MustRejectPart = "mandate" | "checkout" | "complete_request";

export interface MustRejectCase {
  id: string;
  title: string;
  description: string;
  input: {
    mandate?: unknown;
    checkout?: unknown;
    complete_request?: unknown;
    context: { now: number; consumed_nonces: string[]; supplier_merchant_id: string; supplier_origin: string };
  };
  expected_reason_code: ReasonCode;
  detected_by: "schema" | "mandates-library";
  schema_target?: { part: MustRejectPart; schema: SchemaName };
}

export const PART_SCHEMAS: Record<MustRejectPart, SchemaName> = {
  mandate: "closed-mandate-claims",
  checkout: "ucp-checkout",
  complete_request: "ucp-complete-request"
};

/** Base mandate without the serialized presentation (it would not match mutated claims). */
function baseMandate(): Record<string, unknown> {
  const copy = clone(G.closedMandateChairs) as unknown as Record<string, unknown>;
  delete copy.presentation;
  return copy;
}

const NOW = G.closedMandateChairs.claims.iat + 60;
const context = (overrides: Partial<MustRejectCase["input"]["context"]> = {}): MustRejectCase["input"]["context"] => ({
  now: NOW,
  consumed_nonces: [],
  supplier_merchant_id: G.SUPPLIER_A.merchant_id,
  supplier_origin: G.SUPPLIER_A.origin,
  ...overrides
});

const checkout = clone(G.ucpCheckoutChairs);

// A JPY checkout for the exponent case: ¥3,600 × 20 = ¥72,000 (JPY has no minor unit).
const jpyCheckout = mutate(
  mutate(
    mutate(mutate(G.ucpCheckoutChairs, ["currency"], "JPY"), ["line_items", 0, "item", "price"], 3600),
    ["line_items", 0, "totals"],
    [
      { type: "subtotal", amount: 72000 },
      { type: "total", amount: 72000 }
    ]
  ),
  ["totals"],
  [
    { type: "subtotal", amount: 72000 },
    { type: "tax", amount: 0 },
    { type: "total", amount: 72000 }
  ]
) as Record<string, unknown>;
const jpyUnsigned = clone(jpyCheckout);
delete jpyUnsigned.ap2;
const jpyCheckoutJwt = `${b64u(JSON.stringify({ alg: "ES256", kid: "supplier-a-2027-01" }))}.${b64u(jcs(jpyUnsigned))}.${fakeSignature("ucp-checkout-a")}`;
let jpyMandate = mutate(baseMandate(), ["claims", "checkout_jwt"], jpyCheckoutJwt);
jpyMandate = mutate(jpyMandate, ["claims", "checkout_hash"], sha256b64u(jpyCheckoutJwt));
jpyMandate = mutate(jpyMandate, ["claims", "spendwrit", "amount"], { amount_minor: 7200000, currency: "JPY" });
jpyMandate = mutate(jpyMandate, ["claims", "spendwrit", "line_items", 0, "unit_amount"], { amount_minor: 360000, currency: "JPY" });

const otherCheckoutJwt = `${b64u(JSON.stringify({ alg: "ES256", kid: "supplier-a-2027-01" }))}.${b64u(jcs({ ...clone(G.ucpCheckoutChairs), id: "chk_synthetic_a_0002", ap2: undefined }))}.${fakeSignature("other")}`;

export const MUST_REJECT_CASES: MustRejectCase[] = [
  {
    id: "F2-01-float-amount",
    title: "Float amount",
    description: "Mandate amount written as a float (4780.8) instead of integer minor units.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "amount", "amount_minor"], 4780.8), checkout, context: context() },
    expected_reason_code: "MANDATE_FLOAT_AMOUNT",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-02-empty-merchant-id",
    title: "Empty merchant ID",
    description: "spendwrit.merchant_id is the empty string.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "merchant_id"], ""), checkout, context: context() },
    expected_reason_code: "MANDATE_MERCHANT_ID_EMPTY",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-03-unbound-checkout",
    title: "Unbound checkout (hash mismatch)",
    description: "checkout_hash is the hash of a different checkout (chk_synthetic_a_0002), not of checkout_jwt; the mandate is not bound to this session.",
    input: { mandate: mutate(baseMandate(), ["claims", "checkout_hash"], sha256b64u(otherCheckoutJwt)), checkout, context: context() },
    expected_reason_code: "MANDATE_CHECKOUT_UNBOUND",
    detected_by: "mandates-library"
  },
  {
    id: "F2-04-caller-supplied-totals",
    title: "Caller-supplied totals",
    description: "The complete request carries its own totals (one dollar). Only the supplier-signed checkout's totals count.",
    input: { mandate: baseMandate(), checkout, complete_request: { ...clone(G.ucpCompleteRequestChairs), totals: [{ type: "subtotal", amount: 100 }, { type: "total", amount: 100 }] }, context: context() },
    expected_reason_code: "MANDATE_CALLER_SUPPLIED_TOTALS",
    detected_by: "schema",
    schema_target: { part: "complete_request", schema: "ucp-complete-request" }
  },
  {
    id: "F2-05-replayed-nonce",
    title: "Replayed nonce",
    description: "The same mandate is redeemed a second time; its nonce is already in the ledger.",
    input: { mandate: baseMandate(), checkout, context: context({ consumed_nonces: [G.closedMandateChairs.claims.spendwrit.nonce] }) },
    expected_reason_code: "MANDATE_NONCE_REPLAYED",
    detected_by: "mandates-library"
  },
  {
    id: "F2-06-look-alike-merchant-confusable",
    title: "Look-alike merchant (Unicode confusable)",
    description: "Merchant ID uses a Cyrillic 'а' (U+0430) for the final 'a'.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "merchant_id"], "spendwrit-supplier-\u0430"), checkout, context: context() },
    expected_reason_code: "MANDATE_MERCHANT_MISMATCH",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-07-look-alike-merchant-extra-char",
    title: "Look-alike merchant (extra character)",
    description: "Merchant ID is spendwrit-supplier-aa: ASCII and well-formed, but not the supplier's exact ID.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "merchant_id"], "spendwrit-supplier-aa"), checkout, context: context() },
    expected_reason_code: "MANDATE_MERCHANT_MISMATCH",
    detected_by: "mandates-library"
  },
  {
    id: "F2-08-jpy-x100-exponent",
    title: "JPY ×100 exponent error",
    description: "Checkout total is ¥72,000 (amount 72000, exponent 0); the mandate says 7200000 JPY, as if JPY had two decimals.",
    input: { mandate: jpyMandate, checkout: jpyCheckout, context: context() },
    expected_reason_code: "MANDATE_AMOUNT_EXPONENT_ERROR",
    detected_by: "mandates-library"
  },
  {
    id: "F2-09-expired",
    title: "Expired mandate",
    description: "Presented 31 minutes after issue: now is past exp (iat + 30 min).",
    input: { mandate: baseMandate(), checkout, context: context({ now: G.closedMandateChairs.claims.iat + 31 * 60 }) },
    expected_reason_code: "MANDATE_EXPIRED",
    detected_by: "mandates-library"
  },
  {
    id: "F2-10-lifetime-over-30-minutes",
    title: "Lifetime over 30 minutes",
    description: "exp is iat + 60 minutes; closed mandates may live at most 30 minutes even if not yet expired.",
    input: { mandate: mutate(baseMandate(), ["claims", "exp"], G.closedMandateChairs.claims.iat + 3600), checkout, context: context() },
    expected_reason_code: "MANDATE_LIFETIME_TOO_LONG",
    detected_by: "mandates-library"
  },
  {
    id: "F2-11-wrong-currency",
    title: "Wrong currency",
    description: "Mandate amount is 478080 EUR; the signed checkout is in USD.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "amount", "currency"], "EUR"), checkout, context: context() },
    expected_reason_code: "MANDATE_CURRENCY_MISMATCH",
    detected_by: "mandates-library"
  },
  {
    id: "F2-12-line-item-mismatch",
    title: "Line-item mismatch",
    description: "Mandate says 21 chairs; the signed checkout has 20.",
    input: { mandate: mutate(baseMandate(), ["claims", "spendwrit", "line_items", 0, "quantity"], 21), checkout, context: context() },
    expected_reason_code: "MANDATE_LINE_ITEMS_MISMATCH",
    detected_by: "mandates-library"
  },
  {
    id: "F2-13-missing-key-binding-cnf",
    title: "Missing key binding (no cnf)",
    description: "The issuer-signed claims have no cnf key, so no holder can be proven.",
    input: { mandate: mutate(baseMandate(), ["claims", "cnf"], undefined), checkout, context: context() },
    expected_reason_code: "MANDATE_KEY_BINDING_MISSING",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-14-missing-key-binding-jwt",
    title: "Missing key binding (no KB-JWT)",
    description: "The complete request's ap2.checkout_mandate ends after the disclosures with no KB-JWT.",
    input: {
      mandate: baseMandate(),
      checkout,
      complete_request: mutate(G.ucpCompleteRequestChairs, ["ap2", "checkout_mandate"], G.CLOSED_MANDATE_PRESENTATION.slice(0, G.CLOSED_MANDATE_PRESENTATION.lastIndexOf("~") + 1)),
      context: context()
    },
    expected_reason_code: "MANDATE_KEY_BINDING_MISSING",
    detected_by: "schema",
    schema_target: { part: "complete_request", schema: "ucp-complete-request" }
  },
  {
    id: "F2-15-alg-none",
    title: "Algorithm confusion: alg none",
    description: "The issuer-signed JWT header says alg none (WS2 re-issues it unsigned, with an empty signature). Verifiers pin ES256 by configuration and never take the algorithm from the token.",
    input: { mandate: mutate(baseMandate(), ["issuer_header", "alg"], "none"), checkout, context: context() },
    expected_reason_code: "MANDATE_ALG_NOT_ALLOWED",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-16-alg-hs256-public-key-as-secret",
    title: "Algorithm confusion: HS256 with the public key as secret",
    description: "The issuer header says HS256; WS2 re-issues it as an HMAC keyed with the authority's public JWK bytes. A verifier that took alg from the header would accept it; the pinned ES256 verifier must reject it.",
    input: { mandate: mutate(baseMandate(), ["issuer_header", "alg"], "HS256"), checkout, context: context() },
    expected_reason_code: "MANDATE_ALG_NOT_ALLOWED",
    detected_by: "schema",
    schema_target: { part: "mandate", schema: "closed-mandate-claims" }
  },
  {
    id: "F2-17-kb-nonce-mismatch",
    title: "KB-JWT nonce differs from the mandate nonce",
    description: "One nonce per mandate: the KB-JWT nonce must equal the issuer-signed spendwrit.nonce. Here the KB-JWT carries a different (well-formed) nonce, as a holder replaying the claims under a fresh key binding would.",
    input: { mandate: mutate(baseMandate(), ["key_binding", "claims", "nonce"], b64u("synthetic-other-kb-nonce-0001")), checkout, context: context() },
    expected_reason_code: "MANDATE_KB_NONCE_MISMATCH",
    detected_by: "mandates-library"
  }
];

export const MUST_REJECT_DOCUMENT = {
  title: "SpendWrit F2 must-reject file: closed mandates (ap2.checkout_mandate)",
  frozen: "2026-12-19",
  contract_version: "1.0.0",
  synthetic: true,
  how_to_use: "Each case is a decoded input. WS2 re-issues the mandate as a real ES256 SD-JWT+KB with throwaway test keys (placeholders here are not signatures), runs verification with input.context (now in Unix seconds, nonces already consumed, the supplier's exact merchant ID and origin) and must reject with expected_reason_code. Cases with detected_by 'schema' are also rejected by the JSON Schemas alone. Verifiers pin ES256 (never read alg from the token) and reject jku, jwk, x5u, x5c and crit headers (F2-15, F2-16). One nonce: the KB-JWT nonce must equal spendwrit.nonce (F2-17).",
  cases: MUST_REJECT_CASES
};
