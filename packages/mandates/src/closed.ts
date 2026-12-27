/**
 * Closed mandate: UCP 2026-08-25 AP2 `ap2.checkout_mandate`, an ES256 SD-JWT with key binding
 * over the supplier-signed checkout, carrying SpendWrit's claims under `spendwrit`.
 */
import { AP2_CHECKOUT_MANDATE_VCT, CLOSED_MANDATE_MAX_LIFETIME_SECONDS, POLICY_ALLOWANCE_LIMIT, POLICY_ALLOWANCE_STATEMENT, type ApproverSignatureRef, type ClosedMandate, type Money, type PublicJwk, type ReceiptId, type SpendwritClosedMandateClaims, type UcpCheckout } from "@spendwrit/contracts";
import { checkoutHash, checkoutJwtFromCheckout, summarizeSignedCheckout, verifyCheckoutJwt, verifyMerchantAuthorization, type SignedCheckoutSummary } from "./checkout.js";
import { randomB64u, timingSafeEqual } from "./encoding.js";
import { importEs256PublicKey, verifyEs256, type Jwks } from "./jws.js";
import { checkMoney, compareAmounts } from "./money.js";
import type { NonceLedgerPort } from "./nonce-ledger.js";
import { PATTERNS, isRecord, isUnixSeconds, matches } from "./patterns.js";
import { asResult, reject, type Result } from "./result.js";
import { appendKeyBinding, issueSdJwt, peekClaims, verifySdJwt } from "./sd-jwt.js";

export { AP2_CHECKOUT_MANDATE_VCT, CLOSED_MANDATE_MAX_LIFETIME_SECONDS };

/** Claims disclosed selectively (the rest stay in the issuer-signed payload). */
export const CLOSED_MANDATE_DISCLOSED = ["checkout_jwt", "spendwrit"] as const;

const CLAIM_MEMBERS = new Set(["iss", "vct", "checkout_jwt", "checkout_hash", "iat", "exp", "cnf", "_sd_alg", "spendwrit"]);
const KB_MEMBERS = new Set(["aud", "nonce", "iat", "sd_hash"]);
const SPENDWRIT_MEMBERS = new Set(["mandate_id", "request_id", "nonce", "quote_hash", "policy_decision_digest", "approver_signature_ref", "policy_allowance", "merchant_id", "checkout_session_id", "amount", "line_items"]);
const ALLOWANCE_MEMBERS = new Set(["basis", "statement", "receipt_id", "limit"]);
const APPROVER_METHODS = new Set(["inbox", "slack", "inbox_passkey"]);
const DEFAULT_CLOCK_SKEW_SECONDS = 60;

const signingInputOf = (jws: string): string => jws.slice(0, jws.lastIndexOf("."));

export interface IssueClosedMandateInput {
  issuer: { iss: `https://${string}`; kid: string; privateKey: CryptoKey };
  /** The holder's public key (cnf.jwk); the holder signs the KB-JWT when presenting. */
  holderJwk: PublicJwk;
  /** The supplier's UCP checkout with ap2.merchant_authorization, re-read by the authority. */
  checkout: UcpCheckout | Record<string, unknown>;
  supplierJwks: Jwks;
  /** The supplier's exact merchant ID from the award (never normalised). */
  merchantId: string;
  /** If given, the signed checkout must equal the approved award (step 7). */
  approved?: { amount: Money; line_items?: { sku: string; quantity: number; unit_amount: Money }[] };
  /** Names the approver's signature, or the signed policy receipt that allowed it without one (up to POLICY_ALLOWANCE_LIMIT). */
  claims: Pick<SpendwritClosedMandateClaims, "mandate_id" | "request_id" | "quote_hash" | "policy_decision_digest"> & ({ approver_signature_ref: ApproverSignatureRef; policy_receipt_id?: never } | { policy_receipt_id: ReceiptId; approver_signature_ref?: never });
  /** Unix seconds. */
  now: number;
  /** Default and maximum 1800 (30 minutes). */
  lifetimeSeconds?: number;
  /** Test hook only; production lets the library generate 256 bits. */
  nonce?: string;
}

export interface IssuedClosedMandate {
  /** `<issuer-jwt>~<disclosures>~`: give it to the holder, who appends the KB-JWT. */
  sdJwt: string;
  header: ClosedMandate["issuer_header"];
  claims: ClosedMandate["claims"];
  nonce: string;
  mandate_id: string;
  expires_at: number;
}

function checkLines(claimed: unknown, signed: SignedCheckoutSummary["lines"], what: string): void {
  if (!Array.isArray(claimed) || claimed.length !== signed.length) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what}: ${Array.isArray(claimed) ? claimed.length : "no"} lines, signed checkout has ${signed.length}`);
  (claimed as unknown[]).forEach((raw, i) => {
    const expected = signed[i] as SignedCheckoutSummary["lines"][number];
    if (!isRecord(raw)) reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} line ${i} is malformed`);
    const line = raw as Record<string, unknown>;
    for (const key of Object.keys(line)) if (key !== "sku" && key !== "quantity" && key !== "unit_amount") reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} line ${i} has unexpected ${key}`);
    const unit = checkMoney(line.unit_amount, `${what} line ${i} unit_amount`);
    if (unit.currency !== expected.unit_amount.currency) reject("MANDATE_CURRENCY_MISMATCH", `${what} line ${i} currency ${unit.currency} differs from the signed checkout (${expected.unit_amount.currency})`);
    if (line.sku !== expected.sku || line.quantity !== expected.quantity || unit.amount_minor !== expected.unit_amount.amount_minor) {
      reject("MANDATE_LINE_ITEMS_MISMATCH", `${what} line ${i} (${String(line.sku)} × ${String(line.quantity)} @ ${unit.amount_minor}) differs from the signed checkout (${expected.sku} × ${expected.quantity} @ ${expected.unit_amount.amount_minor})`);
    }
  });
}

function checkAmount(claimed: Money, signed: SignedCheckoutSummary, what: string): void {
  if (claimed.currency !== signed.currency) reject("MANDATE_CURRENCY_MISMATCH", `${what} currency ${claimed.currency} differs from the signed checkout (${signed.currency})`);
  const code = compareAmounts(claimed, signed.total);
  if (code !== null) reject(code, `${what} ${claimed.amount_minor} ${claimed.currency} differs from the signed checkout total ${signed.total.amount_minor} ${signed.currency}`);
}

/**
 * Why this may be paid: the approver it names, or the policy's allowance. Exactly one, and never an
 * allowance above our own copy of the limit, whatever the mandate says.
 */
function checkBasis(spendwrit: Record<string, unknown>, signed: SignedCheckoutSummary): void {
  const { approver_signature_ref: ref, policy_allowance: allowance } = spendwrit;
  if ((ref === undefined) === (allowance === undefined)) reject("MANDATE_SIGNATURE_INVALID", "the mandate must name either an approver's signature or a policy allowance");
  if (allowance === undefined) {
    if (!isRecord(ref) || !matches(PATTERNS.receipt_id, ref.receipt_id) || typeof ref.kid !== "string" || ref.kid.length === 0 || !APPROVER_METHODS.has(ref.method as string)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit.approver_signature_ref is malformed");
    return;
  }
  const limit = isRecord(allowance) && isRecord(allowance.limit) ? allowance.limit : null;
  if (!isRecord(allowance) || !limit || Object.keys(allowance).some((k) => !ALLOWANCE_MEMBERS.has(k)) || Object.keys(limit).length !== 2 || allowance.basis !== "within_requester_limit" || allowance.statement !== POLICY_ALLOWANCE_STATEMENT || !matches(PATTERNS.receipt_id, allowance.receipt_id) || limit.amount_minor !== POLICY_ALLOWANCE_LIMIT.amount_minor || limit.currency !== POLICY_ALLOWANCE_LIMIT.currency) {
    reject("MANDATE_SIGNATURE_INVALID", "spendwrit.policy_allowance is malformed");
  }
  if (signed.currency !== POLICY_ALLOWANCE_LIMIT.currency || signed.total.amount_minor > POLICY_ALLOWANCE_LIMIT.amount_minor) reject("MANDATE_APPROVER_REQUIRED", `${signed.total.amount_minor} ${signed.currency} is over the ${POLICY_ALLOWANCE_LIMIT.amount_minor} ${POLICY_ALLOWANCE_LIMIT.currency} allowed without an approver`);
}

function checkMerchant(claimed: unknown, expected: string): void {
  if (claimed === "" || claimed === undefined || claimed === null) reject("MANDATE_MERCHANT_ID_EMPTY", "spendwrit.merchant_id is empty");
  // Exact, byte-for-byte: no case folding, trimming, Unicode normalisation or confusable mapping.
  if (typeof claimed !== "string" || claimed !== expected || !PATTERNS.merchant_id.test(claimed)) {
    reject("MANDATE_MERCHANT_MISMATCH", `merchant ${JSON.stringify(claimed)} is not exactly ${JSON.stringify(expected)}`);
  }
}

/**
 * Issue a closed mandate (authority side, design §2.3 step 7). The amount and line items are
 * read from the supplier-signed checkout after verifying its merchant_authorization, never from
 * the caller. The holder then calls presentClosedMandate to add key binding.
 */
export function issueClosedMandate(input: IssueClosedMandateInput): Promise<Result<IssuedClosedMandate>> {
  return asResult(async () => {
    const lifetime = input.lifetimeSeconds ?? CLOSED_MANDATE_MAX_LIFETIME_SECONDS;
    if (!Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > CLOSED_MANDATE_MAX_LIFETIME_SECONDS) reject("MANDATE_LIFETIME_TOO_LONG", `lifetime ${lifetime}s is outside 1..1800`);
    if (!isUnixSeconds(input.now)) throw new Error("issueClosedMandate: now must be integer Unix seconds");
    if (!matches(PATTERNS.https_origin, input.issuer.iss)) throw new Error("issueClosedMandate: issuer.iss must be an https origin");
    await importEs256PublicKey(input.holderJwk, "holder cnf.jwk");
    checkMerchant(input.merchantId, input.merchantId);

    const { checkoutJwt, payload } = await verifyMerchantAuthorization(input.checkout, input.supplierJwks);
    const signed = summarizeSignedCheckout(payload);
    if (input.approved) {
      checkAmount(checkMoney(input.approved.amount, "approved amount"), signed, "approved amount");
      if (input.approved.line_items) checkLines(input.approved.line_items, signed.lines, "approved");
    }
    const c = input.claims;
    if (!matches(PATTERNS.closed_mandate_id, c.mandate_id)) throw new Error("issueClosedMandate: mandate_id must match ^mdc_");
    if (!matches(PATTERNS.request_id, c.request_id)) throw new Error("issueClosedMandate: request_id must be a UUID v4");
    if (!matches(PATTERNS.sha256_b64u, c.quote_hash) || !matches(PATTERNS.sha256_b64u, c.policy_decision_digest)) throw new Error("issueClosedMandate: quote_hash and policy_decision_digest must be base64url SHA-256");
    const nonce = input.nonce ?? randomB64u(32);
    if (!matches(PATTERNS.nonce, nonce)) throw new Error("issueClosedMandate: nonce must be 22..86 base64url characters");

    const spendwrit: SpendwritClosedMandateClaims = {
      mandate_id: c.mandate_id,
      request_id: c.request_id,
      nonce,
      quote_hash: c.quote_hash,
      policy_decision_digest: c.policy_decision_digest,
      ...(c.approver_signature_ref
        ? { approver_signature_ref: { receipt_id: c.approver_signature_ref.receipt_id, kid: c.approver_signature_ref.kid, method: c.approver_signature_ref.method } }
        : { policy_allowance: { basis: "within_requester_limit", statement: POLICY_ALLOWANCE_STATEMENT, receipt_id: c.policy_receipt_id, limit: POLICY_ALLOWANCE_LIMIT } }),
      merchant_id: input.merchantId,
      checkout_session_id: signed.id,
      amount: signed.total,
      line_items: signed.lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unit_amount: l.unit_amount }))
    };
    checkBasis(spendwrit as unknown as Record<string, unknown>, signed);
    const claims: ClosedMandate["claims"] = {
      iss: input.issuer.iss,
      vct: AP2_CHECKOUT_MANDATE_VCT,
      checkout_jwt: checkoutJwt,
      checkout_hash: await checkoutHash(checkoutJwt),
      iat: input.now,
      exp: input.now + lifetime,
      cnf: { jwk: input.holderJwk },
      _sd_alg: "sha-256",
      spendwrit
    };
    const { _sd_alg: _ignored, ...toSign } = claims;
    void _ignored;
    const sdJwt = await issueSdJwt({ kid: input.issuer.kid, claims: toSign, disclose: CLOSED_MANDATE_DISCLOSED, privateKey: input.issuer.privateKey });
    return { sdJwt, header: { alg: "ES256", kid: input.issuer.kid, typ: "dc+sd-jwt" }, claims, nonce, mandate_id: c.mandate_id, expires_at: claims.exp };
  });
}

/**
 * Holder side: append the KB-JWT. Its nonce is the mandate's own spendwrit.nonce (one nonce per
 * mandate; suppliers issue none); aud is the supplier origin the mandate is presented to.
 * Throws if `holderPrivateKey` is not the private half of the mandate's cnf.jwk, so a key
 * mix-up surfaces here rather than as a rejection at the supplier.
 */
export async function presentClosedMandate(args: { sdJwt: string; holderPrivateKey: CryptoKey; aud: string; now: number }): Promise<string> {
  const claims = await peekClaims(args.sdJwt);
  const spendwrit = claims.spendwrit;
  if (!isRecord(spendwrit) || typeof spendwrit.nonce !== "string") throw new Error("presentClosedMandate: SD-JWT has no spendwrit.nonce");
  const cnf = claims.cnf;
  if (!isRecord(cnf)) throw new Error("presentClosedMandate: SD-JWT has no cnf.jwk");
  const holderPublicKey = await importEs256PublicKey(cnf.jwk, "cnf.jwk");
  const presentation = await appendKeyBinding(args.sdJwt, { aud: args.aud, nonce: spendwrit.nonce, iat: args.now, holderKey: args.holderPrivateKey });
  const kbJwt = presentation.slice(args.sdJwt.length);
  if (!(await verifyEs256(holderPublicKey, signingInputOf(kbJwt), kbJwt.slice(kbJwt.lastIndexOf(".") + 1)))) {
    throw new Error("presentClosedMandate: holderPrivateKey does not match the mandate's cnf.jwk");
  }
  return presentation;
}

export interface VerifyClosedMandateContext {
  /** Pinned JWKS of the authority (mandate issuer), e.g. fetched once from <buyer>/.well-known/jwks.json and pinned. */
  issuerJwks: Jwks;
  /** Expected `iss` (the authority origin). */
  expectedIssuer: string;
  /** The supplier's own JWKS (for checkout_jwt). */
  supplierJwks: Jwks;
  /** The verifying supplier's exact merchant ID. */
  supplierMerchantId: string;
  /** The verifying supplier's origin: the KB-JWT aud must equal it. */
  supplierOrigin: string;
  /** The supplier's current checkout session (with ap2.merchant_authorization) the mandate must be bound to. */
  checkout: UcpCheckout | Record<string, unknown>;
  /** Unix seconds. */
  now: number;
  /** Leeway for iat values in the future (default 60). exp has no leeway. */
  clockSkewSeconds?: number;
  /**
   * Nonce ledger: a consumed nonce is a replay. Required: replay protection is not opt-in, and a
   * missing ledger fails closed (MANDATE_NONCE_REPLAYED) before anything else is checked.
   */
  nonceLedger: NonceLedgerPort;
  /**
   * Default true: consume the nonce atomically as the last step, so a second use is rejected.
   * Pass false only for a read-only check (e.g. the authority's own pre-flight) that must not
   * spend the nonce; the already-consumed check still runs.
   */
  consumeNonce?: boolean;
  /** If set, spendwrit.mandate_id must equal it (e.g. the payment instrument's credential.mandate_id). */
  expectedMandateId?: string;
}

const NO_LEDGER = "no nonce ledger configured: replay protection is required, so verification fails closed";

/** The ledger, or undefined when a caller (e.g. untyped JS) left it out or passed something else. */
function requiredLedger(ctx: VerifyClosedMandateContext): NonceLedgerPort | undefined {
  const ledger = (ctx as Partial<VerifyClosedMandateContext>).nonceLedger;
  return ledger && typeof ledger.consume === "function" && typeof ledger.isConsumed === "function" ? ledger : undefined;
}

export interface VerifiedClosedMandate {
  mandate: Omit<ClosedMandate, "synthetic" | "presentation">;
  /** Line items and total recomputed from the supplier-signed checkout. */
  signedCheckout: SignedCheckoutSummary;
  nonce: string;
  mandate_id: string;
}

/**
 * Verify a presented closed mandate (supplier on UCP complete; the authority and webhook too).
 * Each failure returns its catalogue reason code; see README "Verification order".
 */
export function verifyClosedMandate(presentation: string, ctx: VerifyClosedMandateContext): Promise<Result<VerifiedClosedMandate>> {
  return asResult(async () => {
    // 0. Replay protection is mandatory: no ledger, no verification (fail closed).
    const ledger = requiredLedger(ctx);
    if (!ledger) reject("MANDATE_NONCE_REPLAYED", NO_LEDGER);
    const skew = ctx.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    // 1-2. SD-JWT+KB: header pins, key binding present, signatures, disclosures, cnf, sd_hash.
    const sd = await verifySdJwt(presentation, { issuerJwks: ctx.issuerJwks, requireKeyBinding: true });
    const claims = sd.claims;
    const kb = sd.keyBinding as NonNullable<typeof sd.keyBinding>;

    // 3. Claim set.
    for (const key of Object.keys(claims)) if (!CLAIM_MEMBERS.has(key)) reject("MANDATE_SIGNATURE_INVALID", `unexpected claim ${key}`);
    if (claims.iss !== ctx.expectedIssuer) reject("MANDATE_SIGNATURE_INVALID", `iss ${JSON.stringify(claims.iss)} is not the pinned issuer`);
    if (claims.vct !== AP2_CHECKOUT_MANDATE_VCT) reject("MANDATE_SIGNATURE_INVALID", `vct must be ${AP2_CHECKOUT_MANDATE_VCT}`);
    if (!isUnixSeconds(claims.iat) || !isUnixSeconds(claims.exp)) reject("MANDATE_SIGNATURE_INVALID", "iat and exp must be integer NumericDates");
    const sw = claims.spendwrit;
    if (!isRecord(sw)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit claims missing");
    const spendwrit = sw as Record<string, unknown>;
    for (const key of Object.keys(spendwrit)) if (!SPENDWRIT_MEMBERS.has(key)) reject("MANDATE_SIGNATURE_INVALID", `unexpected spendwrit.${key}`);

    // 4. Key binding: audience, the one nonce, KB iat.
    for (const key of Object.keys(kb.claims)) if (!KB_MEMBERS.has(key)) reject("MANDATE_SIGNATURE_INVALID", `unexpected KB-JWT claim ${key}`);
    if (kb.claims.aud !== ctx.supplierOrigin) reject("MANDATE_MERCHANT_MISMATCH", `KB-JWT aud ${JSON.stringify(kb.claims.aud)} is not this supplier's origin`);
    if (!matches(PATTERNS.nonce, spendwrit.nonce)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit.nonce is malformed");
    if (typeof kb.claims.nonce !== "string" || !timingSafeEqual(kb.claims.nonce, spendwrit.nonce as string)) reject("MANDATE_KB_NONCE_MISMATCH", "KB-JWT nonce differs from spendwrit.nonce");
    const iat = claims.iat as number;
    const exp = claims.exp as number;
    if (!isUnixSeconds(kb.claims.iat) || kb.claims.iat < iat - skew || kb.claims.iat > ctx.now + skew || kb.claims.iat >= exp) {
      reject("MANDATE_SIGNATURE_INVALID", "KB-JWT iat is outside the mandate's validity window");
    }

    // 5. Lifetime and expiry.
    if (exp <= iat) reject("MANDATE_SIGNATURE_INVALID", "exp is not after iat");
    if (exp - iat > CLOSED_MANDATE_MAX_LIFETIME_SECONDS) reject("MANDATE_LIFETIME_TOO_LONG", `lifetime ${exp - iat}s exceeds ${CLOSED_MANDATE_MAX_LIFETIME_SECONDS}s`);
    if (iat > ctx.now + skew) reject("MANDATE_EXPIRED", "mandate iat is in the future (not yet valid)");
    if (ctx.now >= exp) reject("MANDATE_EXPIRED", `mandate expired at ${exp} (now ${ctx.now})`);

    // 6. SpendWrit claim shapes (amounts are integer-checked; merchant is checked exactly in 7).
    if (!matches(PATTERNS.closed_mandate_id, spendwrit.mandate_id)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit.mandate_id is malformed");
    if (ctx.expectedMandateId !== undefined && spendwrit.mandate_id !== ctx.expectedMandateId) reject("MANDATE_CHECKOUT_UNBOUND", "the payment instrument names a different mandate");
    if (!matches(PATTERNS.request_id, spendwrit.request_id)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit.request_id is malformed");
    if (!matches(PATTERNS.sha256_b64u, spendwrit.quote_hash) || !matches(PATTERNS.sha256_b64u, spendwrit.policy_decision_digest)) reject("MANDATE_SIGNATURE_INVALID", "spendwrit digests are malformed");
    if (typeof spendwrit.checkout_session_id !== "string" || spendwrit.checkout_session_id.length === 0) reject("MANDATE_CHECKOUT_UNBOUND", "spendwrit.checkout_session_id missing");
    const amount = checkMoney(spendwrit.amount, "spendwrit.amount");

    // 7. Merchant: exact ID.
    checkMerchant(spendwrit.merchant_id, ctx.supplierMerchantId);

    // 8. Checkout binding: hash, supplier signature, the session this supplier holds.
    if (typeof claims.checkout_jwt !== "string") reject("MANDATE_CHECKOUT_UNBOUND", "checkout_jwt missing");
    const checkoutJwt = claims.checkout_jwt as string;
    if (typeof claims.checkout_hash !== "string" || !timingSafeEqual(claims.checkout_hash, await checkoutHash(checkoutJwt))) {
      reject("MANDATE_CHECKOUT_UNBOUND", "checkout_hash is not the hash of checkout_jwt");
    }
    const payload = await verifyCheckoutJwt(checkoutJwt, ctx.supplierJwks);
    // Same signed content (protected header and JCS payload) as the session this supplier holds.
    // The signature bytes may differ (ECDSA re-signing); checkout_jwt's own signature was verified above.
    if (signingInputOf(checkoutJwtFromCheckout(ctx.checkout as Record<string, unknown>)) !== signingInputOf(checkoutJwt)) {
      reject("MANDATE_CHECKOUT_UNBOUND", "checkout_jwt is not this checkout session as signed");
    }
    const signed = summarizeSignedCheckout(payload);
    if (spendwrit.checkout_session_id !== signed.id) reject("MANDATE_CHECKOUT_UNBOUND", "spendwrit.checkout_session_id is not the signed checkout id");

    // 9-11. Currency, amount (exponent table), line items: recomputed from the signed checkout only.
    checkAmount(amount, signed, "spendwrit.amount");
    checkLines(spendwrit.line_items, signed.lines, "spendwrit.line_items");

    // Who allowed it. Without an approver, only up to the limit, judged on the signed checkout's total.
    checkBasis(spendwrit, signed);

    // 12. Single use.
    const nonce = spendwrit.nonce as string;
    if (await ledger.isConsumed(nonce)) reject("MANDATE_NONCE_REPLAYED", "nonce already consumed");
    if (ctx.consumeNonce !== false) {
      const consumed = await ledger.consume({ nonce, mandate_id: spendwrit.mandate_id as string, expires_at: exp, now: ctx.now });
      if (!consumed.consumed) reject("MANDATE_NONCE_REPLAYED", "nonce already consumed (lost the atomic consume)");
    }

    return {
      mandate: {
        issuer_header: sd.header as ClosedMandate["issuer_header"],
        claims: claims as unknown as ClosedMandate["claims"],
        key_binding: kb as unknown as ClosedMandate["key_binding"]
      },
      signedCheckout: signed,
      nonce,
      mandate_id: spendwrit.mandate_id as string
    };
  });
}

/** Totals and line items are never accepted from the caller on complete (UCP ucp_request: omit). */
const CALLER_MONEY_MEMBERS = ["totals", "line_items", "currency", "amount"] as const;

/**
 * Verify a UCP complete request body (supplier side): no caller-supplied totals, a mandate
 * present, then verifyClosedMandate. The instrument's credential.mandate_id, when present, must
 * name the same mandate (checked before the nonce is consumed).
 */
export async function verifyCompleteRequest(body: unknown, ctx: VerifyClosedMandateContext): Promise<Result<VerifiedClosedMandate>> {
  if (!requiredLedger(ctx)) return { ok: false, reason_code: "MANDATE_NONCE_REPLAYED", detail: NO_LEDGER };
  if (!isRecord(body)) return { ok: false, reason_code: "MANDATE_REQUIRED", detail: "complete request is not an object" };
  for (const key of CALLER_MONEY_MEMBERS) {
    if (key in body) return { ok: false, reason_code: "MANDATE_CALLER_SUPPLIED_TOTALS", detail: `complete request carries ${key}; only the signed checkout counts` };
  }
  const ap2 = body.ap2;
  if (!isRecord(ap2) || typeof ap2.checkout_mandate !== "string" || ap2.checkout_mandate.length === 0) {
    return { ok: false, reason_code: "MANDATE_REQUIRED", detail: "complete request lacks ap2.checkout_mandate" };
  }
  const payment = body.payment;
  const instruments = isRecord(payment) && Array.isArray(payment.instruments) ? payment.instruments : [];
  const named = new Set<unknown>();
  for (const instrument of instruments) {
    const credential = isRecord(instrument) ? instrument.credential : undefined;
    if (isRecord(credential) && credential.mandate_id !== undefined) named.add(credential.mandate_id);
  }
  if (named.size > 1) return { ok: false, reason_code: "MANDATE_CHECKOUT_UNBOUND", detail: "payment instruments name different mandates" };
  const [expectedMandateId] = [...named];
  if (expectedMandateId !== undefined && typeof expectedMandateId !== "string") return { ok: false, reason_code: "MANDATE_CHECKOUT_UNBOUND", detail: "credential.mandate_id is not a string" };
  return verifyClosedMandate(ap2.checkout_mandate, expectedMandateId === undefined ? ctx : { ...ctx, expectedMandateId });
}
