/**
 * Open (standing) mandate: an owner-signed ES256 SD-JWT carrying one OAuth RAR (RFC 9396)
 * `authorization_details` object of type https://spendwrit.dev/rar/purchase-mandate/v1.
 * USD only, at most 90 days (exp − nbf ≤ 7,776,000 s), per-order and period caps, a verified
 * vendor. Contracts: schemas/open-mandate.json. Mapping to AP2 and Verifiable Intent: MAPPING.md.
 */
import { OPEN_MANDATE_MAX_LIFETIME_SECONDS, type Money, type OpenMandate, type PublicJwk, type PurchaseMandateRar } from "@spendwrit/contracts";
import { importEs256PublicKey, type Jwks } from "./jws.js";
import { checkMoney } from "./money.js";
import { PATTERNS, isRecord, isUnixSeconds, matches } from "./patterns.js";
import { asResult, reject, type Result } from "./result.js";
import { appendKeyBinding, issueSdJwt, verifySdJwt } from "./sd-jwt.js";
import { timingSafeEqual } from "./encoding.js";

export { OPEN_MANDATE_MAX_LIFETIME_SECONDS };

export const OPEN_MANDATE_VCT = "spendwrit.mandate.open.1" as const;
export const PURCHASE_MANDATE_RAR_TYPE = "https://spendwrit.dev/rar/purchase-mandate/v1" as const;
export const OPEN_MANDATE_DISCLOSED = ["authorization_details"] as const;

const CLAIM_MEMBERS = new Set(["iss", "sub", "vct", "iat", "nbf", "exp", "cnf", "_sd_alg", "mandate_id", "owner", "authorization_details"]);
const RAR_MEMBERS = new Set(["type", "actions", "locations", "identifier", "merchant", "category", "allowed_items", "per_order_max", "period", "card", "requires_verified_vendor"]);
const CATEGORIES = new Set(["office_furniture", "it_equipment", "general_supplies", "baking_ingredients", "packaging", "services", "other"]);
const INTERVALS = new Set(["P1D", "P7D", "P1M"]);
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_KB_MAX_AGE_SECONDS = 300;

function usd(value: unknown, what: string): Money {
  const money = checkMoney(value, what);
  if (money.currency !== "USD") reject("MANDATE_CURRENCY_MISMATCH", `${what} must be USD (contract 1.0.0 open mandates are in the ledger currency)`);
  return money;
}

/** Structural and envelope checks of the RAR object (schema rules plus the cross-field ones). */
export function checkPurchaseMandateRar(value: unknown, mandateId: string): PurchaseMandateRar {
  if (!isRecord(value)) reject("MANDATE_SIGNATURE_INVALID", "authorization_details[0] is not an object");
  const rar = value as Record<string, unknown>;
  for (const key of Object.keys(rar)) if (!RAR_MEMBERS.has(key)) reject("MANDATE_SIGNATURE_INVALID", `unexpected authorization_details member ${key}`);
  if (rar.type !== PURCHASE_MANDATE_RAR_TYPE) reject("MANDATE_SIGNATURE_INVALID", "authorization_details type is not purchase-mandate/v1");
  if (!Array.isArray(rar.actions) || rar.actions.length !== 1 || rar.actions[0] !== "purchase") reject("MANDATE_SIGNATURE_INVALID", "actions must be [\"purchase\"]");
  if (!Array.isArray(rar.locations) || rar.locations.length !== 1 || !matches(PATTERNS.https_origin, rar.locations[0])) reject("MANDATE_SIGNATURE_INVALID", "locations must be one https origin");
  if (rar.identifier !== mandateId) reject("MANDATE_SIGNATURE_INVALID", "identifier must equal mandate_id");
  const merchant = rar.merchant;
  if (!isRecord(merchant) || Object.keys(merchant).some((k) => k !== "merchant_id" && k !== "name" && k !== "origin")) reject("MANDATE_SIGNATURE_INVALID", "merchant is malformed");
  const m = merchant as Record<string, unknown>;
  if (m.merchant_id === "") reject("MANDATE_MERCHANT_ID_EMPTY", "merchant.merchant_id is empty");
  if (!matches(PATTERNS.merchant_id, m.merchant_id)) reject("MANDATE_MERCHANT_MISMATCH", "merchant.merchant_id is not an exact ASCII merchant ID");
  if (typeof m.name !== "string" || m.name.length === 0 || m.name.length > 120) reject("MANDATE_SIGNATURE_INVALID", "merchant.name is malformed");
  if (m.origin !== (rar.locations as unknown[])[0]) reject("MANDATE_MERCHANT_MISMATCH", "merchant.origin must equal locations[0]");
  if (!CATEGORIES.has(rar.category as string)) reject("MANDATE_SIGNATURE_INVALID", "category is not in the contract enum");
  const items = rar.allowed_items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 10) reject("MANDATE_LINE_ITEMS_MISMATCH", "allowed_items must hold 1..10 items");
  const skus = new Set<string>();
  for (const item of items as unknown[]) {
    if (!isRecord(item) || Object.keys(item).some((k) => k !== "sku" && k !== "title" && k !== "max_quantity")) reject("MANDATE_LINE_ITEMS_MISMATCH", "allowed item is malformed");
    const it = item as Record<string, unknown>;
    if (!matches(PATTERNS.sku, it.sku) || skus.has(it.sku)) reject("MANDATE_LINE_ITEMS_MISMATCH", "allowed item sku is malformed or repeated");
    skus.add(it.sku as string);
    if (typeof it.title !== "string" || it.title.length === 0 || it.title.length > 160) reject("MANDATE_LINE_ITEMS_MISMATCH", "allowed item title is malformed");
    if (typeof it.max_quantity !== "number" || !Number.isSafeInteger(it.max_quantity) || it.max_quantity < 1 || it.max_quantity > 1000) reject("MANDATE_LINE_ITEMS_MISMATCH", "allowed item max_quantity must be 1..1000");
  }
  const perOrder = usd(rar.per_order_max, "per_order_max");
  const period = rar.period;
  if (!isRecord(period) || Object.keys(period).some((k) => k !== "interval" && k !== "max_amount" && k !== "max_orders")) reject("MANDATE_SIGNATURE_INVALID", "period is malformed");
  const p = period as Record<string, unknown>;
  if (!INTERVALS.has(p.interval as string)) reject("MANDATE_SIGNATURE_INVALID", "period.interval must be P1D, P7D or P1M");
  const periodMax = usd(p.max_amount, "period.max_amount");
  if (typeof p.max_orders !== "number" || !Number.isSafeInteger(p.max_orders) || p.max_orders < 1 || p.max_orders > 31) reject("MANDATE_SIGNATURE_INVALID", "period.max_orders must be 1..31");
  if (perOrder.amount_minor > periodMax.amount_minor) reject("MANDATE_AMOUNT_MISMATCH", "per_order_max exceeds period.max_amount");
  const card = rar.card;
  if (!isRecord(card) || card.kind !== "velocity" || !matches(PATTERNS.card_ref, card.card_ref) || card.merchant_locked !== true || Object.keys(card).length !== 3) reject("MANDATE_SIGNATURE_INVALID", "card must be a merchant-locked velocity card reference");
  if (rar.requires_verified_vendor !== true) reject("MANDATE_SIGNATURE_INVALID", "requires_verified_vendor must be true");
  return rar as unknown as PurchaseMandateRar;
}

function checkLifetime(iat: unknown, nbf: unknown, exp: unknown): void {
  if (!isUnixSeconds(iat) || !isUnixSeconds(nbf) || !isUnixSeconds(exp)) reject("MANDATE_SIGNATURE_INVALID", "iat, nbf and exp must be integer NumericDates");
  if ((nbf as number) < (iat as number)) reject("MANDATE_SIGNATURE_INVALID", "nbf is before iat");
  if ((exp as number) <= (nbf as number)) reject("MANDATE_SIGNATURE_INVALID", "exp is not after nbf");
  if ((exp as number) - (nbf as number) > OPEN_MANDATE_MAX_LIFETIME_SECONDS) reject("MANDATE_LIFETIME_TOO_LONG", `open mandate lifetime ${(exp as number) - (nbf as number)}s exceeds 90 days`);
}

export interface IssueOpenMandateInput {
  /** The owner's signing key (passkey-gated signing service in judge mode). */
  owner: { iss: `https://${string}`; kid: string; privateKey: CryptoKey; actor_id: OpenMandate["claims"]["owner"]["actor_id"]; role: "owner" | "solo_owner" };
  /** The agent allowed to act (sub) and its key (cnf). */
  agent: { sub: OpenMandate["claims"]["sub"]; jwk: PublicJwk };
  mandate_id: string;
  authorization_details: PurchaseMandateRar;
  /** Unix seconds. */
  now: number;
  nbf?: number;
  exp: number;
}

export interface IssuedOpenMandate {
  sdJwt: string;
  header: OpenMandate["issuer_header"];
  claims: OpenMandate["claims"];
}

/** Issue an open mandate. Refuses non-USD envelopes and lifetimes over 90 days. */
export function issueOpenMandate(input: IssueOpenMandateInput): Promise<Result<IssuedOpenMandate>> {
  return asResult(async () => {
    const nbf = input.nbf ?? input.now;
    checkLifetime(input.now, nbf, input.exp);
    if (!matches(PATTERNS.open_mandate_id, input.mandate_id)) throw new Error("issueOpenMandate: mandate_id must match ^mdo_");
    if (!matches(PATTERNS.actor_id, input.agent.sub) || !matches(PATTERNS.actor_id, input.owner.actor_id)) throw new Error("issueOpenMandate: sub and owner.actor_id must be actor IDs");
    await importEs256PublicKey(input.agent.jwk, "agent cnf.jwk");
    const rar = checkPurchaseMandateRar(input.authorization_details, input.mandate_id);
    const claims: OpenMandate["claims"] = {
      iss: input.owner.iss,
      sub: input.agent.sub,
      vct: OPEN_MANDATE_VCT,
      iat: input.now,
      nbf,
      exp: input.exp,
      cnf: { jwk: input.agent.jwk },
      _sd_alg: "sha-256",
      mandate_id: input.mandate_id as OpenMandate["claims"]["mandate_id"],
      owner: { actor_id: input.owner.actor_id, role: input.owner.role },
      authorization_details: [rar]
    };
    const { _sd_alg: _ignored, ...toSign } = claims;
    void _ignored;
    const sdJwt = await issueSdJwt({ kid: input.owner.kid, claims: toSign, disclose: OPEN_MANDATE_DISCLOSED, privateKey: input.owner.privateKey });
    return { sdJwt, header: { alg: "ES256", kid: input.owner.kid, typ: "dc+sd-jwt" }, claims };
  });
}

/** Agent side: bind a presentation of the open mandate to an audience and nonce. */
export function presentOpenMandate(args: { sdJwt: string; agentPrivateKey: CryptoKey; aud: string; nonce: string; now: number }): Promise<string> {
  return appendKeyBinding(args.sdJwt, { aud: args.aud, nonce: args.nonce, iat: args.now, holderKey: args.agentPrivateKey });
}

export interface VerifyOpenMandateContext {
  /** Pinned owner JWKS. */
  ownerJwks: Jwks;
  expectedIssuer: string;
  now: number;
  /** When set, a KB-JWT is required with this aud and nonce. Without it the result says holder_bound: false. */
  keyBinding?: { aud: string; nonce: string };
  /** Leeway applied to future nbf/KB iat and to the KB-JWT max age (default 60). */
  clockSkewSeconds?: number;
  /** Oldest KB-JWT iat accepted, in seconds before now (default 300); the clock skew is added on top. */
  kbMaxAgeSeconds?: number;
}

export interface VerifiedOpenMandate {
  header: OpenMandate["issuer_header"];
  claims: OpenMandate["claims"];
  rar: PurchaseMandateRar;
  /**
   * True only when a KB-JWT was required and checked (ctx.keyBinding). False means the mandate
   * was verified as a bearer token with no proof of possession: never authorise a purchase on it.
   */
  holder_bound: boolean;
}

/** Verify an open mandate: pins, owner signature, claims, USD envelope, ≤ 90 days, validity now. */
export function verifyOpenMandate(serialized: string, ctx: VerifyOpenMandateContext): Promise<Result<VerifiedOpenMandate>> {
  return asResult(async () => {
    const skew = ctx.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    const maxAge = ctx.kbMaxAgeSeconds ?? DEFAULT_KB_MAX_AGE_SECONDS;
    if (!Number.isSafeInteger(skew) || skew < 0 || !Number.isSafeInteger(maxAge) || maxAge < 0) throw new Error("verifyOpenMandate: clockSkewSeconds and kbMaxAgeSeconds must be non-negative integers");
    const sd = await verifySdJwt(serialized, { issuerJwks: ctx.ownerJwks, requireKeyBinding: ctx.keyBinding !== undefined });
    const claims = sd.claims;
    for (const key of Object.keys(claims)) if (!CLAIM_MEMBERS.has(key)) reject("MANDATE_SIGNATURE_INVALID", `unexpected claim ${key}`);
    if (claims.iss !== ctx.expectedIssuer) reject("MANDATE_SIGNATURE_INVALID", "iss is not the pinned issuer");
    if (claims.vct !== OPEN_MANDATE_VCT) reject("MANDATE_SIGNATURE_INVALID", `vct must be ${OPEN_MANDATE_VCT}`);
    if (!matches(PATTERNS.actor_id, claims.sub)) reject("MANDATE_SIGNATURE_INVALID", "sub is malformed");
    if (!matches(PATTERNS.open_mandate_id, claims.mandate_id)) reject("MANDATE_SIGNATURE_INVALID", "mandate_id is malformed");
    const owner = claims.owner;
    if (!isRecord(owner) || !matches(PATTERNS.actor_id, owner.actor_id) || (owner.role !== "owner" && owner.role !== "solo_owner")) reject("MANDATE_SIGNATURE_INVALID", "owner is malformed");
    checkLifetime(claims.iat, claims.nbf, claims.exp);
    if ((claims.nbf as number) > ctx.now + skew) reject("MANDATE_EXPIRED", "open mandate is not yet valid (nbf)");
    if (ctx.now >= (claims.exp as number)) reject("MANDATE_EXPIRED", "open mandate expired");
    const details = claims.authorization_details;
    if (!Array.isArray(details) || details.length !== 1) reject("MANDATE_SIGNATURE_INVALID", "authorization_details must hold exactly one object");
    const rar = checkPurchaseMandateRar((details as unknown[])[0], claims.mandate_id as string);
    if (ctx.keyBinding) {
      const kb = sd.keyBinding as NonNullable<typeof sd.keyBinding>;
      if (kb.claims.aud !== ctx.keyBinding.aud) reject("MANDATE_MERCHANT_MISMATCH", "KB-JWT aud is not the expected audience");
      if (typeof kb.claims.nonce !== "string" || !timingSafeEqual(kb.claims.nonce, ctx.keyBinding.nonce)) reject("MANDATE_KB_NONCE_MISMATCH", "KB-JWT nonce differs from the expected nonce");
      if (!isUnixSeconds(kb.claims.iat) || kb.claims.iat > ctx.now + skew || kb.claims.iat < ctx.now - maxAge - skew) reject("MANDATE_SIGNATURE_INVALID", "KB-JWT iat is not fresh");
    }
    return { header: sd.header as OpenMandate["issuer_header"], claims: claims as unknown as OpenMandate["claims"], rar, holder_bound: ctx.keyBinding !== undefined };
  });
}

export interface OpenMandatePurchase {
  merchant_id: string;
  origin: string;
  card_ref: string;
  lines: { sku: string; quantity: number; unit_amount: Money }[];
  total: Money;
  /** Spend already counted in the current period (orders placed under this mandate). */
  period_spent: { amount: Money; orders: number };
  /** Merchant IDs currently verified (AgentFacts, OFAC, vendor master) — supplied by WS1/WS4. */
  verified_vendor_ids: readonly string[];
}

export interface EnvelopeCheck {
  within: boolean;
  reason_code: "OPEN_MANDATE_WITHIN_ENVELOPE" | "OPEN_MANDATE_OUTSIDE_ENVELOPE";
  /** Every rule that failed (empty when within). */
  violations: string[];
}

/**
 * Is this autonomous purchase inside the open mandate's envelope? Exact merchant and origin,
 * verified vendor, allowed SKUs within max quantities, USD, Σ lines = total, per-order cap,
 * period cap and order count. Returns the policy reason code (WS1 raises the lattice from it).
 */
export function checkOpenMandatePurchase(rar: PurchaseMandateRar, purchase: OpenMandatePurchase): EnvelopeCheck {
  const violations: string[] = [];
  if (purchase.merchant_id !== rar.merchant.merchant_id) violations.push("merchant is not the mandate's merchant");
  if (purchase.origin !== rar.locations[0]) violations.push("origin is not the mandate's location");
  if (purchase.card_ref !== rar.card.card_ref) violations.push("card is not the mandate's velocity card");
  if (rar.requires_verified_vendor && !purchase.verified_vendor_ids.includes(purchase.merchant_id)) violations.push("vendor is not on the verified vendor list");
  const money = [purchase.total, purchase.period_spent.amount, ...purchase.lines.map((l) => l.unit_amount)];
  if (money.some((m) => m.currency !== "USD" || !Number.isSafeInteger(m.amount_minor) || m.amount_minor < 0)) {
    violations.push("amounts must be USD integer minor units");
  } else {
    let sum = 0n;
    for (const line of purchase.lines) {
      const allowed = rar.allowed_items.find((item) => item.sku === line.sku);
      if (!allowed) violations.push(`sku ${line.sku} is not allowed`);
      else if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > allowed.max_quantity) violations.push(`sku ${line.sku} quantity ${line.quantity} exceeds ${allowed.max_quantity}`);
      sum += BigInt(line.unit_amount.amount_minor) * BigInt(Number.isSafeInteger(line.quantity) ? line.quantity : 0);
    }
    if (purchase.lines.length === 0) violations.push("no lines");
    if (sum !== BigInt(purchase.total.amount_minor)) violations.push("total is not the sum of the lines");
    if (purchase.total.amount_minor > rar.per_order_max.amount_minor) violations.push("total exceeds per_order_max");
    if (BigInt(purchase.period_spent.amount.amount_minor) + BigInt(purchase.total.amount_minor) > BigInt(rar.period.max_amount.amount_minor)) violations.push("period cap would be exceeded");
  }
  if (!Number.isSafeInteger(purchase.period_spent.orders) || purchase.period_spent.orders + 1 > rar.period.max_orders) violations.push("period order count would be exceeded");
  return violations.length === 0 ? { within: true, reason_code: "OPEN_MANDATE_WITHIN_ENVELOPE", violations } : { within: false, reason_code: "OPEN_MANDATE_OUTSIDE_ENVELOPE", violations };
}
