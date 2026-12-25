/**
 * Payments (WS5): single-use Issuing card per closed mandate, the real-time authorization webhook
 * (decline by default) and the kill switch. Sandbox only; all data is synthetic.
 *
 * Card network (CARD_NETWORK_MODE, ./network.ts): "stripe" or "simulated", set explicitly per
 * deployment. No default; missing or unknown refuses to mint and refuses every authorization. The
 * mode is fixed for the life of a Payments object: no code path changes it, and a Stripe failure is
 * returned as a failure, never answered by the simulated network.
 *
 * Wiring: the authority Worker builds a `Payments` per request and hands it to createApp, which
 * routes POST /api/stripe/issuing-authorization here before any session check (Stripe has no
 * session; the Stripe-Signature is its authentication), and GET/POST /api/kill-switch after it.
 */
import { CARD_NETWORK_LABELS, type VersionTuple } from "@spendwrit/contracts";
import type { D1DatabaseLike } from "../../src/d1.js";
import type { IdSource } from "../../src/ids.js";
import type { ReceiptLog } from "../../src/receipts.js";
import type { Store } from "../../src/store.js";
import { MintRefused, mintSingleUseCard, type ClosedMandateForCard, type MintedCard } from "./cards.js";
import { KillSwitch, PendingStepUpVerifier, type StepUpVerifier } from "./kill-switch.js";
import { cardNetworkModeFrom, cardNetworkOf, SimulatedCardIssuer, usableSimNetworkSecret, type CardNetworkMode } from "./network.js";
import { PaymentsStore } from "./store.js";
import { HttpStripeIssuingClient, isStripeTestKey, MockStripeIssuingClient, type StripeIssuingClient } from "./stripe.js";
import { handleIssuingAuthorization, WEBHOOK_PATH, type WebhookDeps } from "./webhook.js";

export { mintSingleUseCard, spendingControlsFor, MintRefused, type ClosedMandateForCard, type MintedCard } from "./cards.js";
export { KillSwitch, PendingStepUpVerifier, parseKillSwitchRequest, type StepUpVerifier } from "./kill-switch.js";
export { MCC_TO_STRIPE_CATEGORY } from "./mcc.js";
export { cardNetworkModeFrom, cardNetworkOf, MIN_SIM_NETWORK_SECRET_LENGTH, networkMarker, PREVIEW_SIM_NETWORK_SECRET, SIMULATED_CARD_NETWORK_LABEL, SimulatedCardIssuer, usableSimNetworkSecret, type CardNetworkMode } from "./network.js";
export { signStripePayload, verifyStripeSignature, SIGNATURE_TOLERANCE_SECONDS } from "./signature.js";
export { PaymentsStore, type CardRow } from "./store.js";
export { formEncode, HttpStripeIssuingClient, isStripeTestKey, ISSUING_CURRENCIES, MockStripeIssuingClient, STRIPE_API_VERSION, StripeApiError, type StripeIssuingClient } from "./stripe.js";
export { DEFAULT_DEADLINE_MS, handleIssuingAuthorization, WEBHOOK_PATH } from "./webhook.js";

export interface PaymentsEnv {
  DEPLOYMENT: string;
  /** "stripe" | "simulated" (Worker var). Required: missing or unknown fails closed. */
  CARD_NETWORK_MODE?: string;
  /**
   * Simulated mode only: the simulated card network's signing secret (same value in the
   * sim-acquirer). Never STRIPE_WEBHOOK_SECRET. Production: a Worker secret; preview: a fixed public
   * value (PREVIEW_SIM_NETWORK_SECRET), refused in production.
   */
  SIM_NETWORK_WEBHOOK_SECRET?: string;
  /** Worker secret: Stripe sandbox secret key (sk_test_ / rk_test_). Production only. */
  STRIPE_SECRET_KEY?: string;
  /** Worker secret: the real-time authorization endpoint's signing secret. */
  STRIPE_WEBHOOK_SECRET?: string;
  /** Not a secret: the sandbox Issuing cardholder (ich_...) cards are issued to. */
  STRIPE_ISSUING_CARDHOLDER?: string;
  /** "mock" = in-memory Stripe (refused in production). */
  STRIPE_MODE?: string;
  /** Webhook deadline in ms (default 1500, clamped to 200..1800). */
  WEBHOOK_DEADLINE_MS?: string;
}

export interface PaymentsDeps {
  db: D1DatabaseLike;
  core: Store;
  /** CARD_NETWORK_MODE (cardNetworkModeFrom). Null refuses to mint and to authorize. */
  network: CardNetworkMode | null;
  /** Stripe Issuing client: used in stripe mode only, ignored otherwise. */
  stripe: StripeIssuingClient | null;
  /** STRIPE_WEBHOOK_SECRET: accepted in stripe mode only. */
  webhookSecret: string | undefined;
  /** SIM_NETWORK_WEBHOOK_SECRET, already checked by usableSimNetworkSecret: accepted in simulated mode only. */
  simNetworkSecret?: string | undefined;
  cardholder: string | undefined;
  now: () => number;
  ids: IdSource;
  receipts: ReceiptLog;
  versions: VersionTuple;
  deadlineMs?: number;
  stepUp?: StepUpVerifier;
  freezeTimeoutMs?: number;
}

let previewMock: MockStripeIssuingClient | undefined;

/**
 * The Stripe client for this deployment, in stripe mode only: real (sandbox key) in production, mock
 * on preview/local, else none. In any other mode there is no Stripe client at all.
 */
export function stripeClientFor(env: PaymentsEnv): StripeIssuingClient | null {
  if (cardNetworkModeFrom(env.CARD_NETWORK_MODE) !== "stripe") return null;
  if (env.STRIPE_MODE === "mock" && env.DEPLOYMENT !== "production") {
    previewMock ??= new MockStripeIssuingClient();
    return previewMock;
  }
  if (isStripeTestKey(env.STRIPE_SECRET_KEY)) return new HttpStripeIssuingClient(env.STRIPE_SECRET_KEY);
  return null;
}

export function deadlineFrom(env: PaymentsEnv): number {
  const n = Number(env.WEBHOOK_DEADLINE_MS ?? "1500");
  return Number.isSafeInteger(n) && n >= 200 && n <= 1800 ? n : 1500;
}

/** The simulated network's secret for this deployment, or undefined when unusable (see usableSimNetworkSecret). */
export function simNetworkSecretFor(env: PaymentsEnv): string | undefined {
  return usableSimNetworkSecret(env.SIM_NETWORK_WEBHOOK_SECRET, { deployment: env.DEPLOYMENT, stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET });
}

/** Synthetic cardholder of the simulated card network (no Stripe cardholder exists there). */
export const SIMULATED_CARDHOLDER = "ich_SIMNET_synthetic";

export class Payments {
  readonly store: PaymentsStore;
  readonly killSwitch: KillSwitch;
  /** The issuer for the configured network; null when no mode is set (or stripe mode has no client). */
  readonly issuer: StripeIssuingClient | null;
  readonly network: CardNetworkMode | null;

  constructor(private readonly deps: PaymentsDeps) {
    this.store = new PaymentsStore(deps.db);
    this.network = deps.network;
    this.issuer = deps.network === "stripe" ? deps.stripe : deps.network === "simulated" ? new SimulatedCardIssuer(deps.db, deps.now) : null;
    this.killSwitch = new KillSwitch({ payments: this.store, core: deps.core, stripe: this.issuer, network: deps.network, now: deps.now, ids: deps.ids, receipts: deps.receipts, versions: deps.versions, stepUp: deps.stepUp ?? PendingStepUpVerifier, ...(deps.freezeTimeoutMs !== undefined ? { freezeTimeoutMs: deps.freezeTimeoutMs } : {}) });
  }

  /**
   * Headers every authority API response carries, so any client (and WS7's UI) can show the
   * network: SpendWrit-Card-Network and, in simulated mode, the label "Simulated card network".
   */
  networkHeaders(): Record<string, string> {
    if (this.network === null) return { "spendwrit-card-network": "unset" };
    const network = cardNetworkOf(this.network);
    return { "spendwrit-card-network": network, "spendwrit-card-network-label": CARD_NETWORK_LABELS[network] };
  }

  isWebhook(request: Request): boolean {
    return new URL(request.url).pathname === WEBHOOK_PATH;
  }

  /** Never throws (handleIssuingAuthorization turns any failure into a decline). */
  webhook(request: Request, schedule: (work: Promise<unknown>) => void): Promise<Response> {
    // Only the configured network's secret: the other network's signature can never verify.
    const secret = this.network === "stripe" ? this.deps.webhookSecret : this.network === "simulated" ? this.deps.simNetworkSecret : undefined;
    const deps: WebhookDeps = { store: this.store, network: this.network, secret, now: this.deps.now, ids: this.deps.ids, receipts: this.deps.receipts, versions: this.deps.versions, schedule };
    if (this.deps.deadlineMs !== undefined) deps.deadlineMs = this.deps.deadlineMs;
    // Simulated mode: the simulated issuer applies the card's category and country locks first, as Stripe would.
    if (this.issuer instanceof SimulatedCardIssuer) {
      const issuer = this.issuer;
      deps.networkControls = (authorization) => issuer.spendingControlsDecline(authorization);
    }
    return handleIssuingAuthorization(request, deps);
  }

  /** Mint the single-use card for a closed mandate (called by checkout once WS2 issues the mandate). */
  async mintCard(input: ClosedMandateForCard): Promise<MintedCard> {
    if (this.network === null) throw new MintRefused('payments: refusing to mint a card: CARD_NETWORK_MODE must be "stripe" or "simulated"');
    if (!this.issuer) throw new Error("payments: no Stripe client is configured on this deployment");
    const cardholder = this.network === "simulated" ? SIMULATED_CARDHOLDER : (this.deps.cardholder ?? "");
    return mintSingleUseCard({ store: this.store, stripe: this.issuer, network: cardNetworkOf(this.network), cardholder, now: this.deps.now, ids: this.deps.ids, receipts: this.deps.receipts, versions: this.deps.versions }, input);
  }
}
