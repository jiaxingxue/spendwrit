/**
 * Card minting (design §2.3 step 7): one single-use Stripe Issuing card per closed mandate, spending
 * controls capped at the mandate amount (integer minor units in the card currency), locked to the
 * supplier's merchant category and country. Single use is also set at Stripe
 * (lifecycle_controls.cancel_after.payment_count = 1), which standard "Issuing for your business"
 * programs require. Stripe's merchant-ID spending control is a private
 * preview, so the merchant itself is locked at the webhook (network ID → SpendWrit merchant ID,
 * compared byte for byte with the mandate). Caps live in both places: the authority decides, the
 * card's controls are the backstop.
 *
 * Idempotent per mandate: a second call returns the card already minted, and the Stripe call
 * carries an idempotency key derived from the mandate ID, so a retry cannot mint a second card.
 * If Stripe mints the card but the D1 write fails, the card has no row and the webhook declines
 * every authorization on it (WEBHOOK_DECLINE_UNKNOWN_CARD): fail closed.
 *
 * Refused while the org's kill switch, or the mandate's demo run's own switch, is engaged: checked before the Stripe call, and again by the
 * conditional insert, so a mint racing an engage either lands before the engage commit (and is
 * revoked and frozen by it) or writes no row; in that case the new Stripe card is frozen at once.
 */
import { CARD_NETWORK_LABELS, CURRENCY_EXPONENTS, type CardNetwork, type CurrencyCode, type Money, type ReceiptId, type VersionTuple } from "@spendwrit/contracts";
import type { IdSource } from "../../src/ids.js";
import type { ReceiptLog } from "../../src/receipts.js";
import { MCC_TO_STRIPE_CATEGORY } from "./mcc.js";
import { ISSUING_CURRENCIES, type CreateCardParams, type StripeIssuingClient } from "./stripe.js";
import type { PaymentsStore } from "./store.js";

export interface ClosedMandateForCard {
  mandate_id: `mdc_${string}`;
  request_id: string;
  org_id: string;
  /**
   * The demo run (sandbox tenant) of the requisition, "default" outside judge mode. Required, so a
   * caller cannot mint a card that its run's kill switch and Reset demo cannot reach (PR #33 review).
   */
  demo_run: string;
  /** The mandate's spendwrit.nonce: the webhook consumes it once. */
  nonce: string;
  /** The mandate's spendwrit.amount (the approved total). */
  amount: Money;
  merchant: { merchant_id: string; network_id: string; category_code?: string; country?: string };
  /** The mandate's expiry (RFC 3339 UTC). */
  expires_at: string;
  /**
   * What the approver approved (@spendwrit/receipts approvedActionDigest). The card_minted and
   * authorization_decided receipts must name it, so no card is minted without it.
   */
  approved_action_digest: string;
}

/** contracts schemas/ucp-payment-handler.json (top level): what checkout passes as handler data. */
export interface MintedCard {
  card_ref: `ic_${string}`;
  card_kind: "single_use";
  mandate_id: `mdc_${string}`;
  expires_at: string;
  synthetic: true;
}

export interface CardDeps {
  store: PaymentsStore;
  /** Stripe Issuing (stripe mode) or the SimulatedCardIssuer (simulated mode); never chosen here. */
  stripe: StripeIssuingClient;
  /** The network `stripe` belongs to, recorded on the card row and the receipt. */
  network: CardNetwork;
  /** Stripe Issuing cardholder (ich_...) the sandbox cards are issued to (synthetic business). */
  cardholder: string;
  now: () => number;
  ids: IdSource;
  receipts: ReceiptLog;
  versions: VersionTuple;
}

export class MintRefused extends Error {}

const PATTERNS = {
  mandate_id: /^mdc_[A-Za-z0-9_-]{4,64}$/,
  request_id: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  nonce: /^[A-Za-z0-9_-]{22,86}$/,
  merchant_id: /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
  network_id: /^SYNTH[0-9A-Z]{4,20}$/,
  mcc: /^[0-9]{4}$/,
  country: /^[A-Z]{2}$/,
  cardholder: /^ich_[A-Za-z0-9_]{6,64}$/,
  demo_run: /^[A-Za-z0-9_-]{1,64}$/,
  digest: /^[A-Za-z0-9_-]{43}$/
};

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function check(input: ClosedMandateForCard, nowMs: number): void {
  const fail = (what: string) => {
    throw new MintRefused(`payments: refusing to mint a card: ${what}`);
  };
  if (!PATTERNS.mandate_id.test(input.mandate_id)) fail("mandate_id must be a closed mandate (mdc_)");
  if (!PATTERNS.request_id.test(input.request_id)) fail("request_id must be a UUID v4");
  if (!PATTERNS.nonce.test(input.nonce)) fail("nonce must be 22..86 base64url characters");
  if (typeof input.demo_run !== "string" || !PATTERNS.demo_run.test(input.demo_run)) fail("demo_run is missing or malformed");
  if (!Number.isSafeInteger(input.amount.amount_minor) || input.amount.amount_minor <= 0) fail("amount must be a positive integer number of minor units");
  if (!Object.hasOwn(CURRENCY_EXPONENTS, input.amount.currency) || !ISSUING_CURRENCIES.has(input.amount.currency)) fail(`currency ${String(input.amount.currency)} is not issuable`);
  if (input.amount.exponent !== undefined && input.amount.exponent !== CURRENCY_EXPONENTS[input.amount.currency]) fail("amount exponent does not match the currency");
  if (!PATTERNS.merchant_id.test(input.merchant.merchant_id)) fail("merchant_id is malformed");
  if (!PATTERNS.network_id.test(input.merchant.network_id)) fail("network_id must be a synthetic network merchant ID");
  if (input.merchant.category_code !== undefined && !PATTERNS.mcc.test(input.merchant.category_code)) fail("category_code must be four digits");
  if (input.merchant.country !== undefined && !PATTERNS.country.test(input.merchant.country)) fail("country must be ISO 3166 alpha-2");
  if (typeof input.approved_action_digest !== "string" || !PATTERNS.digest.test(input.approved_action_digest)) fail("approved_action_digest is missing or malformed");
  const exp = Date.parse(input.expires_at);
  if (!/Z$/.test(input.expires_at) || !Number.isFinite(exp) || exp <= nowMs) fail("mandate is expired or its expiry is unreadable");
}

/** The spending controls for a mandate's card (exported so tests can pin them). */
export function spendingControlsFor(input: ClosedMandateForCard): CreateCardParams["spending_controls"] {
  const controls: CreateCardParams["spending_controls"] = {
    spending_limits: [
      { amount: input.amount.amount_minor, interval: "per_authorization" },
      { amount: input.amount.amount_minor, interval: "all_time" }
    ]
  };
  const category = input.merchant.category_code ? MCC_TO_STRIPE_CATEGORY[input.merchant.category_code] : undefined;
  if (category) controls.allowed_categories = [category];
  if (input.merchant.country) controls.allowed_merchant_countries = [input.merchant.country];
  return controls;
}

export async function mintSingleUseCard(deps: CardDeps, input: ClosedMandateForCard): Promise<MintedCard> {
  const nowMs = deps.now();
  check(input, nowMs);
  if (!PATTERNS.cardholder.test(deps.cardholder)) {
    throw new MintRefused("payments: no Issuing cardholder is configured (STRIPE_ISSUING_CARDHOLDER)");
  }
  const demo_run = input.demo_run;
  if (await deps.store.killSwitchActive(input.org_id, demo_run)) {
    throw new MintRefused("payments: refusing to mint a card: the kill switch is engaged");
  }
  const existing = await deps.store.cardByMandate(input.mandate_id);
  if (existing) {
    if (existing.nonce !== input.nonce || existing.amount_minor !== input.amount.amount_minor || existing.currency !== input.amount.currency || existing.merchant_id !== input.merchant.merchant_id || existing.approved_action_digest !== input.approved_action_digest) {
      throw new MintRefused("payments: a card already exists for this mandate with different terms");
    }
    if (existing.card_network !== deps.network) {
      // CARD_NETWORK_MODE changed since this card was minted: refuse rather than bridge networks.
      throw new MintRefused("payments: this mandate's card was minted on the other card network");
    }
    return { card_ref: existing.card_ref as `ic_${string}`, card_kind: "single_use", mandate_id: input.mandate_id, expires_at: existing.expires_at, synthetic: true };
  }

  const params: CreateCardParams = {
    cardholder: deps.cardholder,
    currency: input.amount.currency.toLowerCase() as Lowercase<CurrencyCode>,
    type: "virtual",
    status: "active",
    spending_controls: spendingControlsFor(input),
    lifecycle_controls: { cancel_after: { payment_count: 1 } },
    metadata: { spendwrit_mandate_id: input.mandate_id, spendwrit_request_id: input.request_id, spendwrit_merchant_id: input.merchant.merchant_id, synthetic: "true" }
  };
  const card = await deps.stripe.createCard(params, `spendwrit-card-${input.mandate_id}`);
  const at = iso(nowMs);
  // Queued in the same transaction as the card row, and only if that row was written.
  const receipt = deps.receipts.stage(
    { org_id: input.org_id, demo_run },
    {
      receipt_id: deps.ids.next("rcpt") as ReceiptId,
      request_id: input.request_id,
      event: "card_minted",
      actor: { actor_id: "svc_authority", role: "system" },
      subject: { mandate_id: input.mandate_id, card_ref: card.id as `ic_${string}` },
      amount: { amount_minor: input.amount.amount_minor, currency: input.amount.currency },
      checks: [{ check: "card.spending_controls", result: "pass" }],
      approved_action_digest: input.approved_action_digest,
      card_network: deps.network,
      card_network_label: CARD_NETWORK_LABELS[deps.network],
      versions: deps.versions,
      recorded_at: at,
      synthetic: true
    },
    { select: "SELECT 1 FROM payment_cards WHERE card_ref = ?", values: [card.id] }
  );
  const written = await deps.store.insertCardIfNotKilled({
    card_ref: card.id,
    mandate_id: input.mandate_id,
    card_kind: "single_use",
    org_id: input.org_id,
    request_id: input.request_id,
    nonce: input.nonce,
    amount_minor: input.amount.amount_minor,
    currency: input.amount.currency,
    merchant_id: input.merchant.merchant_id,
    merchant_network_id: input.merchant.network_id,
    expires_at: input.expires_at,
    expires_at_s: Math.floor(Date.parse(input.expires_at) / 1000),
    state: "open",
    stripe_status: card.status,
    card_network: deps.network,
    created_at: at,
    updated_at: at,
    demo_run,
    approved_action_digest: input.approved_action_digest
  }, [receipt]);
  if (!written) {
    // The kill switch was engaged while Stripe minted the card: freeze it, record nothing, refuse.
    // If the freeze fails the card still has no row, so the webhook declines it (unknown card).
    try {
      await deps.stripe.setCardStatus(card.id, "inactive");
    } catch (error) {
      console.error("payments: could not freeze a card minted during kill switch engage (the webhook declines it)", (error as Error).message);
    }
    throw new MintRefused("payments: refusing to mint a card: the kill switch is engaged");
  }

  await deps.receipts.flush({ org_id: input.org_id, demo_run });
  return { card_ref: card.id as `ic_${string}`, card_kind: "single_use", mandate_id: input.mandate_id, expires_at: input.expires_at, synthetic: true };
}
