import type { ActorId, Id, IsoDate, ReceiptId, RequestId, Sha256B64u, Supplier, Timestamp } from "./common.js";
import type { Money } from "./money.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";
import type { ReceiptEvent, SanctionsList } from "./receipts.js";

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

export type WriteAction = "create_requisition" | "request_quotes" | "approval_decision" | "confirm_goods_received" | "kill_switch";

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

/** What the check of a supplier's signed AgentFacts found. Anything but "valid" makes its quote unusable. */
export type IdentityCheck = "valid" | "unreadable" | "bad_signature" | "expired" | "wrong_details";

/** What the check of a supplier's signed payout details found. "changed" waits for the owner; the last three make its quote unusable. */
export type PayoutCheck = "same" | "changed" | "unreadable" | "bad_signature" | "wrong_details";

/** schemas/purchase-summary.json: one supplier asked in the newest quote round. */
export interface PurchaseQuote {
  supplier: Supplier;
  status: "waiting" | "chosen" | "not_chosen" | "excluded" | "refused" | "no_answer";
  /** Only from a quote whose signature was verified. */
  total?: Money;
  delivery_by?: IsoDate;
  reason_codes: ReasonCode[];
  /** Absent when the quote itself was not valid, or came before this check. */
  identity_check?: IdentityCheck;
  /** Absent when the quote was not usable anyway, or came before this check. */
  payout_check?: PayoutCheck;
}

/** schemas/purchase-summary.json */
export interface PurchaseSummary {
  request_id: RequestId;
  requisition_id: Id;
  items: { description: string; quantity: number; requirements: string[] }[];
  budget_cap: Money;
  need_by: IsoDate;
  quotes: PurchaseQuote[];
  newest_receipt?: { receipt_id: ReceiptId; event: ReceiptEvent; recorded_at: Timestamp };
  /** The signed receipt of the purchase's entry in the books. Absent until it was entered. */
  ledger_receipt_id?: ReceiptId;
  /** Absent when the outside decision check did not run or never answered. */
  outside_check_version?: string;
  /** The sanctions list the chosen supplier was checked against; before a choice, the one behind a quote that isn't clear, or any. */
  sanctions_list?: SanctionsList;
  contract_version: "1.0.0";
  synthetic: true;
}

export interface PasskeyStepUp {
  method: "webauthn_passkey";
  credential_id: string;
  challenge_id: Id;
  assertion: { client_data_json: string; authenticator_data: string; signature: string };
}

/** schemas/approval-action.json */
export interface ApprovalAction {
  decision: "approve" | "deny";
  decision_digest: Sha256B64u;
  step_up?: PasskeyStepUp;
  /** Needed to approve a card with payout_change: checked with the supplier another way. */
  payout_change_confirmed?: true;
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
