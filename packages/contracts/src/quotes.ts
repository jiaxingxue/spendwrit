import type { ActorId, CompactJws, ContractVersion, HttpsOrigin, Id, IsoDate, Kid, MerchantId, RequestId, Sha256B64u, Sku, Supplier, Timestamp, UnixSeconds } from "./common.js";
import type { CurrencyCode, Money } from "./money.js";
import type { OutcomeLevel } from "./outcome.js";
import type { RequisitionItem } from "./policy.js";
import type { ReasonCode } from "./reason-codes.js";

/** schemas/quote-request.json — body + RFC 9421 (Web Bot Auth -01) signature metadata. */
export interface QuoteRequest {
  body: {
    quote_request_id: Id;
    request_id: RequestId;
    requisition_id: Id;
    buyer: { org_id: Id; origin: HttpsOrigin };
    supplier: { merchant_id: MerchantId; origin: HttpsOrigin };
    items: RequisitionItem[];
    currency: CurrencyCode;
    need_by: IsoDate;
    reply_by: Timestamp;
    contract_version: ContractVersion;
  };
  http_signature: {
    method: "POST";
    target_uri: string;
    content_digest: string;
    label: "sig1";
    covered_components: ["@method", "@authority", "@path", "content-digest", "signature-agent"];
    created: UnixSeconds;
    expires: UnixSeconds;
    keyid: string;
    alg: "ed25519";
    nonce: string;
    tag: "web-bot-auth";
    signature_agent: HttpsOrigin;
    signature: string;
  };
  synthetic: true;
}

export interface QuoteLine {
  line_id: string;
  requisition_line_id: string;
  sku: Sku;
  title: string;
  attributes?: string[];
  quantity: number;
  unit_amount: Money;
  line_total: Money;
}

export interface Totals {
  subtotal: Money;
  shipping: Money;
  tax: Money;
  total: Money;
}

export interface VolumeRule {
  min_quantity: number;
  discount_bp: number;
}

export interface SignedQuotePayload {
  quote_id: Id;
  quote_request_id: Id;
  request_id: RequestId;
  supplier: Supplier;
  lines: QuoteLine[];
  totals: Totals;
  volume_rules?: VolumeRule[];
  valid_until: Timestamp;
  delivery_by: IsoDate;
  /** UNTRUSTED supplier free text: J5 screens it; never a decision input. */
  supplier_note?: string;
  iat: UnixSeconds;
  contract_version: ContractVersion;
  synthetic: true;
}

/** schemas/signed-quote.json */
export interface SignedQuote {
  protected_header: { alg: "ES256"; kid: Kid; typ: "spendwrit-quote+jws" };
  payload: SignedQuotePayload;
  jws: CompactJws;
  quote_hash: Sha256B64u;
  synthetic: true;
}

/** schemas/award.json */
export interface Award {
  award_id: Id;
  request_id: RequestId;
  requisition_id: Id;
  quote_id: Id;
  quote_hash: Sha256B64u;
  supplier: Supplier;
  lines: QuoteLine[];
  total: Money;
  negotiation: {
    rounds: 0 | 1;
    counter_applied: boolean;
    rule?: VolumeRule;
    revised_quote_hash?: Sha256B64u;
    quoted_total: Money;
    final_total: Money;
  };
  reason_codes: [ReasonCode, ...ReasonCode[]];
  considered: { quote_id: Id; merchant_id: MerchantId; total: Money; compliant: boolean; reason_codes: ReasonCode[] }[];
  policy_decision_digest: Sha256B64u;
  awarded_at: Timestamp;
  contract_version: ContractVersion;
  synthetic: true;
}

/** schemas/approval-card.json — only signed fields and gate data. */
export interface ApprovalCard {
  card_id: Id;
  request_id: RequestId;
  award_id: Id;
  signed_fields: {
    payee: Supplier;
    amount: Money;
    lines: { sku: Sku; title: string; quantity: number; unit_amount: Money }[];
    quote_hash: Sha256B64u;
    signer_kid: Kid;
  };
  gate: {
    outcome: OutcomeLevel;
    reason_codes: [ReasonCode, ...ReasonCode[]];
    required_approver_role: "manager" | "owner" | "reviewer";
    step_up_required: boolean;
    requester_id: ActorId;
    decision_digest: Sha256B64u;
  };
  /** Only where the supplier's payout details changed. */
  payout_change?: { before: string; now: string; changed_at: Timestamp; test: boolean };
  agent_note: { label: "agent's note, not verified"; collapsed: true; text: string };
  status: "pending" | "approved" | "denied" | "expired";
  created_at: Timestamp;
  expires_at: Timestamp;
  contract_version: ContractVersion;
  synthetic: true;
}
