/**
 * The three read-only MCP tools (contracts mcp/tools.json, MCP 2026-07-28): their definitions as
 * `tools/list` serves them, and strict validators for their arguments.
 *
 * tools.json $refs contract definitions by $id; clients never fetch a $id, so the server inlines
 * them here (the contract's own instruction). One change on the way out, the same for every tool:
 * a `oneOf` at the root of an inputSchema is not sent, because several model providers refuse a
 * tool whose parameters have a composition keyword at the root (and the buyer runtime passes
 * inputSchema to the model unchanged). The rule is kept word for word in the description and
 * enforced here, so nothing it allowed or refused changes (proposal P-WS8-1 asks to move it in the
 * contract too).
 *
 * Validators are hand-written (Workers forbid `new Function`, so no ajv at runtime); a unit test
 * checks them against ajv and the contract schemas so they cannot drift.
 */
import { CURRENCY_EXPONENTS, type Category, type CurrencyCode, type Money } from "@spendwrit/contracts";
import toolsFile from "@spendwrit/contracts/mcp/tools.json" with { type: "json" };
import common from "@spendwrit/contracts/schemas/common.json" with { type: "json" };
import money from "@spendwrit/contracts/schemas/money.json" with { type: "json" };
import policyOutcome from "@spendwrit/contracts/schemas/policy-outcome.json" with { type: "json" };
import reasonCodes from "@spendwrit/contracts/schemas/reason-codes.json" with { type: "json" };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const BASE = "https://spendwrit.dev/contracts/v1/";
const DOCS: Record<string, JsonObject> = {
  "common.json": common as unknown as JsonObject,
  "money.json": money as unknown as JsonObject,
  "policy-outcome.json": policyOutcome as unknown as JsonObject,
  "reason-codes.json": reasonCodes as unknown as JsonObject
};
/** Members dropped from inlined pieces: identifiers and notes, not constraints. */
const DROPPED = new Set(["$schema", "$id", "$comment", "title"]);

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pointer(doc: JsonObject, fragment: string): JsonObject {
  let node: Json = doc;
  for (const part of fragment.replace(/^\//, "").split("/").filter(Boolean)) {
    node = isObject(node) ? (node[part.replace(/~1/g, "/").replace(/~0/g, "~")] as Json) : null;
  }
  if (!isObject(node)) throw new Error(`mcp: unresolved $ref fragment ${fragment}`);
  return node;
}

/** Resolve every $ref against the contract documents; `doc` is the document relative refs mean. */
export function inline(node: Json, doc: string | null = null, depth = 0): Json {
  if (depth > 32) throw new Error("mcp: $ref nesting too deep");
  if (Array.isArray(node)) return node.map((item) => inline(item, doc, depth + 1));
  if (!isObject(node)) return node;
  const out: JsonObject = {};
  if (node.properties !== undefined && isObject(node.properties)) {
    // Property names are data, not keywords: keep every one.
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([name, schema]) => [name, inline(schema, doc, depth + 1)]));
  }
  let resolved: JsonObject | null = null;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") {
      const [file, fragment = ""] = value.startsWith(BASE) ? value.slice(BASE.length).split("#") : value.startsWith("#") ? [doc ?? "", value.slice(1)] : value.split("#");
      const target = DOCS[file ?? ""];
      if (!target) throw new Error(`mcp: $ref outside the contract documents: ${value}`);
      resolved = inline(fragment ? pointer(target, fragment) : target, file ?? null, depth + 1) as JsonObject;
    } else if (key !== "$defs" && key !== "properties" && !DROPPED.has(key)) {
      out[key] = inline(value, doc, depth + 1);
    }
  }
  // A local description next to a $ref wins over the referenced one's.
  return resolved ? { ...resolved, ...out } : out;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
  annotations: JsonObject;
}

interface ContractTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
  annotations: JsonObject;
}

const ROOT_RULE: Record<string, string> = {
  check_purchase_authority: "Give either requisition_id alone, or amount and category (merchant_id and requester_role optional).",
  verify_receipt: "Give exactly one of receipt_id or request_id."
};

function definition(tool: ContractTool): ToolDefinition {
  const input = inline(tool.inputSchema as Json) as JsonObject;
  delete input.oneOf;
  const rule = ROOT_RULE[tool.name];
  return {
    name: tool.name,
    title: tool.title,
    description: rule ? `${tool.description} ${rule}` : tool.description,
    inputSchema: input,
    outputSchema: inline(tool.outputSchema as Json) as JsonObject,
    annotations: { ...tool.annotations }
  };
}

export const CONTRACT = toolsFile as unknown as { protocolVersion: string; server: { name: string; title: string; version: string }; tools: ContractTool[] };

/** tools/list, in the contract's (deterministic) order. */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = CONTRACT.tools.map(definition);
export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);

// ---------------------------------------------------------------- argument validators

export type Validation<T> = { ok: true; value: T } | { ok: false; detail: string };

const ID = /^[a-z]{2,8}_[A-Za-z0-9_-]{4,64}$/;
const MERCHANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MANDATE_ID = /^md[co]_[A-Za-z0-9_-]{4,64}$/;
const RECEIPT_ID = /^rcpt_[A-Za-z0-9_-]{8,64}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CATEGORIES: readonly Category[] = ["office_furniture", "it_equipment", "general_supplies", "baking_ingredients", "packaging", "services", "other"];
const REQUESTER_ROLES = ["requester", "manager", "owner", "solo_owner"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unexpected(value: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  return extra === undefined ? null : `${where}: unexpected member ${JSON.stringify(extra).slice(0, 40)}`;
}

function present(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key);
}

export type CheckArgs = { requisition_id: string } | { amount: Money; category: Category; merchant_id?: string; requester_role?: (typeof REQUESTER_ROLES)[number] };

export function validateCheckArgs(value: unknown): Validation<CheckArgs> {
  if (!isRecord(value)) return { ok: false, detail: "arguments: must be an object" };
  const extra = unexpected(value, ["requisition_id", "amount", "category", "merchant_id", "requester_role"], "arguments");
  if (extra) return { ok: false, detail: extra };
  if (present(value, "requisition_id") && typeof value.requisition_id !== "string") return { ok: false, detail: "requisition_id: must be a string" };
  if (typeof value.requisition_id === "string" && !ID.test(value.requisition_id)) return { ok: false, detail: "requisition_id: not a requisition ID (e.g. req_...)" };
  if (present(value, "merchant_id") && (typeof value.merchant_id !== "string" || !MERCHANT_ID.test(value.merchant_id))) return { ok: false, detail: "merchant_id: lower-case ASCII letters, digits and hyphens only" };
  if (present(value, "requester_role") && !(REQUESTER_ROLES as readonly unknown[]).includes(value.requester_role)) return { ok: false, detail: `requester_role: one of ${REQUESTER_ROLES.join(", ")}` };
  if (present(value, "category") && !(CATEGORIES as readonly unknown[]).includes(value.category)) return { ok: false, detail: `category: one of ${CATEGORIES.join(", ")}` };
  let amount: Money | undefined;
  if (present(value, "amount")) {
    const raw = value.amount;
    if (!isRecord(raw)) return { ok: false, detail: "amount: must be an object {amount_minor, currency}" };
    const amountExtra = unexpected(raw, ["amount_minor", "currency"], "amount");
    if (amountExtra) return { ok: false, detail: amountExtra };
    if (typeof raw.amount_minor !== "number" || !Number.isSafeInteger(raw.amount_minor) || raw.amount_minor < 0) return { ok: false, detail: "amount.amount_minor: a non-negative integer in minor units ($4,780.80 = 478080), never a decimal" };
    if (typeof raw.currency !== "string" || !Object.hasOwn(CURRENCY_EXPONENTS, raw.currency)) return { ok: false, detail: "amount.currency: an upper-case ISO 4217 code such as USD" };
    amount = { amount_minor: raw.amount_minor, currency: raw.currency as CurrencyCode };
  }
  // The contract's root oneOf: exactly one of the two branches matches.
  const byId = typeof value.requisition_id === "string";
  const byProposal = amount !== undefined && present(value, "category");
  if (byId === byProposal) return { ok: false, detail: ROOT_RULE.check_purchase_authority! };
  if (byId) return { ok: true, value: { requisition_id: value.requisition_id as string } };
  const out: CheckArgs = { amount: amount!, category: value.category as Category };
  if (typeof value.merchant_id === "string") out.merchant_id = value.merchant_id;
  if (present(value, "requester_role")) out.requester_role = value.requester_role as (typeof REQUESTER_ROLES)[number];
  return { ok: true, value: out };
}

export function validateMandateArgs(value: unknown): Validation<{ mandate_id: string }> {
  if (!isRecord(value)) return { ok: false, detail: "arguments: must be an object" };
  const extra = unexpected(value, ["mandate_id"], "arguments");
  if (extra) return { ok: false, detail: extra };
  if (typeof value.mandate_id !== "string" || !MANDATE_ID.test(value.mandate_id)) return { ok: false, detail: "mandate_id: mdc_... (closed) or mdo_... (open)" };
  return { ok: true, value: { mandate_id: value.mandate_id } };
}

export type ReceiptQuery = { receipt_id: string } | { request_id: string };

export function validateReceiptArgs(value: unknown): Validation<ReceiptQuery> {
  if (!isRecord(value)) return { ok: false, detail: "arguments: must be an object" };
  const extra = unexpected(value, ["receipt_id", "request_id"], "arguments");
  if (extra) return { ok: false, detail: extra };
  if (present(value, "receipt_id") && (typeof value.receipt_id !== "string" || !RECEIPT_ID.test(value.receipt_id))) return { ok: false, detail: "receipt_id: rcpt_..." };
  if (present(value, "request_id") && (typeof value.request_id !== "string" || !REQUEST_ID.test(value.request_id))) return { ok: false, detail: "request_id: a UUID v4" };
  if (present(value, "receipt_id") === present(value, "request_id")) return { ok: false, detail: ROOT_RULE.verify_receipt! };
  return { ok: true, value: present(value, "receipt_id") ? { receipt_id: value.receipt_id as string } : { request_id: value.request_id as string } };
}
