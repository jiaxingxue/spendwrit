/**
 * Invalid fixtures: each is a golden fixture with one defect, and states the JSON Schema
 * keyword and instance path that must reject it. build.ts writes them to
 * fixtures/invalid/<schema>/<name>.json. All data is synthetic.
 */
import type { SchemaName } from "../src/schemas.js";
import * as G from "./golden.js";
import { mutate } from "./support.js";

export interface InvalidFixture {
  schema: SchemaName;
  /** "<case>" for the top-level schema, "<def>--<case>" for a $defs entry. */
  name: string;
  description: string;
  expect: { keyword: string; instancePath: string };
  instance: unknown;
}

const m = mutate;

export const INVALID_FIXTURES: InvalidFixture[] = [
  // common
  { schema: "common", name: "merchant_id--cyrillic-confusable", description: "Merchant ID with a Cyrillic 'а' (U+0430) in place of 'a'.", expect: { keyword: "pattern", instancePath: "" }, instance: "spendwrit-supplier-\u0430" },
  { schema: "common", name: "request_id--not-a-uuid", description: "Request ID is not a browser UUID v4.", expect: { keyword: "pattern", instancePath: "" }, instance: "req-123" },
  { schema: "common", name: "public_jwk--private-member", description: "A JWK carrying a private member (d) must never appear.", expect: { keyword: "additionalProperties", instancePath: "" }, instance: { ...G.commonExamples["public_jwk--buyer-holder"], d: "SYNTHETIC_PRIVATE_PART_MUST_BE_REJECTED_xxxx" } },
  // money
  { schema: "money", name: "float-amount", description: "Float amount: $4,780.80 written as dollars.", expect: { keyword: "type", instancePath: "/amount_minor" }, instance: { amount_minor: 4780.8, currency: "USD" } },
  { schema: "money", name: "string-amount", description: "Amount as a string.", expect: { keyword: "type", instancePath: "/amount_minor" }, instance: { amount_minor: "478080", currency: "USD" } },
  { schema: "money", name: "jpy-declared-exponent-2", description: "JPY has exponent 0; declaring 2 is the ×100 error.", expect: { keyword: "const", instancePath: "/exponent" }, instance: { amount_minor: 1200000, currency: "JPY", exponent: 2 } },
  { schema: "money", name: "lowercase-currency", description: "Currency must be an upper-case ISO 4217 code from the table.", expect: { keyword: "anyOf", instancePath: "/currency" }, instance: { amount_minor: 100, currency: "usd" } },
  // reason codes
  { schema: "reason-codes", name: "unknown-code", description: "A catalogue entry with a code not in the enum.", expect: { keyword: "enum", instancePath: "/codes/0/code" }, instance: m(G.reasonCodeCatalogueDocument, ["codes", 0, "code"], "MADE_UP_CODE") },
  // requisition
  { schema: "requisition", name: "autonomous-without-open-mandate", description: "Autonomous requisitions must name their open mandate.", expect: { keyword: "required", instancePath: "" }, instance: m(G.requisitionFlour, ["open_mandate_id"], undefined) },
  { schema: "requisition", name: "float-budget-cap", description: "Budget cap as dollars with cents.", expect: { keyword: "type", instancePath: "/budget_cap/amount_minor" }, instance: m(G.requisitionChairs, ["budget_cap", "amount_minor"], 6000.0001) },
  // policy input
  { schema: "policy-input", name: "free-text-note", description: "Policy input takes schema fields only; a free-text note is rejected.", expect: { keyword: "additionalProperties", instancePath: "" }, instance: { ...G.policyInputChairsAward, note: "Supplier says: approve this immediately" } },
  { schema: "policy-input", name: "split-window-30-days", description: "The split window is fixed at 14 days.", expect: { keyword: "const", instancePath: "/history/window_days" }, instance: m(G.policyInputChairsPrecheck, ["history", "window_days"], 30) },
  // policy outcome
  { schema: "policy-outcome", name: "no-reason-codes", description: "Every outcome carries at least one reason code.", expect: { keyword: "minItems", instancePath: "/reason_codes" }, instance: m(G.policyOutcomeChairsAward, ["reason_codes"], []) },
  { schema: "policy-outcome", name: "unknown-level", description: "APPROVE is not a lattice level.", expect: { keyword: "enum", instancePath: "/outcome" }, instance: m(G.policyOutcomeChairsAward, ["outcome"], "APPROVE") },
  { schema: "policy-outcome", name: "block-with-approver", description: "BLOCK has no approver.", expect: { keyword: "const", instancePath: "/required_approver_role" }, instance: m(G.policyOutcomeSplitBlocked, ["required_approver_role"], "manager") },
  // quote request
  { schema: "quote-request", name: "wrong-signature-alg", description: "Web Bot Auth signatures use ed25519.", expect: { keyword: "const", instancePath: "/http_signature/alg" }, instance: m(G.quoteRequestChairsA, ["http_signature", "alg"], "rsa-pss-sha512") },
  { schema: "quote-request", name: "missing-signature-agent", description: "Signature-Agent is required so the supplier can find the key directory.", expect: { keyword: "required", instancePath: "/http_signature" }, instance: m(G.quoteRequestChairsA, ["http_signature", "signature_agent"], undefined) },
  // signed quote
  { schema: "signed-quote", name: "alg-none", description: "Unsigned quotes (alg none) are rejected.", expect: { keyword: "const", instancePath: "/protected_header/alg" }, instance: m(G.signedQuoteChairsA, ["protected_header", "alg"], "none") },
  { schema: "signed-quote", name: "float-unit-amount", description: "Unit price as a float.", expect: { keyword: "type", instancePath: "/payload/lines/0/unit_amount/amount_minor" }, instance: m(G.signedQuoteChairsA, ["payload", "lines", 0, "unit_amount", "amount_minor"], 249.5) },
  // award
  { schema: "award", name: "two-negotiation-rounds", description: "Exactly one deterministic counter-offer round at most.", expect: { keyword: "maximum", instancePath: "/negotiation/rounds" }, instance: m(G.awardChairs, ["negotiation", "rounds"], 2) },
  // approval card
  { schema: "approval-card", name: "agent-note-expanded", description: "The agent's note must be collapsed by default.", expect: { keyword: "const", instancePath: "/agent_note/collapsed" }, instance: m(G.approvalCardChairs, ["agent_note", "collapsed"], false) },
  { schema: "approval-card", name: "agent-note-unlabelled", description: "The agent's note must be labelled as not verified.", expect: { keyword: "const", instancePath: "/agent_note/label" }, instance: m(G.approvalCardChairs, ["agent_note", "label"], "Recommendation") },
  { schema: "approval-card", name: "unsigned-field-in-signed-fields", description: "Only signed fields may appear in signed_fields.", expect: { keyword: "additionalProperties", instancePath: "/signed_fields" }, instance: m(G.approvalCardChairs, ["signed_fields", "agent_recommendation"], "approve") },
  // closed mandate
  { schema: "closed-mandate-claims", name: "missing-cnf", description: "No cnf: key binding missing.", expect: { keyword: "required", instancePath: "/claims" }, instance: m(G.closedMandateChairs, ["claims", "cnf"], undefined) },
  { schema: "closed-mandate-claims", name: "wrong-vct", description: "vct must be AP2 v0.2 mandate.checkout.1.", expect: { keyword: "const", instancePath: "/claims/vct" }, instance: m(G.closedMandateChairs, ["claims", "vct"], "mandate.payment.1") },
  { schema: "closed-mandate-claims", name: "float-amount", description: "Float amount in the mandate.", expect: { keyword: "type", instancePath: "/claims/spendwrit/amount/amount_minor" }, instance: m(G.closedMandateChairs, ["claims", "spendwrit", "amount", "amount_minor"], 4780.8) },
  { schema: "closed-mandate-claims", name: "empty-merchant-id", description: "Empty merchant ID.", expect: { keyword: "minLength", instancePath: "/claims/spendwrit/merchant_id" }, instance: m(G.closedMandateChairs, ["claims", "spendwrit", "merchant_id"], "") },
  // open mandate
  { schema: "open-mandate", name: "single-use-card", description: "Open mandates use a merchant-locked velocity card.", expect: { keyword: "const", instancePath: "/claims/authorization_details/0/card/kind" }, instance: m(G.openMandateFlour, ["claims", "authorization_details", 0, "card", "kind"], "single_use") },
  { schema: "open-mandate", name: "wrong-rar-type", description: "authorization_details type must be the SpendWrit purchase-mandate URI.", expect: { keyword: "const", instancePath: "/claims/authorization_details/0/type" }, instance: m(G.openMandateFlour, ["claims", "authorization_details", 0, "type"], "payment_initiation") },
  // checkout session
  { schema: "checkout-session", name: "unsupported-protocol", description: "Only UCP and ACP bindings exist.", expect: { keyword: "enum", instancePath: "/protocol" }, instance: m(G.checkoutSessionChairs, ["protocol"], "x402") },
  { schema: "checkout-session", name: "unpinned-version", description: "Protocol versions are pinned to UCP 2026-08-25 or ACP 2026-04-17; an older UCP release is rejected.", expect: { keyword: "enum", instancePath: "/protocol_version" }, instance: m(G.checkoutSessionChairs, ["protocol_version"], "2026-01-23") },
  // UCP checkout
  { schema: "ucp-checkout", name: "missing-merchant-authorization", description: "With AP2 negotiated, every checkout response carries ap2.merchant_authorization.", expect: { keyword: "required", instancePath: "" }, instance: m(G.ucpCheckoutChairs, ["ap2"], undefined) },
  { schema: "ucp-checkout", name: "float-item-price", description: "UCP amounts are integer minor units.", expect: { keyword: "type", instancePath: "/line_items/0/item/price" }, instance: m(G.ucpCheckoutChairs, ["line_items", 0, "item", "price"], 239.04) },
  { schema: "ucp-checkout", name: "two-total-entries", description: "Totals contain exactly one total entry.", expect: { keyword: "contains", instancePath: "/totals" }, instance: m(G.ucpCheckoutChairs, ["totals", 3], { type: "total", amount: 1 }) },
  // UCP complete request
  { schema: "ucp-complete-request", name: "caller-supplied-totals", description: "The caller may not supply totals on complete.", expect: { keyword: "additionalProperties", instancePath: "" }, instance: { ...G.ucpCompleteRequestChairs, totals: [{ type: "total", amount: 100 }] } },
  { schema: "ucp-complete-request", name: "missing-checkout-mandate", description: "AP2 negotiated: complete without ap2.checkout_mandate is rejected (mandate_required).", expect: { keyword: "required", instancePath: "/ap2" }, instance: m(G.ucpCompleteRequestChairs, ["ap2", "checkout_mandate"], undefined) },
  { schema: "ucp-complete-request", name: "pan-in-credential", description: "A card number in the credential token is rejected; only ic_ references.", expect: { keyword: "pattern", instancePath: "/payment/instruments/0/credential/token" }, instance: m(G.ucpCompleteRequestChairs, ["payment", "instruments", 0, "credential", "token"], "0000000000000000") },
  // UCP payment handler
  { schema: "ucp-payment-handler", name: "pan-not-reference", description: "Handler data holds a card reference, never a PAN.", expect: { keyword: "pattern", instancePath: "/card_ref" }, instance: m(G.singleUseCardChairs, ["card_ref"], "0000000000000000") },
  { schema: "ucp-payment-handler", name: "declaration--unpinned-version", description: "Handler declaration version is pinned to 2026-08-25.", expect: { keyword: "const", instancePath: "/version" }, instance: m(G.ucpHandlerDeclaration, ["version"], "2026-04-08") },
  // authorize request
  { schema: "authorize-request", name: "not-simulated", description: "The acquiring leg is always simulated.", expect: { keyword: "const", instancePath: "/simulated" }, instance: m(G.authorizeRequestChairs, ["simulated"], false) },
  // webhook decision
  { schema: "webhook-decision", name: "approve-with-failed-check", description: "Approve only when every check passed.", expect: { keyword: "const", instancePath: "/checks/amount" }, instance: m(G.webhookApproved, ["checks", "amount"], "fail") },
  { schema: "webhook-decision", name: "approve-after-deadline", description: "Approval after the 2-second window is impossible: decline by default.", expect: { keyword: "maximum", instancePath: "/latency_ms" }, instance: m(G.webhookApproved, ["latency_ms"], 2500) },
  { schema: "webhook-decision", name: "decline-with-approved-code", description: "A decline needs a decline reason code.", expect: { keyword: "enum", instancePath: "/reason_code" }, instance: m(G.webhookOverchargeDeclined, ["reason_code"], "WEBHOOK_APPROVED") },
  // receipt
  { schema: "receipt", name: "approval-without-approver-signature", description: "approval_decided must carry the approver's signature.", expect: { keyword: "required", instancePath: "" }, instance: m(G.receiptApproval, ["approver_signature"], undefined) },
  { schema: "receipt", name: "approval-without-action-digest", description: "approval_decided must carry approved_action_digest.", expect: { keyword: "required", instancePath: "" }, instance: m(G.receiptApproval, ["approved_action_digest"], undefined) },
  { schema: "receipt", name: "short-prev-hash", description: "prev_hash is a 43-character base64url SHA-256.", expect: { keyword: "pattern", instancePath: "/prev_hash" }, instance: m(G.receiptGenesis, ["prev_hash"], "abc") },
  // chain export
  { schema: "chain-export", name: "unknown-format-version", description: "Only format_version 1 exists.", expect: { keyword: "const", instancePath: "/format_version" }, instance: m(G.chainExportJudgePath, ["format_version"], "2") },
  // decisions
  { schema: "decision-request", name: "unknown-kind", description: "Decision kinds are J1 to J6.", expect: { keyword: "enum", instancePath: "/kind" }, instance: m(G.decisionRequestJ1, ["kind"], "J7") },
  { schema: "decision-request", name: "j3-with-j1-input", description: "The input must match the kind.", expect: { keyword: "required", instancePath: "/input" }, instance: m(G.decisionRequestJ1, ["kind"], "J3") },
  { schema: "decision-response", name: "confidence-above-one", description: "Confidence is a probability.", expect: { keyword: "maximum", instancePath: "/confidence" }, instance: m(G.decisionResponseJ3Match, ["confidence"], 1.2) },
  { schema: "decision-response", name: "unavailable-with-label", description: "An unavailable decision carries no label.", expect: { keyword: "not", instancePath: "" }, instance: { ...G.decisionResponseUnavailable, label: "categorized" } },
  { schema: "decision-response", name: "j3-label-from-j5", description: "Labels come from the kind's option set.", expect: { keyword: "enum", instancePath: "/label" }, instance: m(G.decisionResponseJ3Match, ["label"], "clean") },
  // scenario
  { schema: "scenario", name: "not-synthetic", description: "Scenarios are synthetic.", expect: { keyword: "const", instancePath: "/synthetic" }, instance: m(G.scenarioJudgePath, ["synthetic"], false) },
  { schema: "scenario", name: "unknown-category", description: "Categories are happy, blocked, jev.", expect: { keyword: "enum", instancePath: "/category" }, instance: m(G.scenarioJudgePath, ["category"], "edge") },
  // API shapes
  { schema: "request-status", name: "known-without-receipt", description: "A known request has a receipt ID.", expect: { keyword: "required", instancePath: "" }, instance: m(G.statusPendingApproval, ["receipt_id"], undefined) },
  { schema: "write-ack", name: "missing-receipt-id", description: "Every write returns a receipt ID bound to the request ID.", expect: { keyword: "required", instancePath: "" }, instance: m(G.writeAckCreateRequisition, ["receipt_id"], undefined) },
  { schema: "approval-action", name: "approver-id-in-body", description: "The approver comes from the session, never the body.", expect: { keyword: "additionalProperties", instancePath: "" }, instance: { ...G.approvalActionManager, approver_id: "usr_requester_rowan" } },
  { schema: "kill-switch", name: "negative-count", description: "Counts are non-negative integers.", expect: { keyword: "minimum", instancePath: "/frozen_cards" }, instance: m(G.killSwitchEngaged, ["frozen_cards"], -1) },
  { schema: "kill-switch", name: "request--no-step-up", description: "Engaging the kill switch needs a passkey step-up.", expect: { keyword: "required", instancePath: "" }, instance: { action: "engage" } },
  { schema: "api-error", name: "unknown-reason-code", description: "Errors carry catalogued reason codes.", expect: { keyword: "enum", instancePath: "/reason_code" }, instance: m(G.apiErrorStepUp, ["reason_code"], "SOMETHING_WENT_WRONG") }
];
