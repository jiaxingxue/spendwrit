/**
 * The SpendWrit MCP server at <buyer>/mcp (design §2 "MCP server"; contracts mcp/tools.json):
 * MCP 2026-07-28 over Streamable HTTP, stateless and read-only. Each JSON-RPC message is one POST
 * answered with one JSON object (no SSE: nothing here streams, and every client must accept JSON).
 *
 * Eras (MCP 2026-07-28 basic/versioning "dual-era server"):
 *   - Modern, 2026-07-28: no handshake; every request carries `_meta` protocol version and client
 *     capabilities, and the MCP-Protocol-Version, Mcp-Method and (tools/call) Mcp-Name headers,
 *     which must match the body (else 400 HeaderMismatch -32020). `server/discover` is served.
 *   - Legacy, 2025-11-25 and 2025-06-18: `initialize` then requests carrying only the
 *     MCP-Protocol-Version header. The buyer's pinned skill runtime (sites/buyer/runtime, its
 *     vendored mcp.js) speaks 2025-06-18, and policy_explainer and receipt_explainer run on it, so
 *     this era stays until that pin moves. No session is ever minted: Mcp-Session-Id is ignored
 *     (sessions are optional in those revisions and removed in 2026-07-28).
 *
 * Every era: Origin validated (403 if present and not the buyer site), POST only (GET and DELETE:
 * 405), JSON bodies of at most 16 KiB, single messages only (no batches), notifications 202.
 * Tools read through the authority service and the read seams; none writes, approves, pays or
 * returns a credential. The persona comes from the signed session cookie (design §4 "Sessions and
 * personas"), never from arguments; without one, tools/call answers a tool error and reads nothing.
 * Discovery and tools/list need no persona (they hold no user data). All data is synthetic.
 */
import { verifyChain, toVerifyReceiptOutput } from "@spendwrit/receipts";
import type { PolicyOutcome, Receipt } from "@spendwrit/contracts";
import { ProblemError, PROBLEMS } from "../../src/http.js";
import { demoRun, type AuthorityService } from "../../src/service.js";
import { addressKey, runKey, withinLimit, type RateLimiter } from "../../src/rate-limit.js";
import type { Persona, PersonaResolver } from "../../src/session.js";
import type { OriginPolicy } from "./origin.js";
import type { MandateRecord, MandateSource, MandateSummary, ReceiptChainSource } from "./sources.js";
import { CONTRACT, TOOL_DEFINITIONS, TOOL_NAMES, validateCheckArgs, validateMandateArgs, validateReceiptArgs, type CheckArgs, type ReceiptQuery } from "./tools.js";

export const MCP_PATH = "/mcp";
export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
export const MAX_BODY_BYTES = 16 * 1024;
const MAX_HEADER_CHARS = 256;
/** tools/list and server/discover change only with a deploy. */
const LIST_TTL_MS = 300_000;
/** Roles that can make a request (the service's REQUESTER_ROLES); others dry-run as "requester". */
const REQUESTER_ROLES: ReadonlySet<string> = new Set(["requester", "manager", "owner", "solo_owner"]);

export const ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_PROTOCOL_VERSION: -32022
} as const;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER = "io.modelcontextprotocol/serverInfo";
const SERVER_INFO = { name: CONTRACT.server.name, title: CONTRACT.server.title, version: CONTRACT.server.version };
const INSTRUCTIONS =
  "Read-only SpendWrit authority on synthetic sandbox data. check_purchase_authority dry-runs the buyer's spending policy (or reads a requisition's recorded decision); the dry run sees no items, and gift cards or other cash-like items always need the owner, whatever the amount; get_mandate summarises a mandate; verify_receipt checks receipts against the hash chain and the authority's JWKS. Nothing here creates, approves, pays or changes anything. Explain only from the outcome and reason codes returned.";

export interface McpDeps {
  service: AuthorityService;
  sessions: PersonaResolver;
  origins: OriginPolicy;
  mandates: MandateSource;
  receipts: ReceiptChainSource;
  /** The authority's issuer origin (receipts and mandates are pinned to it). */
  issuer: string;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** tools/call limits, per demo run and per visitor address (src/rate-limit.ts). */
  limits?: { run?: RateLimiter | undefined; address?: RateLimiter | undefined };
}

export interface McpServer {
  fetch(request: Request): Promise<Response>;
}

type Id = string | number;
type Era = "modern" | "legacy";
type Params = Record<string, unknown>;

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

function reply(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}

function rpcError(id: Id | null, code: number, message: string, status: number, data?: unknown): Response {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  // A JSON-RPC error whose request ID is unknown carries no id (MCP 2026-07-28 transports).
  return reply(id === null ? { jsonrpc: "2.0", error } : { jsonrpc: "2.0", id, error }, status);
}

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status: number,
    readonly data?: unknown
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Header values are visible ASCII, space or tab (RFC 9110), and short. */
function headerValue(request: Request, name: string): string | null {
  const value = request.headers.get(name);
  if (value === null) return null;
  if (value.length > MAX_HEADER_CHARS || !/^[\x20-\x7E\t]*$/.test(value)) {
    throw new RpcFailure(ERRORS.HEADER_MISMATCH, `Header mismatch: ${name} has invalid characters or is too long`, 400);
  }
  return value;
}

/** Mcp-Name may carry `=?base64?<UTF-8 as base64>?=` (MCP 2026-07-28 Value Encoding). */
export function decodeHeaderValue(value: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!m) return value.startsWith("=?base64?") && value.endsWith("?=") ? null : value;
  try {
    const binary = atob(m[1]!);
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** True if the client accepts a JSON answer (the only kind this server sends). */
function acceptsJson(accept: string | null): boolean {
  if (accept === null) return false;
  return accept.split(",").some((part) => {
    const [type = "", ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (q !== undefined && Number(q.slice(2)) === 0) return false;
    return type === "application/json" || type === "application/*" || type === "*/*";
  });
}

/** The body, at most `max` bytes, decoded as strict UTF-8; null if it is larger. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[0-9]{1,12}$/.test(length) || Number(length) > max)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RpcFailure(ERRORS.PARSE, "Parse error: the body is not UTF-8", 400);
  }
}

/** Which era the request speaks, after checking the version header against the body. */
function eraOf(request: Request, method: string, params: Params): Era {
  const header = headerValue(request, "mcp-protocol-version");
  if (params._meta !== undefined && !isRecord(params._meta)) {
    throw new RpcFailure(ERRORS.INVALID_PARAMS, "Invalid params: _meta must be an object", 400);
  }
  const meta = params._meta as Params | undefined;
  const bodyVersion = meta?.[META_VERSION];
  if (bodyVersion !== undefined && typeof bodyVersion !== "string") {
    throw new RpcFailure(ERRORS.INVALID_PARAMS, `Invalid params: _meta ${META_VERSION} must be a string`, 400);
  }
  let era: Era;
  if (bodyVersion !== undefined) {
    if (header === null) throw new RpcFailure(ERRORS.HEADER_MISMATCH, "Header mismatch: MCP-Protocol-Version header is required", 400);
    if (header !== bodyVersion) throw new RpcFailure(ERRORS.HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header '${header}' does not match body value '${bodyVersion.slice(0, 40)}'`, 400);
    if (bodyVersion !== MODERN_VERSION) throw new RpcFailure(ERRORS.UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", 400, { supported: SUPPORTED_VERSIONS, requested: bodyVersion.slice(0, 40) });
    if (!isRecord(meta?.[META_CAPABILITIES])) throw new RpcFailure(ERRORS.INVALID_PARAMS, `Invalid params: _meta ${META_CAPABILITIES} is required`, 400);
    era = "modern";
  } else if (header === null) {
    throw new RpcFailure(ERRORS.HEADER_MISMATCH, "Header mismatch: MCP-Protocol-Version header is required", 400);
  } else if (header === MODERN_VERSION) {
    throw new RpcFailure(ERRORS.HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version is ${MODERN_VERSION} but params._meta has no ${META_VERSION}`, 400);
  } else if ((LEGACY_VERSIONS as readonly string[]).includes(header)) {
    era = "legacy";
  } else {
    throw new RpcFailure(ERRORS.UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", 400, { supported: SUPPORTED_VERSIONS, requested: header });
  }

  // Standard request headers: required in the modern era, and checked whenever a client sends them.
  const mcpMethod = headerValue(request, "mcp-method");
  if (mcpMethod === null ? era === "modern" : mcpMethod !== method) {
    throw new RpcFailure(ERRORS.HEADER_MISMATCH, mcpMethod === null ? "Header mismatch: Mcp-Method header is required" : `Header mismatch: Mcp-Method header value '${mcpMethod}' does not match body value '${method.slice(0, 40)}'`, 400);
  }
  if (method === "tools/call") {
    const raw = headerValue(request, "mcp-name");
    const name = typeof params.name === "string" ? params.name : "";
    if (raw === null ? era === "modern" : decodeHeaderValue(raw) !== name) {
      throw new RpcFailure(ERRORS.HEADER_MISMATCH, raw === null ? "Header mismatch: Mcp-Name header is required for tools/call" : `Header mismatch: Mcp-Name header does not match body value '${name.slice(0, 40)}'`, 400);
    }
  }
  return era;
}

function complete(era: Era, result: Record<string, unknown>, cacheable = false): Record<string, unknown> {
  if (era === "legacy") return result;
  const out: Record<string, unknown> = { ...result, resultType: "complete", _meta: { [META_SERVER]: { name: SERVER_INFO.name, version: SERVER_INFO.version } } };
  if (cacheable) {
    out.ttlMs = LIST_TTL_MS;
    out.cacheScope = "public";
  }
  return out;
}

// ---------------------------------------------------------------- tools

interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** A tool error, not an HTTP 429: the calling agent reads it and can say so (MCP tool execution errors). */
const TOO_MANY_CALLS = "Too many tool calls in the last minute. Nothing was read or changed; wait a minute and try again.";

function toolError(text: string): ToolResult {
  return { content: [{ type: "text", text: text.slice(0, 1000) }], isError: true };
}

function toolOk(structured: Record<string, unknown>, note?: string): ToolResult {
  const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify(structured) }];
  if (note) content.push({ type: "text", text: note });
  return { content, structuredContent: structured };
}

function checkOutput(decision: PolicyOutcome): Record<string, unknown> {
  return {
    outcome: decision.outcome,
    reason_codes: [...decision.reason_codes],
    required_approver_role: decision.required_approver_role,
    quotes_required: decision.quotes_required,
    step_up_required: decision.step_up_required,
    policy_version: decision.versions.policy_version,
    decision_digest: decision.decision_digest,
    dry_run: true
  };
}

/** Only the summary members the contract lists, copied one by one: nothing else can leak. */
function summaryOf(s: MandateSummary, kind: "closed" | "open"): Record<string, unknown> {
  const out: Record<string, unknown> = { iss: s.iss, iat: s.iat, exp: s.exp, merchant_id: s.merchant_id };
  if (s.nbf !== undefined) out.nbf = s.nbf;
  if (kind === "closed") {
    if (s.request_id !== undefined) out.request_id = s.request_id;
    if (s.checkout_hash !== undefined) out.checkout_hash = s.checkout_hash;
    if (s.policy_decision_digest !== undefined) out.policy_decision_digest = s.policy_decision_digest;
    if (s.amount !== undefined) out.amount = { amount_minor: s.amount.amount_minor, currency: s.amount.currency };
    if (s.line_items !== undefined) out.line_items = s.line_items.map((l) => ({ sku: l.sku, quantity: l.quantity, unit_amount: { amount_minor: l.unit_amount.amount_minor, currency: l.unit_amount.currency } }));
  } else {
    if (s.per_order_max !== undefined) out.per_order_max = { amount_minor: s.per_order_max.amount_minor, currency: s.per_order_max.currency };
    if (s.period !== undefined) out.period = { interval: s.period.interval, max_amount: { amount_minor: s.period.max_amount.amount_minor, currency: s.period.max_amount.currency }, max_orders: s.period.max_orders };
    if (s.allowed_skus !== undefined) out.allowed_skus = [...s.allowed_skus];
  }
  return out;
}

function mandateStatus(record: MandateRecord, nowSeconds: number): "active" | "consumed" | "expired" | "revoked" {
  if (record.revoked) return "revoked";
  if (record.consumed) return "consumed";
  return record.summary.exp <= nowSeconds ? "expired" : "active";
}

/** How a receipt and the mandate it names disagree, or null when they agree. */
function bindingProblem(receipt: Receipt, record: MandateRecord | null, persona: Persona): string | null {
  if (!record || record.org_id !== persona.org_id || record.demo_run !== demoRun(persona)) return "The receipt names a mandate that is not on record here.";
  if (record.summary.request_id !== undefined && record.summary.request_id !== receipt.request_id) return "The mandate was issued for another request.";
  if (receipt.approved_action_digest !== undefined && receipt.approved_action_digest !== record.approved_action_digest) return "The receipt and the mandate name different approved actions.";
  if (receipt.event !== "authorization_decided" && receipt.amount && record.summary.amount && (receipt.amount.amount_minor !== record.summary.amount.amount_minor || receipt.amount.currency !== record.summary.amount.currency)) return "The receipt and the mandate name different amounts.";
  return null;
}

export function createMcpServer(deps: McpDeps): McpServer {
  async function checkPurchaseAuthority(persona: Persona, args: CheckArgs): Promise<ToolResult> {
    if ("requisition_id" in args) {
      // Scoped to the caller's demo run as well as its org: another visitor's run is "not found".
      const decision = await deps.service.getDecision(persona, args.requisition_id);
      return toolOk(checkOutput(decision), `Recorded ${decision.stage} decision for ${args.requisition_id}, read only: nothing was created or authorized.`);
    }
    const decision = await deps.service.dryRunPolicy(persona, args);
    const own = REQUESTER_ROLES.has(persona.role) ? persona.role : "requester";
    const role = args.requester_role ?? own;
    const whose = role === own ? `for a request by this persona (${role})` : `for a hypothetical ${role} requester, not for this persona (${own}): a request this persona makes is decided for a ${own}`;
    return toolOk(checkOutput(decision), `Dry run of the spending-policy pre-check ${whose}. Nothing was created, recorded or authorized, and no Jev question was asked; for the same request Jev can only make a real decision stricter, never looser.`);
  }

  async function getMandate(persona: Persona, mandate_id: string): Promise<ToolResult> {
    if (!deps.mandates.available) return toolError("Mandates are not served on this deployment yet, so this mandate cannot be read. Nothing was changed.");
    const record = await deps.mandates.get(mandate_id);
    const kind = mandate_id.startsWith("mdc_") ? "closed" : "open";
    // Scoped to the caller's org and demo run: another org's or run's mandate reads as "not found".
    if (!record || record.mandate_id !== mandate_id || record.org_id !== persona.org_id || record.demo_run !== demoRun(persona) || record.kind !== kind) return toolError(`No mandate ${mandate_id} for this organisation.`);
    return toolOk({ mandate_id, kind, status: mandateStatus(record, Math.floor(deps.now() / 1000)), summary: summaryOf(record.summary, kind), presentation_digest: record.presentation_digest });
  }

  async function verifyReceipt(persona: Persona, query: ReceiptQuery): Promise<ToolResult> {
    if (!deps.receipts.available) return toolError("The signed receipt chain is not served on this deployment yet, so receipts cannot be verified here. Nothing was changed.");
    const loaded = await deps.receipts.load(persona, query);
    if (!loaded) return toolError("No receipt chain for this organisation yet.");
    const report = await verifyChain(loaded.chain, { jwks: loaded.jwks, receiptKids: loaded.receiptKids, approverKids: loaded.approverKids, expectedIssuer: deps.issuer, ...(loaded.anchor ? { expectGenesis: false, trustedPoints: [loaded.anchor] } : {}) });
    const out = toVerifyReceiptOutput(report, loaded.chain, query);
    // mandate_binding is ours to add (WS3 toVerifyReceiptOutput): it needs the mandate store.
    const byId = new Map<string, Receipt>((loaded.chain.receipts ?? []).map((r) => [r.receipt_id, r]));
    for (const receipt_id of out.receipt_ids) {
      const receipt = byId.get(receipt_id);
      if (receipt?.subject?.mandate_id === undefined) continue;
      if (!deps.mandates.available) {
        out.checks.push({ receipt_id, check: "mandate_binding", result: "skipped", detail: "Mandate binding is checked once mandates are served on this deployment." });
        continue;
      }
      const problem = bindingProblem(receipt, await deps.mandates.get(receipt.subject.mandate_id), persona);
      out.checks.push({ receipt_id, check: "mandate_binding", result: problem ? "fail" : "pass", ...(problem ? { detail: problem } : {}) });
      if (problem) out.valid = false;
    }
    const structured: Record<string, unknown> = { ...out };
    const note = out.receipt_ids.length === 0 ? "No receipt matched." : out.valid ? "Every check that ran passed." : `Verification failed${out.first_break ? `; first break at ${out.first_break}` : ""}.`;
    const scope = loaded.anchor ? ` Checked the ${loaded.chain.length} receipts up to this one; earlier ones were not re-checked here.` : "";
    return toolOk(structured, `${note}${scope} Anyone can check the same chain independently on the SpendWrit Verifier site.`);
  }

  async function callTool(request: Request, params: Params): Promise<ToolResult> {
    const name = params.name;
    if (typeof name !== "string" || !TOOL_NAMES.includes(name)) {
      throw new RpcFailure(ERRORS.INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name.slice(0, 64) : "(none)"}`, 200);
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) throw new RpcFailure(ERRORS.INVALID_PARAMS, "Invalid params: arguments must be an object", 200);
    // The address first: it also bounds calls with no session, or with many sessions.
    if (!(await withinLimit("MCP_ADDRESS_LIMITER", deps.limits?.address, addressKey(request)))) return toolError(TOO_MANY_CALLS);
    const persona = await deps.sessions.resolve(request);
    if (persona && !(await withinLimit("MCP_RUN_LIMITER", deps.limits?.run, runKey(persona.org_id, demoRun(persona))))) return toolError(TOO_MANY_CALLS);
    if (!persona) {
      return toolError("A persona session is required: choose a persona on the SpendWrit buyer site (judge mode) first. Nothing was read.");
    }
    try {
      if (name === "check_purchase_authority") {
        const v = validateCheckArgs(args);
        return v.ok ? await checkPurchaseAuthority(persona, v.value) : toolError(`Invalid arguments: ${v.detail}`);
      }
      if (name === "get_mandate") {
        const v = validateMandateArgs(args);
        return v.ok ? await getMandate(persona, v.value.mandate_id) : toolError(`Invalid arguments: ${v.detail}`);
      }
      const v = validateReceiptArgs(args);
      return v.ok ? await verifyReceipt(persona, v.value) : toolError(`Invalid arguments: ${v.detail}`);
    } catch (error) {
      if (error instanceof ProblemError) {
        return toolError(error.options.detail ?? PROBLEMS[error.kind].title);
      }
      console.error("mcp: tool failed", name, (error as Error)?.message);
      return toolError("The authority could not answer this right now. Nothing was changed.");
    }
  }

  async function handle(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin !== null && !deps.origins(origin)) {
      return rpcError(null, ERRORS.INVALID_REQUEST, "Forbidden: this MCP server answers only the SpendWrit buyer site's own pages", 403);
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });
    }
    if (!/^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
      return rpcError(null, ERRORS.INVALID_REQUEST, "Content-Type must be application/json", 415);
    }
    if (!acceptsJson(request.headers.get("accept"))) {
      return rpcError(null, ERRORS.INVALID_REQUEST, "Accept must allow application/json (list application/json and text/event-stream)", 406);
    }
    const text = await readCapped(request, MAX_BODY_BYTES);
    if (text === null) return rpcError(null, ERRORS.INVALID_REQUEST, `Request body over ${MAX_BODY_BYTES} bytes`, 413);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return rpcError(null, ERRORS.PARSE, "Parse error", 400);
    }
    if (Array.isArray(message)) return rpcError(null, ERRORS.INVALID_REQUEST, "Invalid Request: send one JSON-RPC message per POST (no batches)", 400);
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method.length > 64) {
      return rpcError(null, ERRORS.INVALID_REQUEST, "Invalid Request: a JSON-RPC 2.0 request or notification is required", 400);
    }
    const hasId = Object.hasOwn(message, "id");
    const id = message.id;
    if (hasId && !(typeof id === "string" ? id.length <= 128 : typeof id === "number" && Number.isSafeInteger(id))) {
      return rpcError(null, ERRORS.INVALID_REQUEST, "Invalid Request: id must be a string or an integer", 400);
    }
    if (message.params !== undefined && !isRecord(message.params)) {
      return rpcError(hasId ? (id as Id) : null, ERRORS.INVALID_PARAMS, "Invalid params: params must be an object", 400);
    }
    const method = message.method;
    const params = (message.params ?? {}) as Params;
    if (!hasId) {
      // Notifications (legacy notifications/initialized, notifications/cancelled): accepted, nothing
      // to do. An unsupported MCP-Protocol-Version is still 400 (2025-06-18 transports: "invalid or
      // unsupported"); a missing one is allowed for legacy clients (they assume 2025-03-26 then).
      const header = headerValue(request, "mcp-protocol-version");
      if (header !== null && !SUPPORTED_VERSIONS.includes(header)) {
        return rpcError(null, ERRORS.UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", 400, { supported: SUPPORTED_VERSIONS, requested: header.slice(0, 40) });
      }
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    }
    const rid = id as Id;

    if (method === "initialize") {
      // Legacy handshake. 2026-07-28 has no initialize: framed as 2026-07-28 (the version header or
      // a _meta protocol version), it gets the full header checks and then 404 -32601 like any
      // other unknown 2026-07-28 method. A legacy client (no header, or a legacy one) is answered
      // with a legacy version.
      const header = headerValue(request, "mcp-protocol-version");
      if (header !== null || (isRecord(params._meta) && params._meta[META_VERSION] !== undefined) || (params._meta !== undefined && !isRecord(params._meta))) {
        try {
          if (eraOf(request, method, params) === "modern") return rpcError(rid, ERRORS.METHOD_NOT_FOUND, "Method not found: initialize (MCP 2026-07-28 has no handshake; send requests with _meta)", 404);
        } catch (error) {
          if (error instanceof RpcFailure) return rpcError(rid, error.code, error.message, error.status, error.data);
          throw error;
        }
      }
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const version = (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LEGACY_VERSIONS[0];
      return reply({ jsonrpc: "2.0", id: rid, result: { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } });
    }

    try {
      const era = eraOf(request, method, params);
      switch (method) {
        case "server/discover":
          return reply({ jsonrpc: "2.0", id: rid, result: complete(era, { supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, instructions: INSTRUCTIONS }, true) });
        case "tools/list":
          return reply({ jsonrpc: "2.0", id: rid, result: complete(era, { tools: TOOL_DEFINITIONS }, true) });
        case "tools/call":
          return reply({ jsonrpc: "2.0", id: rid, result: complete(era, { ...(await callTool(request, params)) }) });
        case "ping":
          if (era === "legacy") return reply({ jsonrpc: "2.0", id: rid, result: {} });
          break;
      }
      // 2026-07-28 answers an unknown method with HTTP 404; in the legacy revisions a 404 on POST
      // means "session expired", so there it is a plain JSON-RPC error on 200.
      return rpcError(rid, ERRORS.METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 64)}`, era === "modern" ? 404 : 200);
    } catch (error) {
      if (error instanceof RpcFailure) return rpcError(rid, error.code, error.message, error.status, error.data);
      console.error("mcp: unhandled error", (error as Error)?.message);
      return rpcError(rid, ERRORS.INTERNAL, "Internal error; nothing was changed", 500);
    }
  }

  return {
    async fetch(request) {
      try {
        return await handle(request);
      } catch (error) {
        if (error instanceof RpcFailure) return rpcError(null, error.code, error.message, error.status, error.data);
        console.error("mcp: unhandled error", (error as Error)?.message);
        return rpcError(null, ERRORS.INTERNAL, "Internal error; nothing was changed", 500);
      }
    }
  };
}
