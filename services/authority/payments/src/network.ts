/**
 * Card network mode (CARD_NETWORK_MODE Worker var): "stripe" (Stripe Issuing sandbox cards; Stripe
 * calls the real-time authorization webhook) or "simulated" (the SpendWrit simulated card network:
 * no Stripe call; the sim-acquirer signs a Stripe-shaped issuing_authorization.request with
 * SIM_NETWORK_WEBHOOK_SECRET and delivers it to the same webhook, so every mandate and webhook check
 * runs unchanged).
 *
 * The mode is set explicitly and read once per request from configuration. There is no default: a
 * missing or unknown value is null, and null refuses to mint, refuses every authorization and
 * freezes nothing at any network (fail closed). Nothing switches modes at run time; in particular a
 * Stripe error is an error in stripe mode, never a reason to use the simulated network.
 */
import { CARD_NETWORK_LABELS, type CardNetwork, type CardNetworkLabel } from "@spendwrit/contracts";
import type { D1DatabaseLike } from "../../src/d1.js";
import type { CreateCardParams, IssuingCard, StripeIssuingClient } from "./stripe.js";

export type CardNetworkMode = "stripe" | "simulated";

/** The label shown wherever a simulated card or authorization appears (UI, receipts, README, submission). */
export const SIMULATED_CARD_NETWORK_LABEL: CardNetworkLabel = CARD_NETWORK_LABELS.simulated;

/**
 * The fixed SIM_NETWORK_WEBHOOK_SECRET of PR previews (services/authority and services/sim-acquirer
 * wrangler.toml [env.preview.vars]). Public on purpose, preview only: a production deployment
 * refuses it.
 */
export const PREVIEW_SIM_NETWORK_SECRET = "preview-only-preview-only-preview-only";
export const MIN_SIM_NETWORK_SECRET_LENGTH = 32;

/** Exact match only: anything else (missing, empty, other case) is null, which fails closed. */
export function cardNetworkModeFrom(value: string | undefined): CardNetworkMode | null {
  return value === "stripe" || value === "simulated" ? value : null;
}

/** The contract's card_network value for a mode. */
export function cardNetworkOf(mode: CardNetworkMode): CardNetwork {
  return mode === "stripe" ? "stripe_issuing_sandbox" : "simulated";
}

/** card_network plus its fixed label, for receipts (contracts receipt.json, P-WS5-5). */
export function networkMarker(mode: CardNetworkMode | null): { card_network: CardNetwork; card_network_label: CardNetworkLabel } | Record<string, never> {
  if (mode === null) return {};
  const card_network = cardNetworkOf(mode);
  return { card_network, card_network_label: CARD_NETWORK_LABELS[card_network] };
}

/**
 * The simulated network's signing secret, or undefined (refuse) when it is unusable: shorter than 32
 * characters, equal to STRIPE_WEBHOOK_SECRET (the two networks never share a secret), or the public
 * preview value on a production deployment.
 */
export function usableSimNetworkSecret(secret: string | undefined, opts: { deployment: string; stripeWebhookSecret: string | undefined }): string | undefined {
  if (typeof secret !== "string" || secret.length < MIN_SIM_NETWORK_SECRET_LENGTH) return undefined;
  if (opts.stripeWebhookSecret !== undefined && secret === opts.stripeWebhookSecret) return undefined;
  if (opts.deployment === "production" && secret === PREVIEW_SIM_NETWORK_SECRET) return undefined;
  return secret;
}

const SIM_CARD_ID = /^ic_SIMNET_[0-9a-f]{24}$/;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The simulated card network's issuer: the StripeIssuingClient interface, with no Stripe call. A
 * card is a synthetic record (ic_SIMNET_<hex>) in D1 holding the same spending controls, lifecycle
 * controls and metadata the Stripe card would get. Freezing (kill switch) sets its status to
 * inactive and records when: a recorded simulated step.
 */
export class SimulatedCardIssuer implements StripeIssuingClient {
  readonly network = "simulated" as const;

  constructor(
    private readonly db: D1DatabaseLike,
    private readonly now: () => number
  ) {}

  async createCard(params: CreateCardParams, idempotencyKey: string): Promise<IssuingCard> {
    const existing = await this.db.prepare("SELECT card_ref, status FROM payment_simulated_cards WHERE idempotency_key = ?").bind(idempotencyKey).first<{ card_ref: string; status: IssuingCard["status"] }>();
    if (existing) return { id: existing.card_ref, status: existing.status };
    const card_ref = `ic_SIMNET_${hex(crypto.getRandomValues(new Uint8Array(12)))}`;
    const at = iso(this.now());
    await this.db
      .prepare(
        "INSERT INTO payment_simulated_cards (card_ref, idempotency_key, cardholder, currency, spending_controls_json, lifecycle_controls_json, metadata_json, status, frozen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING"
      )
      .bind(card_ref, idempotencyKey, params.cardholder, params.currency, JSON.stringify(params.spending_controls), JSON.stringify(params.lifecycle_controls), JSON.stringify({ ...params.metadata, card_network: "simulated" }), params.status, at, at)
      .run();
    // A concurrent create with the same key wins the insert; both callers get its card.
    const row = await this.db.prepare("SELECT card_ref, status FROM payment_simulated_cards WHERE idempotency_key = ?").bind(idempotencyKey).first<{ card_ref: string; status: IssuingCard["status"] }>();
    if (!row) throw new Error("payments: simulated card network could not record the card");
    return { id: row.card_ref, status: row.status };
  }

  async setCardStatus(cardId: string, status: "inactive" | "canceled"): Promise<IssuingCard> {
    if (!SIM_CARD_ID.test(cardId)) throw new Error("payments: not a simulated card network card");
    const at = iso(this.now());
    const result = await this.db.prepare("UPDATE payment_simulated_cards SET status = ?, frozen_at = COALESCE(frozen_at, ?), updated_at = ? WHERE card_ref = ?").bind(status, at, at, cardId).run();
    if (result.meta.changes !== 1) throw new Error("payments: unknown simulated card");
    return { id: cardId, status };
  }

  /** The recorded card (tests and the status page). */
  async card(cardId: string): Promise<{ card_ref: string; status: IssuingCard["status"]; spending_controls: CreateCardParams["spending_controls"]; lifecycle_controls: CreateCardParams["lifecycle_controls"]; metadata: Record<string, string>; frozen_at: string | null } | null> {
    const r = await this.db.prepare("SELECT * FROM payment_simulated_cards WHERE card_ref = ?").bind(cardId).first<Record<string, unknown>>();
    if (!r) return null;
    return {
      card_ref: r.card_ref as string,
      status: r.status as IssuingCard["status"],
      spending_controls: JSON.parse(r.spending_controls_json as string) as CreateCardParams["spending_controls"],
      lifecycle_controls: JSON.parse(r.lifecycle_controls_json as string) as CreateCardParams["lifecycle_controls"],
      metadata: JSON.parse(r.metadata_json as string) as Record<string, string>,
      frozen_at: (r.frozen_at as string | null) ?? null
    };
  }
}
