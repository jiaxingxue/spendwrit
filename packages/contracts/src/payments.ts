import type { CardRef, Id, MandateId, MerchantId, RequestId, Timestamp } from "./common.js";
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
  mandate_id: MandateId | null;
  request_id?: RequestId;
  amount: Money;
  mandate_amount?: Money;
  merchant: { network_id: string; name: string; category_code: string };
  received_at: Timestamp;
  decided_at: Timestamp;
  latency_ms: number;
  synthetic: true;
}

/** schemas/webhook-decision.json — decline by default. */
export type WebhookDecision =
  | (WebhookDecisionBase & {
      decision: "approve";
      reason_code: "WEBHOOK_APPROVED";
      default_applied: false;
      checks: { amount: "pass"; merchant: "pass"; mandate: "pass"; nonce: "pass"; kill_switch: "pass" };
    })
  | (WebhookDecisionBase & {
      decision: "decline";
      reason_code: WebhookDeclineCode;
      default_applied: boolean;
      checks: { amount: CheckResult; merchant: CheckResult; mandate: CheckResult; nonce: CheckResult; kill_switch: CheckResult };
    });
