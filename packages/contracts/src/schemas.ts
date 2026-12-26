/** Registry of the JSON Schemas in packages/contracts/schemas. The $id is an identifier only; it is never fetched. */

export const SCHEMA_BASE_ID = "https://spendwrit.dev/contracts/v1/" as const;

export const SCHEMA_NAMES = [
  "common",
  "money",
  "reason-codes",
  "requisition",
  "policy-input",
  "policy-outcome",
  "quote-request",
  "signed-quote",
  "award",
  "approval-card",
  "closed-mandate-claims",
  "open-mandate",
  "checkout-session",
  "ucp-checkout",
  "ucp-complete-request",
  "ucp-payment-handler",
  "authorize-request",
  "webhook-decision",
  "receipt",
  "chain-export",
  "decision-request",
  "decision-response",
  "scenario",
  "request-status",
  "purchase-summary",
  "write-ack",
  "approval-action",
  "kill-switch",
  "api-error",
  "llm-quota-out-reply"
] as const;

export type SchemaName = (typeof SCHEMA_NAMES)[number];

export function schemaId(name: SchemaName): string {
  return `${SCHEMA_BASE_ID}${name}.json`;
}

/** Producer → consumer for each contract (build plan §2.1). */
export const SCHEMA_OWNERS: Record<SchemaName, { producer: string; consumers: string[] }> = {
  common: { producer: "WS0", consumers: ["all"] },
  money: { producer: "WS0", consumers: ["all"] },
  "reason-codes": { producer: "WS1 (catalogue owned by WS0)", consumers: ["all"] },
  requisition: { producer: "WS4", consumers: ["WS1", "WS7", "WS9"] },
  "policy-input": { producer: "WS4", consumers: ["WS1"] },
  "policy-outcome": { producer: "WS1", consumers: ["WS4", "WS7", "WS8"] },
  "quote-request": { producer: "WS4", consumers: ["WS6"] },
  "signed-quote": { producer: "WS6", consumers: ["WS4"] },
  award: { producer: "WS4", consumers: ["WS2"] },
  "approval-card": { producer: "WS4", consumers: ["WS7 (inbox)", "Slack"] },
  "closed-mandate-claims": { producer: "WS2", consumers: ["WS6", "WS5", "WS3"] },
  "open-mandate": { producer: "WS2", consumers: ["WS4", "WS5", "WS8"] },
  "checkout-session": { producer: "checkout-core (WS4/WS6)", consumers: ["WS2", "WS4"] },
  "ucp-checkout": { producer: "WS6", consumers: ["WS4", "WS2"] },
  "ucp-complete-request": { producer: "WS4", consumers: ["WS6"] },
  "ucp-payment-handler": { producer: "WS5 (card) / WS6 (declaration)", consumers: ["WS6", "WS4"] },
  "authorize-request": { producer: "WS6", consumers: ["WS5 (sim-acquirer)"] },
  "webhook-decision": { producer: "WS5", consumers: ["WS3"] },
  receipt: { producer: "all", consumers: ["WS3"] },
  "chain-export": { producer: "WS3", consumers: ["Verifier", "WS8 (MCP)"] },
  "decision-request": { producer: "WS4", consumers: ["WS9"] },
  "decision-response": { producer: "WS9", consumers: ["WS4"] },
  scenario: { producer: "WS10", consumers: ["CI"] },
  "request-status": { producer: "WS4", consumers: ["WS7"] },
  "purchase-summary": { producer: "WS4", consumers: ["WS7"] },
  "write-ack": { producer: "WS4", consumers: ["WS7"] },
  "approval-action": { producer: "WS7 (inbox)", consumers: ["WS4"] },
  "kill-switch": { producer: "WS5", consumers: ["WS7", "WS4"] },
  "api-error": { producer: "WS4", consumers: ["WS7"] },
  "llm-quota-out-reply": { producer: "WS7 (/llm/default)", consumers: ["buyer runtime", "Stage One checker", "WS10", "WS11"] }
};
