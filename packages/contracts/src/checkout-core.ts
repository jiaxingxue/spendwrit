import type { CardRef, CompactJws, ContractVersion, DetachedJws, Es256JwsHeader, Id, Kid, MandateId, RequestId, SdJwtKb, Sha256B64u, Sku, Supplier, Timestamp } from "./common.js";
import type { CurrencyCode, Money } from "./money.js";
import type { Totals } from "./quotes.js";

export type CheckoutProtocol = "ucp" | "acp";
/** Pinned: UCP 2026-08-25; ACP 2026-04-17 (beta). */
export type CheckoutProtocolVersion = "2026-08-25" | "2026-04-17";
export type CoreCheckoutStatus = "open" | "ready" | "completing" | "completed" | "canceled" | "expired";

/** schemas/checkout-session.json — the protocol-neutral session. */
export interface CheckoutSession {
  session_id: string;
  protocol: CheckoutProtocol;
  protocol_version: CheckoutProtocolVersion;
  supplier: Supplier;
  status: CoreCheckoutStatus;
  currency: CurrencyCode;
  lines: { line_id: string; sku: Sku; title: string; quantity: number; unit_amount: Money; line_total: Money }[];
  totals: Totals;
  signature?: { merchant_authorization: DetachedJws; protected_header: Es256JwsHeader; kid: Kid; checkout_jwt: CompactJws; checkout_hash: Sha256B64u };
  award_id: Id;
  request_id: RequestId;
  expires_at: Timestamp;
  contract_version: ContractVersion;
  synthetic: true;
}

/** A session the supplier has signed (signature present). */
export type SignedCheckout = CheckoutSession & { signature: NonNullable<CheckoutSession["signature"]> };

/** schemas/ucp-payment-handler.json (top level) — data for handler com.spendwrit.issuing_card. Never a PAN. */
export interface IssuingCardHandlerData {
  card_ref: CardRef;
  card_kind: "single_use" | "velocity";
  mandate_id: MandateId;
  expires_at: Timestamp;
  synthetic: true;
}

export interface CreateSessionInput {
  award_id: Id;
  request_id: RequestId;
  supplier: Supplier;
  lines: { sku: Sku; quantity: number }[];
  currency: CurrencyCode;
}

export interface CompleteInput {
  session_id: string;
  /** Serialized ap2.checkout_mandate (SD-JWT+KB). */
  mandate: SdJwtKb;
  handler_data: IssuingCardHandlerData;
  /** UUID; the binding sends it as the protocol's idempotency key. Totals are never passed: only the signed checkout's count. */
  idempotency_key: RequestId;
}

export type CompleteResult =
  | { status: "completed"; session: CheckoutSession; order_id: string }
  | { status: "rejected"; reason_code: string; protocol_error_code?: string }
  | { status: "outcome_unknown" };

/**
 * The one internal checkout interface (packages/checkout-core). Policy code sees only these
 * types; UCP and ACP fields stay inside the bindings.
 */
export interface CheckoutCore {
  createSession(input: CreateSessionInput): Promise<CheckoutSession>;
  /** Re-reads the session from the supplier and verifies its signature before returning it. */
  getSignedCheckout(sessionId: string): Promise<SignedCheckout>;
  complete(input: CompleteInput): Promise<CompleteResult>;
}

/** Translates between the core and one protocol's wire types. */
export interface CheckoutBinding<WireSession, WireComplete> {
  readonly protocol: CheckoutProtocol;
  readonly version: CheckoutProtocolVersion;
  toCore(wire: WireSession, context: { award_id: Id; request_id: RequestId; supplier: Supplier }): CheckoutSession;
  toCompleteRequest(input: CompleteInput, handlerId: string): WireComplete;
}

// ---- UCP 2026-08-25 binding types (mirror upstream names; see schemas/ucp-*.json) ----

export interface UcpTotal {
  type: "subtotal" | "items_discount" | "discount" | "fulfillment" | "tax" | "fee" | "total";
  display_text?: string;
  amount: number;
}

export interface UcpLineItem {
  id: string;
  item: { id: Sku; title: string; price: number };
  quantity: number;
  totals: UcpTotal[];
}

/** schemas/ucp-checkout.json */
export interface UcpCheckout {
  ucp: { version: "2026-08-25"; [key: string]: unknown };
  id: string;
  status: "incomplete" | "requires_escalation" | "ready_for_complete" | "complete_in_progress" | "completed" | "canceled";
  currency: CurrencyCode;
  line_items: UcpLineItem[];
  totals: UcpTotal[];
  links: { type: string; url: string; title?: string }[];
  expires_at?: string;
  ap2: { merchant_authorization: DetachedJws; [key: string]: unknown };
  [key: string]: unknown;
}

export interface UcpIssuingCardCredential {
  type: "spendwrit_issuing_card_ref";
  token: CardRef;
  expiry: Timestamp;
  mandate_id: MandateId;
}

export interface UcpIssuingCardInstrument {
  id: string;
  handler_id: string;
  type: "card";
  selected: true;
  display?: { description: string };
  credential: UcpIssuingCardCredential;
}

/** schemas/ucp-complete-request.json — no totals, no line items. */
export interface UcpCompleteRequest {
  payment: { instruments: [UcpIssuingCardInstrument] };
  ap2: { checkout_mandate: SdJwtKb };
}

export interface UcpPaymentHandlerDeclaration {
  id: string;
  version: "2026-08-25";
  spec: string;
  schema: string;
  available_instruments: [{ type: "card" }];
  config: { acquirer: "spendwrit-sim-acquirer"; authority_jwks_uri: string; requires_ap2_mandate: true };
}

// ---- ACP 2026-04-17 (beta) binding types, Supplier B only ----
// Field names from spec/2026-04-17/json-schema/schema.agentic_checkout.json (CheckoutSessionBase,
// LineItem, Total, CheckoutSessionCompleteRequest, PaymentData) at agentic-commerce-protocol
// commit 7fdd78df677a94dce04c770644b0fbbb1401272b. Only the members SpendWrit reads are typed.

export interface AcpTotal {
  type: string;
  display_text: string;
  amount: number;
}

export interface AcpLineItem {
  id: string;
  item: { id: string; name?: string; unit_amount?: number };
  quantity: number;
  totals: AcpTotal[];
}

export interface AcpCheckoutSession {
  id: string;
  status: "incomplete" | "not_ready_for_payment" | "requires_escalation" | "authentication_required" | "ready_for_payment" | "pending_approval" | "complete_in_progress" | "completed" | "canceled" | "in_progress" | "expired";
  /** ACP examples use lower-case ISO 4217 codes (e.g. "usd"); the binding upper-cases them. */
  currency: string;
  line_items: AcpLineItem[];
  totals: AcpTotal[];
  fulfillment_options: unknown[];
  messages: unknown[];
  links: unknown[];
  capabilities: Record<string, unknown>;
}

export interface AcpCompleteRequest {
  payment_data: {
    handler_id: string;
    instrument: { type: "card"; credential: { type: "spendwrit_issuing_card_ref"; token: CardRef } };
  };
}

export type UcpBinding = CheckoutBinding<UcpCheckout, UcpCompleteRequest>;
export type AcpBinding = CheckoutBinding<AcpCheckoutSession, AcpCompleteRequest>;
