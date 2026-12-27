import type { ActorId, Category, CardRef, CompactJws, HttpsOrigin, Kid, MandateId, MerchantId, Nonce, PublicJwk, ReceiptId, RequestId, SdJwtKb, Sha256B64u, Sku, Supplier, UnixSeconds } from "./common.js";
import type { Money } from "./money.js";

/** Closed mandate lifetime cap: exp − iat ≤ 30 minutes. */
export const CLOSED_MANDATE_MAX_LIFETIME_SECONDS = 1800 as const;

/** AP2 v0.2 checkout mandate type (code/sdk/schemas/ap2/checkout_mandate.json). */
export const AP2_CHECKOUT_MANDATE_VCT = "mandate.checkout.1" as const;

/** What a mandate says when nobody approved the purchase because the policy allows it. */
export const POLICY_ALLOWANCE_STATEMENT = "Within the requester's limit, no approval needed" as const;
/** The most a mandate without an approver may be for ($500). Suppliers hold every mandate to this. */
export const POLICY_ALLOWANCE_LIMIT = { amount_minor: 50_000, currency: "USD" } as const;

export interface ApproverSignatureRef {
  receipt_id: ReceiptId;
  kid: Kid;
  method: "inbox" | "slack" | "inbox_passkey";
}

/** receipt_id: the signed award_made receipt that records the policy's decision. */
export interface PolicyAllowance {
  basis: "within_requester_limit";
  statement: typeof POLICY_ALLOWANCE_STATEMENT;
  receipt_id: ReceiptId;
  limit: typeof POLICY_ALLOWANCE_LIMIT;
}

/** Why a purchase may be paid: exactly one of an approver's signature or the policy's own allowance. */
export type MandateBasis = { approver_signature_ref: ApproverSignatureRef; policy_allowance?: never } | { policy_allowance: PolicyAllowance; approver_signature_ref?: never };

export type SpendwritClosedMandateClaims = MandateBasis & {
  mandate_id: MandateId;
  request_id: RequestId;
  nonce: Nonce;
  quote_hash: Sha256B64u;
  policy_decision_digest: Sha256B64u;
  merchant_id: MerchantId;
  checkout_session_id: string;
  amount: Money;
  line_items: { sku: Sku; quantity: number; unit_amount: Money }[];
};

/** schemas/closed-mandate-claims.json — decoded ap2.checkout_mandate. */
export interface ClosedMandate {
  issuer_header: { alg: "ES256"; kid: Kid; typ: "dc+sd-jwt" };
  claims: {
    iss: HttpsOrigin;
    vct: typeof AP2_CHECKOUT_MANDATE_VCT;
    checkout_jwt: CompactJws;
    checkout_hash: Sha256B64u;
    iat: UnixSeconds;
    exp: UnixSeconds;
    cnf: { jwk: PublicJwk };
    _sd_alg: "sha-256";
    spendwrit: SpendwritClosedMandateClaims;
  };
  key_binding: {
    header: { alg: "ES256"; typ: "kb+jwt" };
    claims: { aud: HttpsOrigin; nonce: Nonce; iat: UnixSeconds; sd_hash: Sha256B64u };
  };
  presentation?: SdJwtKb;
  synthetic: true;
}

/** Open mandates are in the ledger currency (USD) in contract 1.0.0. */
export type UsdMoney = Money & { currency: "USD" };

/** Open mandate lifetime cap: exp − nbf ≤ 90 days (library check; JSON Schema cannot compare claims). */
export const OPEN_MANDATE_MAX_LIFETIME_SECONDS = 7776000 as const;

/** RFC 9396 authorization_details object, SpendWrit type purchase-mandate/v1. */
export interface PurchaseMandateRar {
  type: "https://spendwrit.dev/rar/purchase-mandate/v1";
  actions: ["purchase"];
  locations: [HttpsOrigin];
  identifier: MandateId;
  merchant: Supplier;
  category: Category;
  allowed_items: { sku: Sku; title: string; max_quantity: number }[];
  per_order_max: UsdMoney;
  period: { interval: "P1D" | "P7D" | "P1M"; max_amount: UsdMoney; max_orders: number };
  card: { kind: "velocity"; card_ref: CardRef; merchant_locked: true };
  requires_verified_vendor: true;
}

/** schemas/open-mandate.json — owner-signed SD-JWT with one RAR object. */
export interface OpenMandate {
  issuer_header: { alg: "ES256"; kid: Kid; typ: "dc+sd-jwt" };
  claims: {
    iss: HttpsOrigin;
    sub: ActorId;
    vct: "spendwrit.mandate.open.1";
    iat: UnixSeconds;
    nbf: UnixSeconds;
    exp: UnixSeconds;
    cnf: { jwk: PublicJwk };
    _sd_alg: "sha-256";
    mandate_id: MandateId;
    owner: { actor_id: ActorId; role: "owner" | "solo_owner" };
    authorization_details: [PurchaseMandateRar];
  };
  presentation?: SdJwtKb;
  synthetic: true;
}
