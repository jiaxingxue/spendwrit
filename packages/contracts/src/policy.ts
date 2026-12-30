import type { ActorId, Category, ContractVersion, Id, IsoDate, MandateId, MerchantId, Party, ReceiptId, RequestId, Role, Sha256B64u, Sku, Timestamp, VersionTuple } from "./common.js";
import type { Money } from "./money.js";
import type { OutcomeLevel } from "./outcome.js";
import type { ReasonCode } from "./reason-codes.js";

/** schemas/requisition.json */
export interface RequisitionItem {
  line_id: string;
  description: string;
  quantity: number;
  requirements: string[];
  sku?: Sku;
}

export interface Requisition {
  requisition_id: Id;
  request_id: RequestId;
  receipt_id: ReceiptId;
  org_id: Id;
  requester: { actor_id: ActorId; role: Role };
  source: "assisted" | "autonomous";
  open_mandate_id?: MandateId;
  items: RequisitionItem[];
  budget_cap: Money;
  need_by: IsoDate;
  delivery_postcode?: string;
  category?: Category;
  created_at: Timestamp;
  contract_version: ContractVersion;
  synthetic: true;
}

export type PolicyStage = "precheck" | "award" | "approval" | "reconfirm" | "autonomous";
export type OfacResult = "clear" | "grey_band" | "match" | "unavailable";

/** schemas/policy-input.json — schema fields only; no free text. */
export interface PolicyInput {
  request_id: RequestId;
  requisition_id: Id;
  org_id: Id;
  stage: PolicyStage;
  requester: Party;
  approver?: Party;
  receiver?: Party;
  category: Category;
  /** A gift card or another item that works like cash is in the purchase: always the owner. */
  cash_like_item?: boolean;
  amount: Money;
  previously_approved_amount?: Money;
  payee?: {
    merchant_id: MerchantId;
    verified_vendor: boolean;
    agentfacts_valid: boolean;
    ofac: OfacResult;
    payout_details_changed: boolean;
    payout_change_confirmed_out_of_band?: boolean;
  };
  quotes: { required_count: number; compliant_count: number; awarded_quote_hash?: Sha256B64u };
  price_reference?: { unit_amount: Money; band_low: Money; band_high: Money };
  history: { window_days: 14; aggregated_amount: Money; related_request_ids: RequestId[] };
  budget: { period: string; remaining: Money };
  open_mandate?: { mandate_id: MandateId; per_order_max: Money; period_max: Money; period_spent: Money };
  flags: { kill_switch_active: boolean; solo_mode: boolean; strict_owner: boolean };
  policy_version: string;
  evaluated_at: Timestamp;
}

/** schemas/policy-outcome.json */
export interface PolicyOutcome {
  decision_id: Id;
  request_id: RequestId;
  requisition_id: Id;
  stage: PolicyStage;
  outcome: OutcomeLevel;
  rules_outcome: OutcomeLevel;
  jev_outcome?: OutcomeLevel;
  reason_codes: [ReasonCode, ...ReasonCode[]];
  required_approver_role: "none" | "manager" | "owner" | "reviewer";
  step_up_required: boolean;
  quotes_required: number;
  linked_request_ids?: RequestId[];
  decision_digest: Sha256B64u;
  versions: VersionTuple;
  evaluated_at: Timestamp;
}

/** Rules-only evaluation (WS1). Returns rules_outcome and reason codes; WS4 combines with Jev via Strictest. */
export interface PolicyEngine {
  readonly policyVersion: string;
  evaluate(input: PolicyInput): Promise<PolicyOutcome>;
}
