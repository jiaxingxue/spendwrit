import type { ActorId, Category, Id, MerchantId, RequestId, Sku, Timestamp } from "./common.js";
import type { Money } from "./money.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";

export type DecisionKind = "J1" | "J2" | "J3" | "J4" | "J5" | "J6";
/** Every DecisionClient must answer these. */
export const REQUIRED_DECISION_KINDS = ["J1", "J2", "J3", "J5"] as const;
/** Should: a client may answer unavailable for these. */
export const OPTIONAL_DECISION_KINDS = ["J4", "J6"] as const;

export interface J1Input {
  description: string;
  quantity: number;
  merchant_id?: MerchantId;
}
export interface J2Request {
  request_id: RequestId;
  description: string;
  category: Category;
  amount: Money;
  merchant_id?: MerchantId;
  requester_id: ActorId;
  session_ref?: string;
  created_at: Timestamp;
}
export interface J2Input {
  current: J2Request;
  recent: J2Request[];
}
export interface J3Input {
  requested: { description: string; requirements: string[] };
  quoted: { sku: Sku; title: string; attributes: string[] };
}
export interface J4Input {
  party_name: string;
  matcher_score_bp: number;
  candidates: string[];
}
export interface J5Input {
  text: string;
  source: "supplier_note" | "quote_line_title" | "checkout_message" | "peer_answer";
}
export interface J6Input {
  rules_outcome: OutcomeLevel;
  category: Category;
  amount: Money;
  budget_remaining?: Money;
}

export interface DecisionInputs {
  J1: J1Input;
  J2: J2Input;
  J3: J3Input;
  J4: J4Input;
  J5: J5Input;
  J6: J6Input;
}

/** schemas/decision-request.json */
export type DecisionRequest = {
  [K in DecisionKind]: {
    decision_id: Id;
    request_id: RequestId;
    kind: K;
    input: DecisionInputs[K];
    deadline_ms: number;
    requested_at: Timestamp;
    synthetic: true;
  };
}[DecisionKind];

export interface DecisionLabels {
  J1: "categorized";
  J2: "split_intent" | "no_split_intent";
  J3: "match" | "substitute" | "mismatch";
  J4: "clear" | "review";
  J5: "clean" | "suspicious";
  J6: "raise" | "no_raise";
}

interface DecisionResponseBase {
  decision_id: Id;
  model_version: string;
  latency_ms: number;
  replayed: boolean;
  synthetic: true;
}

/** schemas/decision-response.json */
export type DecisionResponse =
  | {
      [K in DecisionKind]: DecisionResponseBase & {
        kind: K;
        status: "ok";
        label: DecisionLabels[K];
        /** Calibrated probability in [0, 1]. */
        confidence: number;
        threshold: number;
        outcome_floor: OutcomeLevel;
        reason_code: ReasonCode;
        category?: Category;
        ledger_account?: string;
        linked_request_ids?: RequestId[];
      };
    }[DecisionKind]
  | (DecisionResponseBase & {
      kind: DecisionKind;
      status: "unavailable";
      reason_code: "JEV_UNAVAILABLE" | "JEV_UNAVAILABLE_STRICT_OWNER";
    });

/**
 * WS9 implements (Jev client, mock client, replay client); WS4 calls. A client never approves
 * and never lowers an outcome: its outcome_floor only feeds Strictest.
 */
export interface DecisionClient {
  decide(request: DecisionRequest): Promise<DecisionResponse>;
  /** Cheap health check; false means callers should treat every decision as unavailable. */
  isAvailable(): Promise<boolean>;
}
