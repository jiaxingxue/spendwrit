/**
 * Payments (WS5): single-use Issuing card per closed mandate, the real-time authorization webhook
 * (decline by default) and the kill switch. Sandbox only; all data is synthetic.
 *
 * Wiring: the authority Worker builds a `Payments` per request and hands it to createApp, which
 * routes POST /api/stripe/issuing-authorization here before any session check (Stripe has no
 * session; the Stripe-Signature is its authentication), and GET/POST /api/kill-switch after it.
 */
import type { VersionTuple } from "@spendwrit/contracts";
import type { D1DatabaseLike } from "../../src/d1.js";
import type { IdSource } from "../../src/ids.js";
import type { ReceiptLog } from "../../src/receipts.js";
import type { Store } from "../../src/store.js";
import { mintSingleUseCard, type ClosedMandateForCard, type MintedCard } from "./cards.js";
import { KillSwitch, PendingStepUpVerifier, type StepUpVerifier } from "./kill-switch.js";
import { PaymentsStore } from "./store.js";
import { HttpStripeIssuingClient, isStripeTestKey, MockStripeIssuingClient, type StripeIssuingClient } from "./stripe.js";
import { handleIssuingAuthorization, WEBHOOK_PATH } from "./webhook.js";

export { mintSingleUseCard, spendingControlsFor, MintRefused, type ClosedMandateForCard, type MintedCard } from "./cards.js";
export { KillSwitch, PendingStepUpVerifier, parseKillSwitchRequest, type StepUpVerifier } from "./kill-switch.js";
export { MCC_TO_STRIPE_CATEGORY } from "./mcc.js";
export { signStripePayload, verifyStripeSignature, SIGNATURE_TOLERANCE_SECONDS } from "./signature.js";
export { PaymentsStore, type CardRow } from "./store.js";
export { formEncode, HttpStripeIssuingClient, isStripeTestKey, ISSUING_CURRENCIES, MockStripeIssuingClient, STRIPE_API_VERSION, StripeApiError, type StripeIssuingClient } from "./stripe.js";
export { DEFAULT_DEADLINE_MS, handleIssuingAuthorization, WEBHOOK_PATH } from "./webhook.js";

export interface PaymentsEnv {
  DEPLOYMENT: string;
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
  stripe: StripeIssuingClient | null;
  webhookSecret: string | undefined;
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

/** The Stripe client for this deployment: real (sandbox key) in production, mock on preview/local, else none. */
export function stripeClientFor(env: PaymentsEnv): StripeIssuingClient | null {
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

export class Payments {
  readonly store: PaymentsStore;
  readonly killSwitch: KillSwitch;

  constructor(private readonly deps: PaymentsDeps) {
    this.store = new PaymentsStore(deps.db);
    this.killSwitch = new KillSwitch({ payments: this.store, core: deps.core, stripe: deps.stripe, now: deps.now, ids: deps.ids, receipts: deps.receipts, versions: deps.versions, stepUp: deps.stepUp ?? PendingStepUpVerifier, ...(deps.freezeTimeoutMs !== undefined ? { freezeTimeoutMs: deps.freezeTimeoutMs } : {}) });
  }

  isWebhook(request: Request): boolean {
    return new URL(request.url).pathname === WEBHOOK_PATH;
  }

  /** Never throws (handleIssuingAuthorization turns any failure into a decline). */
  webhook(request: Request, schedule: (work: Promise<unknown>) => void): Promise<Response> {
    const deps = { store: this.store, secret: this.deps.webhookSecret, now: this.deps.now, ids: this.deps.ids, receipts: this.deps.receipts, versions: this.deps.versions, schedule };
    return handleIssuingAuthorization(request, this.deps.deadlineMs === undefined ? deps : { ...deps, deadlineMs: this.deps.deadlineMs });
  }

  /** Mint the single-use card for a closed mandate (called by checkout once WS2 issues the mandate). */
  mintCard(input: ClosedMandateForCard): Promise<MintedCard> {
    if (!this.deps.stripe) throw new Error("payments: no Stripe client is configured on this deployment");
    return mintSingleUseCard({ store: this.store, stripe: this.deps.stripe, cardholder: this.deps.cardholder ?? "", now: this.deps.now, ids: this.deps.ids, receipts: this.deps.receipts, versions: this.deps.versions }, input);
  }
}
