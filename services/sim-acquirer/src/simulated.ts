/**
 * The SpendWrit simulated card network (CARD_NETWORK_MODE = "simulated"). Shown everywhere as
 * "Simulated card network". All data is synthetic; no Stripe call is made.
 *
 * It stands in for the one thing the unfunded Stripe sandbox can't do: carry an authorization from
 * the supplier's charge to the authority's real-time authorization webhook. From the supplier's
 * authorize request it builds a Stripe-shaped `issuing_authorization.request` event (the fields the
 * webhook reads, as Stripe sends them), signs it the way Stripe does (Stripe-Signature
 * `t=<unix>,v1=<HMAC-SHA256(secret, "<t>.<body>")>`) with SIM_NETWORK_WEBHOOK_SECRET, never
 * STRIPE_WEBHOOK_SECRET, and POSTs it over the AUTHORITY service binding to the authority's
 * webhook path. The authority runs the same handler as for Stripe, so every check is unchanged:
 * signature, mandate, amount, currency, merchant, single-use nonce, kill switch, decline by
 * default, deadline. It decides nothing itself.
 *
 * Like Stripe: the authority's {"approved": bool} is the answer; no answer within 2 s is a decline.
 * Unlike Stripe, a 401 or 503 from the authority is reported as an error, so a mode or secret
 * mismatch shows up instead of looking like an ordinary decline.
 *
 * Retries: the authorization ID is derived from the supplier's idempotency key, and a retry in the
 * same isolate gets the first answer. A retry that reaches a fresh isolate re-sends the event; the
 * card's nonce is then already used, so it is declined (fail closed, never a second charge).
 */
import { CARD_NETWORK_LABELS, type AuthorizeRequest } from "@spendwrit/contracts";
import { MCC_TO_STRIPE_CATEGORY, STRIPE_API_VERSION, type AuthorizeResponse } from "./authorize.js";

/** "Simulated card network": the label shown wherever a simulated card or authorization appears. */
export const SIMULATED_CARD_NETWORK_LABEL = CARD_NETWORK_LABELS.simulated;
/** The authority's webhook path (services/authority/payments/src/webhook.ts WEBHOOK_PATH). */
export const AUTHORITY_WEBHOOK_PATH = "/api/stripe/issuing-authorization";
/** Stripe waits 2 s for the webhook, then applies the timeout setting (decline). */
export const SIM_NETWORK_TIMEOUT_MS = 2000;
export const MIN_SIM_NETWORK_SECRET_LENGTH = 32;
/** Same public preview value as services/authority PREVIEW_SIM_NETWORK_SECRET; refused in production. */
export const PREVIEW_SIM_NETWORK_SECRET = "preview-only-preview-only-preview-only";

export interface FetcherLike {
  fetch(input: string, init: RequestInit): Promise<Response>;
}

const encoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

/** Stripe-Signature header for a raw body, exactly as Stripe builds it. */
export async function signLikeStripe(rawBody: string, secret: string, timestampSeconds: number): Promise<string> {
  return `t=${timestampSeconds},v1=${await hmacHex(secret, `${timestampSeconds}.${rawBody}`)}`;
}

/** The secret, or undefined (refuse) when unusable: too short, or the public preview value in production. */
export function usableSimNetworkSecret(secret: string | undefined, deployment: string): string | undefined {
  if (typeof secret !== "string" || secret.length < MIN_SIM_NETWORK_SECRET_LENGTH) return undefined;
  if (deployment === "production" && secret === PREVIEW_SIM_NETWORK_SECRET) return undefined;
  return secret;
}

/** Deterministic per idempotency key, so a retry names the same authorization (as Stripe's would). */
export async function simulatedAuthorizationId(idempotencyKey: string): Promise<`iauth_SIMNET_${string}`> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`spendwrit-simnet:${idempotencyKey}`)));
  return `iauth_SIMNET_${hex(digest).slice(0, 24)}`;
}

/** The Stripe-shaped issuing_authorization.request event for an authorize request (synthetic). */
export function simulatedAuthorizationEvent(req: AuthorizeRequest, authorizationId: string, createdSeconds: number): Record<string, unknown> | null {
  const category = MCC_TO_STRIPE_CATEGORY[req.merchant.category_code];
  if (!category) return null;
  const currency = req.amount.currency.toLowerCase();
  return {
    id: `evt_SIMNET_${authorizationId.slice("iauth_SIMNET_".length)}`,
    object: "event",
    api_version: STRIPE_API_VERSION,
    created: createdSeconds,
    type: "issuing_authorization.request",
    livemode: false,
    data: {
      object: {
        id: authorizationId,
        object: "issuing.authorization",
        livemode: false,
        approved: false,
        amount: 0,
        currency,
        status: "pending",
        authorization_method: "online",
        card: { id: req.card_ref, object: "issuing.card", livemode: false },
        merchant_data: { name: req.merchant.name, category, category_code: req.merchant.category_code, network_id: req.merchant.network_id, city: req.merchant.city, country: req.merchant.country },
        pending_request: { amount: req.amount.amount_minor, currency, merchant_amount: req.amount.amount_minor, merchant_currency: currency, is_amount_controllable: false },
        metadata: { spendwrit_card_network: "simulated", synthetic: "true" }
      }
    }
  };
}

export type SimulatedAuthorizeResponse = (AuthorizeResponse & { status: "approved" | "declined" }) & { card_network: "simulated"; card_network_label: typeof SIMULATED_CARD_NETWORK_LABEL };

export class SimulatedCardNetwork {
  readonly network = "simulated" as const;
  private readonly answers = new Map<string, { status: number; body: SimulatedAuthorizeResponse | AuthorizeResponse }>();

  constructor(
    private readonly authority: FetcherLike,
    private readonly secret: string,
    private readonly now: () => number = () => Date.now(),
    private readonly timeoutMs = SIM_NETWORK_TIMEOUT_MS
  ) {}

  async authorize(req: AuthorizeRequest): Promise<{ status: number; body: SimulatedAuthorizeResponse | AuthorizeResponse }> {
    const seen = this.answers.get(req.idempotency_key);
    if (seen) return seen;
    const authorizationId = await simulatedAuthorizationId(req.idempotency_key);
    const nowS = Math.floor(this.now() / 1000);
    const event = simulatedAuthorizationEvent(req, authorizationId, nowS);
    if (!event) return { status: 422, body: { status: "error", detail: `no Stripe category for MCC ${req.merchant.category_code}` } };
    const raw = JSON.stringify(event);
    const signature = await signLikeStripe(raw, this.secret, nowS);

    let approved: boolean;
    try {
      const response = await this.authority.fetch(`https://authority.internal${AUTHORITY_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        body: raw,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (response.status === 401 || response.status === 503) {
        // Not a decision: the authority refused the network itself (mode or secret mismatch).
        return { status: 502, body: { status: "error", detail: `authority refused the simulated card network (${response.status}); check CARD_NETWORK_MODE and SIM_NETWORK_WEBHOOK_SECRET on both Workers` } };
      }
      const body = (await response.json().catch(() => null)) as { approved?: unknown } | null;
      // Anything but an explicit {"approved": true} is a decline (decline by default).
      approved = response.status === 200 && body?.approved === true;
    } catch (error) {
      // Stripe declines when the webhook doesn't answer in time; so does the simulated network.
      if ((error as Error)?.name !== "TimeoutError" && (error as Error)?.name !== "AbortError") {
        return { status: 502, body: { status: "error", detail: `simulated card network could not reach the authority: ${(error as Error)?.name ?? "error"}` } };
      }
      approved = false;
    }
    const result = {
      status: 200,
      body: { status: approved ? "approved" : "declined", authorization_ref: authorizationId, simulated: true, synthetic: true, card_network: "simulated", card_network_label: SIMULATED_CARD_NETWORK_LABEL } as SimulatedAuthorizeResponse
    };
    this.answers.set(req.idempotency_key, result);
    return result;
  }
}
