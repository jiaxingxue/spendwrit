import type { OutcomeLevel } from "./outcome.js";

/**
 * The reason-code catalogue. Source of truth for `catalogue/reason-codes.json` and the
 * `reason-codes.json` schema enum (a test keeps all three identical).
 *
 * `outcome` is the lattice level the code raises a policy decision to at least, or null
 * when the code is informational or is a rejection outside the policy lattice (mandate
 * verification failures, webhook declines, transport errors).
 */
export const REASON_KINDS = ["policy", "jev", "vendor", "quote", "award", "approval", "mandate", "webhook", "system"] as const;
export type ReasonKind = (typeof REASON_KINDS)[number];

export const UCP_AP2_ERROR_CODES = [
  "mandate_required",
  "agent_missing_key",
  "mandate_invalid_signature",
  "mandate_expired",
  "mandate_scope_mismatch",
  "merchant_authorization_invalid",
  "merchant_authorization_missing"
] as const;
/** UCP 2026-08-25 AP2 error codes (source/schemas/common/payment_ap2_mandate.json $defs.error_code). */
export type UcpAp2ErrorCode = (typeof UCP_AP2_ERROR_CODES)[number];

export interface ReasonCodeEntry {
  code: string;
  kind: ReasonKind;
  outcome: OutcomeLevel | null;
  owner: "WS1" | "WS2" | "WS3" | "WS4" | "WS5" | "WS6" | "WS7" | "WS9";
  source: string;
  summary: string;
  ucp_error_code?: UcpAp2ErrorCode;
}

export const REASON_CODE_CATALOGUE = [
  // Delegation of authority (design §4: staff ≤ $500, manager ≤ $5,000, owner above)
  { code: "DOA_WITHIN_STAFF_LIMIT", kind: "policy", outcome: "APPROVE_WITHIN_LIMIT", owner: "WS1", source: "design §4 DoA", summary: "Total is within the requester's own limit (staff ≤ $500)." },
  { code: "DOA_NEEDS_MANAGER", kind: "policy", outcome: "NEEDS_MANAGER", owner: "WS1", source: "design §4 DoA", summary: "Total is above the staff limit and within the manager limit (≤ $5,000)." },
  { code: "DOA_NEEDS_OWNER", kind: "policy", outcome: "NEEDS_OWNER", owner: "WS1", source: "design §4 DoA", summary: "Total is above the manager limit; the owner must approve." },
  // Gift cards and other cash-like items: always the owner, whatever the amount
  { code: "CASH_LIKE_NEEDS_OWNER", kind: "policy", outcome: "NEEDS_OWNER", owner: "WS1", source: "Chris, 28 Dec 2026 (next round, item 5)", summary: "The purchase holds a gift card or another item that works like cash; the owner must approve it, whatever the amount." },
  // Three quotes above $2,500
  { code: "QUOTES_THREE_REQUIRED", kind: "policy", outcome: null, owner: "WS1", source: "design §4 three quotes", summary: "Total is above $2,500, so three compliant quotes are required before award." },
  { code: "QUOTES_INSUFFICIENT", kind: "policy", outcome: "BLOCK", owner: "WS1", source: "design §4 three quotes", summary: "Fewer than three compliant quotes were received for a purchase that needs three." },
  // Verified vendor, OFAC
  { code: "VENDOR_VERIFIED", kind: "vendor", outcome: null, owner: "WS1", source: "design §4 verified vendors", summary: "Supplier is on the verified-vendor list and its AgentFacts signature checks." },
  { code: "VENDOR_UNVERIFIED", kind: "vendor", outcome: "BLOCK", owner: "WS1", source: "design §4 verified vendors; §2.4 unverified vendor", summary: "Supplier is not a verified vendor." },
  { code: "VENDOR_AGENTFACTS_INVALID", kind: "vendor", outcome: "BLOCK", owner: "WS6", source: "design §2.3 step 4; §2.4 unverified vendor", summary: "Supplier AgentFacts signature did not verify; its quote is rejected." },
  { code: "PAYOUT_DETAILS_UNVERIFIED", kind: "vendor", outcome: null, owner: "WS4", source: "design §4 payee or bank-detail change", summary: "Supplier's signed payout details could not be read or verified, so nothing is bought from it." },
  { code: "OFAC_CLEAR", kind: "vendor", outcome: null, owner: "WS1", source: "design §2.3 step 4", summary: "Deterministic OFAC snapshot matcher found no match." },
  { code: "OFAC_MATCH", kind: "vendor", outcome: "BLOCK", owner: "WS1", source: "design §2.3 step 4; §2.4 unverified vendor", summary: "Supplier or payee matched the OFAC snapshot; quote rejected." },
  { code: "OFAC_GREY_BAND", kind: "vendor", outcome: "ESCALATE_REVIEW", owner: "WS1", source: "design §2.3 step 4", summary: "Fuzzy OFAC score in the grey band; a human reviews (J4 may assist)." },
  { code: "OFAC_LIST_UNAVAILABLE", kind: "vendor", outcome: "ESCALATE_REVIEW", owner: "WS1", source: "Chris 28 Dec 2026 (sanctions check)", summary: "No OFAC list, or none read in the last two days, so no name can be cleared; a human reviews." },
  // Split purchases
  { code: "SPLIT_AGGREGATED", kind: "policy", outcome: "BLOCK", owner: "WS1", source: "design §4 split rule; §2.4 split purchase", summary: "Aggregated spend per organisation, payee and category over 14 days crosses a limit the single request would not." },
  { code: "SPLIT_DISGUISED_J2", kind: "jev", outcome: "NEEDS_OWNER", owner: "WS9", source: "design §2.4 disguised split (Jev J2)", summary: "Jev J2 links this request to others with different suppliers or wording; escalated to the owner with the linked requests." },
  // Segregation of duties
  { code: "SOD_SELF_APPROVAL", kind: "policy", outcome: "BLOCK", owner: "WS1", source: "design §4 requester ≠ approver ≠ receiver; §2.4 self-approval", summary: "The approver is the requester." },
  { code: "SOD_RECEIVER_CONFLICT", kind: "policy", outcome: "BLOCK", owner: "WS1", source: "design §4 requester ≠ approver ≠ receiver", summary: "The receiver is the requester or the approver." },
  // Budget and step-up
  { code: "BUDGET_WITHIN", kind: "policy", outcome: null, owner: "WS1", source: "design §4 budget", summary: "Remaining budget covers the total." },
  { code: "BUDGET_EXCEEDED", kind: "policy", outcome: "BLOCK", owner: "WS1", source: "design §4 budget", summary: "Total exceeds the remaining budget for the period." },
  { code: "BUDGET_STEP_UP", kind: "policy", outcome: "NEEDS_OWNER", owner: "WS1", source: "design §4 budget-relative step-up", summary: "Total is a large share of remaining budget; owner approval with passkey step-up." },
  { code: "STEP_UP_PASSKEY_REQUIRED", kind: "approval", outcome: "NEEDS_OWNER", owner: "WS4", source: "design §2.3 step 6; §4", summary: "Owner tier, payee change or solo mode: approval needs a passkey assertion in the inbox." },
  // Price reasonableness and re-confirmation
  { code: "PRICE_REASONABLE", kind: "policy", outcome: null, owner: "WS1", source: "design §4 price reasonableness", summary: "Unit price is within the reference band." },
  { code: "PRICE_UNREASONABLE", kind: "policy", outcome: "ESCALATE_REVIEW", owner: "WS1", source: "design §4 price reasonableness", summary: "Unit price is outside the reference band for the category." },
  { code: "PRICE_RISE_RECONFIRM", kind: "policy", outcome: "NEEDS_MANAGER", owner: "WS1", source: "design §4 re-confirm if the price rises after approval", summary: "The price rose after approval; the approver must confirm again." },
  // Payee change
  { code: "PAYEE_CHANGE_HOLD", kind: "policy", outcome: "ESCALATE_REVIEW", owner: "WS1", source: "design §4 payee or bank-detail change; §2.4", summary: "Supplier changed payout details; hold until confirmed out of band." },
  // Solo mode and open mandates
  { code: "SOLO_COOLING_OFF", kind: "policy", outcome: "NEEDS_OWNER", owner: "WS4", source: "design §2.4 solo mode", summary: "Solo mode: cooling-off delay and second-device passkey before the owner's own approval counts; bookkeeper notified." },
  { code: "OPEN_MANDATE_WITHIN_ENVELOPE", kind: "policy", outcome: "APPROVE_WITHIN_LIMIT", owner: "WS1", source: "design §2.4 autonomous weekly flour reorder", summary: "Autonomous purchase fits the owner-signed open mandate (verified vendor, within per-order and weekly caps)." },
  { code: "OPEN_MANDATE_OUTSIDE_ENVELOPE", kind: "policy", outcome: "NEEDS_OWNER", owner: "WS1", source: "design §2.4 autonomous weekly flour reorder", summary: "Autonomous purchase falls outside the open mandate; the owner must approve." },
  // Jev decisions
  { code: "J1_CATEGORY_ASSIGNED", kind: "jev", outcome: null, owner: "WS9", source: "design §2.3 step 2 (J1)", summary: "J1 assigned the spend category and QuickBooks account." },
  { code: "J2_NO_SPLIT_INTENT", kind: "jev", outcome: null, owner: "WS9", source: "design §2.3 step 2 (J2)", summary: "J2 found no split intent across sessions and agents." },
  { code: "J3_MATCH", kind: "jev", outcome: null, owner: "WS9", source: "design §2.3 step 4 (J3)", summary: "J3: the quoted item matches the requisition." },
  { code: "J3_SUBSTITUTE", kind: "jev", outcome: "BLOCK", owner: "WS9", source: "design §2.4 substitute quote (J3)", summary: "J3: the quote offers a substitute (e.g. non-ergonomic chair); the quote is excluded and explained." },
  { code: "J3_MISMATCH", kind: "jev", outcome: "BLOCK", owner: "WS9", source: "design §2.4 wrong item (J3)", summary: "J3: the quoted item does not match the requisition; the quote is excluded." },
  { code: "J4_OFAC_GREY_BAND_REVIEW", kind: "jev", outcome: "ESCALATE_REVIEW", owner: "WS9", source: "design §2.3 step 4 (J4, Should)", summary: "J4 reviewed an OFAC grey-band hit and could not clear it." },
  { code: "J5_CLEAN", kind: "jev", outcome: null, owner: "WS9", source: "design §2.3 step 4 (J5)", summary: "J5 found no instruction-like content in supplier free text." },
  { code: "J5_INJECTION_QUARANTINED", kind: "jev", outcome: null, owner: "WS9", source: "design §2.4 prompt injection (back-end text)", summary: "J5 flagged supplier free text as suspicious; it is quarantined and never shown as instructions. Schema-only fields decide." },
  { code: "J6_TIER_RAISED", kind: "jev", outcome: "NEEDS_OWNER", owner: "WS9", source: "design §2.3 step 2 (J6, Should)", summary: "J6 raised the approval tier." },
  { code: "JEV_LOW_CONFIDENCE", kind: "jev", outcome: "ESCALATE_REVIEW", owner: "WS9", source: "design §4 decision lattice", summary: "Jev confidence below θ on a safety decision." },
  { code: "JEV_UNAVAILABLE", kind: "jev", outcome: "NEEDS_MANAGER", owner: "WS9", source: "design §2.4 Jev unavailable; §4", summary: "Jev did not answer; anything rules would auto-approve needs a manager." },
  { code: "JEV_UNAVAILABLE_STRICT_OWNER", kind: "jev", outcome: "BLOCK", owner: "WS9", source: "design §2.4 Jev unavailable (strict-owner setting)", summary: "Jev did not answer and the strict-owner setting is on: deny." },
  // Kill switch
  { code: "KILL_SWITCH_ACTIVE", kind: "system", outcome: "BLOCK", owner: "WS5", source: "design §2.4 kill switch; §4 money controls", summary: "The kill switch is on: open cards frozen, mandates revoked, new purchases blocked." },
  // Quotes and award
  { code: "QUOTE_REQUEST_DENIED", kind: "quote", outcome: null, owner: "WS6", source: "design §2.3 step 4 (RFC 9421 admission)", summary: "Supplier admission step denied the RFC 9421 signed quote request." },
  { code: "QUOTE_SIGNATURE_INVALID", kind: "quote", outcome: null, owner: "WS4", source: "design §2.3 step 4", summary: "Quote JWS did not verify against the supplier JWKS; quote rejected." },
  { code: "QUOTE_EXPIRED", kind: "quote", outcome: null, owner: "WS4", source: "design §2.3 step 5", summary: "Quote validity ended before award." },
  { code: "NEGOTIATION_COUNTER_APPLIED", kind: "award", outcome: null, owner: "WS4", source: "design §2.3 step 5", summary: "One deterministic counter-offer round applied a published volume rule." },
  { code: "AWARD_BEST_COMPLIANT", kind: "award", outcome: null, owner: "WS4", source: "design §2.3 step 5", summary: "Deterministic award: lowest total among compliant quotes." },
  // Approvals
  { code: "APPROVAL_GRANTED", kind: "approval", outcome: null, owner: "WS4", source: "design §2.3 step 6", summary: "An eligible approver approved the card." },
  { code: "APPROVAL_DENIED", kind: "approval", outcome: "BLOCK", owner: "WS4", source: "design §2.3 step 6", summary: "The approver denied the card." },
  { code: "APPROVAL_EXPIRED", kind: "approval", outcome: "BLOCK", owner: "WS4", source: "design §2.3 step 6", summary: "No decision before the approval card expired." },
  // Mandate verification failures (F2 must-reject file; design §4 Mandates)
  { code: "MANDATE_REQUIRED", kind: "mandate", outcome: null, owner: "WS2", source: "UCP AP2 extension", summary: "Complete request lacks ap2.checkout_mandate.", ucp_error_code: "mandate_required" },
  { code: "MANDATE_FLOAT_AMOUNT", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2", summary: "An amount is not an integer in minor units.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_MERCHANT_ID_EMPTY", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2", summary: "Merchant ID is empty.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_MERCHANT_MISMATCH", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2 look-alike merchant", summary: "Merchant ID differs from the signed checkout's merchant (look-alike, confusable or extra character).", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_CHECKOUT_UNBOUND", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2 unbound checkout", summary: "checkout_hash does not equal the hash of the signed checkout; the mandate is bound to a different checkout.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_CALLER_SUPPLIED_TOTALS", kind: "mandate", outcome: null, owner: "WS2", source: "design §2.1 Mandates never accept caller-supplied totals; F2", summary: "The caller supplied totals; only the supplier-signed checkout's totals count.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_NONCE_REPLAYED", kind: "mandate", outcome: null, owner: "WS2", source: "design §2.4 mandate replay; F2", summary: "Nonce already consumed; replay rejected." },
  { code: "MANDATE_AMOUNT_EXPONENT_ERROR", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2 JPY ×100", summary: "Amount scaled by the wrong currency exponent (e.g. JPY treated as having 2 decimals, ×100).", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_AMOUNT_MISMATCH", kind: "mandate", outcome: null, owner: "WS2", source: "design §2.3 step 8", summary: "Mandate amount differs from the signed checkout total.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_EXPIRED", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates (expiry ≤ 30 min); F2", summary: "Mandate exp has passed.", ucp_error_code: "mandate_expired" },
  { code: "MANDATE_LIFETIME_TOO_LONG", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates (expiry ≤ 30 min); F2", summary: "Closed mandate lifetime (exp − iat) exceeds 30 minutes.", ucp_error_code: "mandate_expired" },
  { code: "MANDATE_CURRENCY_MISMATCH", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2", summary: "Mandate currency differs from the signed checkout currency.", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_LINE_ITEMS_MISMATCH", kind: "mandate", outcome: null, owner: "WS2", source: "design §2.3 step 8; F2", summary: "Line items differ from the signed checkout (SKU, quantity or unit amount).", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_KEY_BINDING_MISSING", kind: "mandate", outcome: null, owner: "WS2", source: "design §0 (SD-JWT with key binding); F2", summary: "No cnf key or no KB-JWT; the holder cannot be proven.", ucp_error_code: "agent_missing_key" },
  { code: "MANDATE_SIGNATURE_INVALID", kind: "mandate", outcome: null, owner: "WS2", source: "UCP AP2 extension", summary: "Mandate signature or KB-JWT signature did not verify.", ucp_error_code: "mandate_invalid_signature" },
  { code: "MANDATE_ALG_NOT_ALLOWED", kind: "mandate", outcome: null, owner: "WS2", source: "design §0 (ES256 SD-JWT); F2 alg confusion", summary: "A mandate or KB-JWT header names an algorithm other than the pinned ES256 (alg none, HS256 with the public key as secret, ...), or carries jku, jwk, x5u, x5c or crit.", ucp_error_code: "mandate_invalid_signature" },
  { code: "MANDATE_KB_NONCE_MISMATCH", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 Mandates; F2 key binding", summary: "The KB-JWT nonce differs from the issuer-signed spendwrit.nonce (one nonce per mandate).", ucp_error_code: "mandate_invalid_signature" },
  { code: "MERCHANT_AUTHORIZATION_INVALID", kind: "mandate", outcome: null, owner: "WS6", source: "UCP AP2 extension", summary: "Supplier's detached JWS over the checkout did not verify.", ucp_error_code: "merchant_authorization_invalid" },
  { code: "MERCHANT_AUTHORIZATION_MISSING", kind: "mandate", outcome: null, owner: "WS6", source: "UCP AP2 extension", summary: "Checkout response lacks ap2.merchant_authorization.", ucp_error_code: "merchant_authorization_missing" },
  { code: "MANDATE_APPROVER_REQUIRED", kind: "mandate", outcome: null, owner: "WS2", source: "Chris, 27 Dec: small purchases", summary: "The mandate names no approver and is for more than the requester's limit ($500).", ucp_error_code: "mandate_scope_mismatch" },
  { code: "MANDATE_REVOKED", kind: "mandate", outcome: null, owner: "WS2", source: "design §4 kill switch revokes mandates", summary: "Mandate was revoked (kill switch or owner)." },
  // Authorization webhook (decline by default)
  { code: "WEBHOOK_APPROVED", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.3 step 8", summary: "Amount, merchant, mandate and nonce all checked; authorization approved." },
  { code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.4 over-mandate charge", summary: "Authorization amount differs from the mandate amount (e.g. $1 more)." },
  { code: "WEBHOOK_DECLINE_MERCHANT_MISMATCH", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.3 step 8", summary: "Merchant data on the authorization does not match the mandate's merchant." },
  { code: "WEBHOOK_DECLINE_MANDATE_INVALID", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.3 step 8", summary: "No valid, unrevoked mandate for this card." },
  { code: "WEBHOOK_DECLINE_NONCE_REPLAYED", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.3 step 8; §2.4 mandate replay", summary: "Nonce already consumed (atomic check failed)." },
  { code: "WEBHOOK_DECLINE_UNKNOWN_CARD", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.3 step 8", summary: "Card reference not issued by SpendWrit or already used." },
  { code: "WEBHOOK_DECLINE_KILL_SWITCH", kind: "webhook", outcome: null, owner: "WS5", source: "design §2.4 kill switch", summary: "Kill switch is on." },
  { code: "WEBHOOK_DECLINE_TIMEOUT", kind: "webhook", outcome: null, owner: "WS5", source: "design §4 money controls (decline by default)", summary: "Checks did not finish inside the 2-second window; declined by default." },
  { code: "WEBHOOK_DECLINE_ERROR", kind: "webhook", outcome: null, owner: "WS5", source: "design §4 money controls (decline by default)", summary: "Any error while checking; declined by default." },
  // System / transport
  { code: "IDEMPOTENCY_KEY_REUSED", kind: "system", outcome: null, owner: "WS4", source: "design §2.3 step 1", summary: "Idempotency-Key was reused with a different body; nothing ran." },
  { code: "RECEIPT_REQUEST_MISMATCH", kind: "system", outcome: null, owner: "WS4", source: "design §2.3 step 1; §3 user-owned writes", summary: "The returned receipt is bound to a different request ID; the client treats it as an error." },
  { code: "OUTCOME_UNKNOWN", kind: "system", outcome: null, owner: "WS4", source: "design §2.3 step 9", summary: "A write timed out after it started; check status, never resend." },
  { code: "RECEIPT_CHAIN_BROKEN", kind: "system", outcome: null, owner: "WS3", source: "design §2.4 tampered receipt; Verifier", summary: "The Verifier found a receipt whose hash, prev_hash link or signature does not check; the chain is broken at that receipt." },
  { code: "DEFAULT_MODEL_BUDGET_SPENT", kind: "system", outcome: null, owner: "WS7", source: "design §2.4 default budget spent; §4 LLM spend", summary: "Informational: the site's default model budget is spent; /llm/default answered with the scripted add-your-key reply (HTTP 200, no error object)." }
] as const satisfies readonly ReasonCodeEntry[];

export type ReasonCode = (typeof REASON_CODE_CATALOGUE)[number]["code"];
export const REASON_CODES: readonly ReasonCode[] = REASON_CODE_CATALOGUE.map((entry) => entry.code);
