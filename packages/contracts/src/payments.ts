import type { CardNetwork, CardRef, Id, MandateId, MerchantId, RequestId, Timestamp } from "./common.js";
import type { Money } from "./money.js";
import type { ReasonCode } from "./reason-codes.js";

/** schemas/authorize-request.json — supplier → sim-acquirer. */
export interface AuthorizeRequest {
  authorize_id: Id;
  idempotency_key: RequestId;
  card_ref: CardRef;
  amount: Money;
  merchant: { merchant_id: MerchantId; name: string; category_code: string; network_id: string; city: string; country: string };
  mandate_id: MandateId;
  checkout_session_id: string;
  requested_at: Timestamp;
  simulated: true;
  synthetic: true;
}

export type CheckResult = "pass" | "fail" | "not_run";

export type WebhookDeclineCode = Extract<ReasonCode, `WEBHOOK_DECLINE_${string}`>;

interface WebhookDecisionBase {
  record_id: Id;
  authorization_ref: `iauth_${string}`;
  card_ref: CardRef;
  amount: Money;
  merchant: { merchant_id?: MerchantId; network_id: string; name: string; category_code: string };
  /** Optional: which card network sent the authorization. */
  card_network?: CardNetwork;
  received_at: Timestamp;
  decided_at: Timestamp;
  latency_ms: number;
  synthetic: true;
}

/** Decline by default: these two codes, and only these, mean default_applied is true. */
export type WebhookDefaultDeclineCode = "WEBHOOK_DECLINE_TIMEOUT" | "WEBHOOK_DECLINE_ERROR";

interface WebhookDeclineBase extends WebhookDecisionBase {
  decision: "decline";
  mandate_id: MandateId | null;
  request_id?: RequestId;
  nonce?: string;
  expected_merchant_id?: MerchantId;
  mandate_amount?: Money;
  checks: { amount: CheckResult; merchant: CheckResult; mandate: CheckResult; nonce: CheckResult; kill_switch: CheckResult };
}

/**
 * schemas/webhook-decision.json — decline by default. An approve carries everything the
 * Verifier needs to recompute each check (mandate, request, nonce, expected and observed
 * merchant IDs, mandate and authorized amounts).
 */
export type WebhookDecision =
  | (WebhookDecisionBase & {
      decision: "approve";
      mandate_id: MandateId;
      request_id: RequestId;
      nonce: string;
      expected_merchant_id: MerchantId;
      mandate_amount: Money;
      merchant: { merchant_id: MerchantId; network_id: string; name: string; category_code: string };
      reason_code: "WEBHOOK_APPROVED";
      default_applied: false;
      checks: { amount: "pass"; merchant: "pass"; mandate: "pass"; nonce: "pass"; kill_switch: "pass" };
    })
  | (WebhookDeclineBase & { reason_code: WebhookDefaultDeclineCode; default_applied: true })
  | (WebhookDeclineBase & { reason_code: Exclude<WebhookDeclineCode, WebhookDefaultDeclineCode>; default_applied: false });
