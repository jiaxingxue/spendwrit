/**
 * Read seams for `get_mandate` and `verify_receipt`. Both read only; neither can return a
 * replayable credential.
 *
 * Both read D1: the signed chain (../../src/receipt-chains.ts) and closed mandates
 * (../../src/mandates.ts). Where a source is not wired, the UNAVAILABLE_ ones below make the tool
 * answer a plain error saying so, never invented data.
 */
import type { ChainExport, MandateId } from "@spendwrit/contracts";
import type { Jwks, TrustedPoint } from "@spendwrit/receipts";
import type { Persona } from "../../src/session.js";

/** The decoded claims a reader needs (contracts mcp/tools.json get_mandate summary). */
export interface MandateSummary {
  iss: string;
  iat: number;
  nbf?: number;
  exp: number;
  merchant_id: string;
  request_id?: string;
  checkout_hash?: string;
  policy_decision_digest?: string;
  amount?: { amount_minor: number; currency: string };
  line_items?: { sku: string; quantity: number; unit_amount: { amount_minor: number; currency: string } }[];
  per_order_max?: { amount_minor: number; currency: string };
  period?: { interval: "P1D" | "P7D" | "P1M"; max_amount: { amount_minor: number; currency: string }; max_orders: number };
  allowed_skus?: string[];
}

export interface MandateRecord {
  mandate_id: MandateId;
  kind: "closed" | "open";
  /** Owning org: a persona of another org sees "not found", exactly like an unknown ID. */
  org_id: string;
  /** Owning sandbox demo run (DEFAULT_DEMO_RUN when the issuing session had none): another run sees "not found" too. */
  demo_run: string;
  revoked: boolean;
  consumed: boolean;
  summary: MandateSummary;
  presentation_digest: string;
  /** What the approver approved (receipt.json approved_action_digest), for verify_receipt's mandate_binding. */
  approved_action_digest?: string;
}

export interface MandateSource {
  /** Null when this deployment has no mandate store. */
  readonly available: boolean;
  get(mandate_id: string): Promise<MandateRecord | null>;
}

export interface ReceiptChain {
  chain: ChainExport;
  /** The authority's public JWKS and the kids pinned for receipts and approvals (DECISIONS #10). */
  jwks: Jwks;
  receiptKids: readonly string[];
  approverKids: readonly string[];
  /** Set when the chain starts after seq 0: the receipt before it, as this deployment recorded it. */
  anchor?: TrustedPoint;
}

export interface ReceiptChainSource {
  readonly available: boolean;
  /** The part of the caller's chain (their org and demo run) that ends at what they ask about. */
  load(persona: Persona, query: { receipt_id: string } | { request_id: string }): Promise<ReceiptChain | null>;
}

export const UNAVAILABLE_MANDATES: MandateSource = {
  available: false,
  async get() {
    return null;
  }
};

export const UNAVAILABLE_RECEIPTS: ReceiptChainSource = {
  available: false,
  async load() {
    return null;
  }
};
