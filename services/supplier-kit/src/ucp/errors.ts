/**
 * UCP 2026-08-25 messages and error responses (upstream common/types/message_error.json,
 * error_response.json) and the mapping from mandate reason codes to the AP2 extension's error
 * codes (payment_ap2_mandate.json $defs.error_code). The SpendWrit reason code rides along in
 * `reason_code` (message objects are open upstream); nothing reads it for a decision.
 */
import type { MandateReasonCode } from "@spendwrit/mandates";
import { UCP_VERSION } from "./profile.js";

export type Ap2ErrorCode = "mandate_required" | "agent_missing_key" | "mandate_invalid_signature" | "mandate_expired" | "mandate_scope_mismatch" | "merchant_authorization_invalid" | "merchant_authorization_missing";

export type Severity = "recoverable" | "requires_buyer_input" | "requires_buyer_review" | "unrecoverable";

export interface UcpMessage {
  type: "error" | "warning" | "info";
  code: string;
  content: string;
  severity?: Severity;
  path?: string;
  reason_code?: string;
}

export function ap2ErrorCode(reason: MandateReasonCode | string): Ap2ErrorCode {
  switch (reason) {
    case "MANDATE_REQUIRED":
      return "mandate_required";
    case "MANDATE_SIGNATURE_INVALID":
    case "MANDATE_ALG_NOT_ALLOWED":
    case "MANDATE_KEY_BINDING_MISSING":
    case "MANDATE_KB_NONCE_MISMATCH":
      return "mandate_invalid_signature";
    case "MANDATE_EXPIRED":
    case "MANDATE_LIFETIME_TOO_LONG":
      return "mandate_expired";
    case "MERCHANT_AUTHORIZATION_INVALID":
      return "merchant_authorization_invalid";
    case "MERCHANT_AUTHORIZATION_MISSING":
      return "merchant_authorization_missing";
    default:
      // Bound to another checkout, merchant, amount, line set or currency; replayed nonce;
      // caller-supplied totals.
      return "mandate_scope_mismatch";
  }
}

export function errorMessage(code: string, content: string, severity: Severity, extra: { path?: string; reason_code?: string } = {}): UcpMessage {
  return { type: "error", code, content, severity, ...extra };
}

/** UCP error_response: no checkout resource to return. */
export function errorResponse(messages: UcpMessage[]) {
  return { ucp: { version: UCP_VERSION, status: "error" as const }, messages };
}
