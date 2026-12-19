import type { ActorId, Id, ReceiptId, RequestId, Sha256B64u, Timestamp } from "./common.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";

export type RequestState =
  | "not_found"
  | "received"
  | "prechecked"
  | "quotes_requested"
  | "quotes_received"
  | "awarded"
  | "pending_approval"
  | "approved"
  | "denied"
  | "checkout_pending"
  | "paid"
  | "declined"
  | "goods_received"
  | "blocked"
  | "frozen"
  | "outcome_unknown";

export type WriteAction = "create_requisition" | "request_quotes" | "approval_decision" | "kill_switch";

/** The header every write carries; its value is the browser-generated request ID. */
export const IDEMPOTENCY_HEADER = "Idempotency-Key" as const;

/** schemas/write-ack.json */
export interface WriteAck {
  request_id: RequestId;
  receipt_id: ReceiptId;
  action: WriteAction;
  state: RequestState;
  requisition_id?: Id;
  accepted_at: Timestamp;
  replayed: boolean;
}

/** schemas/request-status.json */
export type RequestStatus =
  | {
      request_id: RequestId;
      known: true;
      receipt_id: ReceiptId;
      action: WriteAction;
      requisition_id?: Id;
      state: RequestState;
      outcome?: OutcomeLevel;
      reason_codes?: ReasonCode[];
      next?: "none" | "requester" | "manager" | "owner" | "receiver" | "reviewer" | "supplier" | "system";
      updated_at: Timestamp;
    }
  | { request_id: RequestId; known: false; state: "not_found"; updated_at: Timestamp };

export interface PasskeyStepUp {
  method: "webauthn_passkey";
  credential_id: string;
  challenge_id: Id;
  assertion: { client_data_json: string; authenticator_data: string; signature: string };
  demo_authenticator?: boolean;
}

/** schemas/approval-action.json */
export interface ApprovalAction {
  decision: "approve" | "deny";
  decision_digest: Sha256B64u;
  step_up?: PasskeyStepUp;
  comment?: string;
}

/** schemas/kill-switch.json */
export interface KillSwitchState {
  active: boolean;
  changed_at: Timestamp;
  changed_by: ActorId;
  frozen_cards: number;
  revoked_mandates: number;
  elapsed_ms: number;
  receipt_id?: ReceiptId;
}

export interface KillSwitchRequest {
  action: "engage" | "release";
  step_up: PasskeyStepUp;
  drill?: boolean;
}

/** schemas/api-error.json (RFC 9457) */
export interface ApiError {
  type: `https://spendwrit.dev/problems/${string}`;
  title: string;
  status: number;
  detail?: string;
  reason_code: ReasonCode;
  request_id?: RequestId;
}
