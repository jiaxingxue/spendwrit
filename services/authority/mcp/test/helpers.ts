/**
 * MCP test helpers: the real authority service and session resolver (test/harness.ts, node:sqlite
 * with the real migrations, Cedar WASM), the MCP server routed through the real app, and clients
 * for both eras. Synthetic data only; session keys are random per run.
 */
import { createApp } from "../../src/app.js";
import type { Persona } from "../../src/session.js";
import { harness, REQUESTER, type HarnessOptions } from "../../test/harness.js";
import { createMcpServer, type McpDeps, MODERN_VERSION, originPolicy, UNAVAILABLE_MANDATES, UNAVAILABLE_RECEIPTS, type MandateSource, type ReceiptChainSource, type ToolDefinition } from "../src/index.js";

/** A JSON-RPC answer as the tests read it. */
export interface RpcBody {
  jsonrpc: string;
  id?: unknown;
  result?: Record<string, unknown> & {
    tools?: ToolDefinition[];
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown> & { checks?: { receipt_id: string; check: string; result: string; detail?: string }[] };
    isError?: boolean;
  };
  error?: { code: number; message: string; data?: { supported?: string[]; requested?: string } };
}

export const BUYER = "https://spendwrit-buyer.pages.dev";

export interface McpHarnessOptions {
  deployment?: string;
  buyerOrigin?: string;
  mandates?: MandateSource;
  receipts?: ReceiptChainSource;
  engine?: HarnessOptions["engine"];
  limits?: McpDeps["limits"];
}

export interface CallOptions {
  persona?: Persona | null;
  origin?: string | null;
  headers?: Record<string, string | null>;
  id?: number | string | null;
}

export function mcpHarness(options: McpHarnessOptions = {}) {
  const h = harness(options.engine ? { engine: options.engine } : {});
  const buyerOrigin = options.buyerOrigin ?? BUYER;
  const mcp = createMcpServer({
    service: h.service,
    sessions: h.sessions,
    origins: originPolicy(buyerOrigin, options.deployment ?? "production"),
    mandates: options.mandates ?? UNAVAILABLE_MANDATES,
    receipts: options.receipts ?? UNAVAILABLE_RECEIPTS,
    issuer: buyerOrigin,
    now: () => h.clock.now,
    ...(options.limits ? { limits: options.limits } : {})
  });
  const app = createApp(h.service, h.sessions, null, null, mcp);

  /** POST a raw body to /mcp through the app. */
  async function post(body: string, headers: Record<string, string>, method = "POST") {
    const request = new Request(`${buyerOrigin}/mcp`, { method, headers, ...(method === "POST" ? { body } : {}) });
    const response = await app.fetch(request, () => undefined);
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: text ? (JSON.parse(text) as RpcBody) : null };
  }

  function overridden(headers: Record<string, string>, options: CallOptions): Record<string, string> {
    const out = { ...headers };
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (value === null) delete out[name];
      else out[name] = value;
    }
    return out;
  }

  async function baseHeaders(options: CallOptions): Promise<Record<string, string>> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const origin = options.origin === undefined ? buyerOrigin : options.origin;
    if (origin !== null) headers.origin = origin;
    const persona = options.persona === undefined ? REQUESTER : options.persona;
    if (persona) headers.cookie = await h.cookie(persona);
    return headers;
  }

  function envelope(method: string, params: Record<string, unknown>, id: CallOptions["id"]) {
    const body: Record<string, unknown> = { jsonrpc: "2.0", method, params };
    if (id !== null) body.id = id ?? 1;
    return JSON.stringify(body);
  }

  /** A 2025-06-18 request, as the buyer's pinned runtime (vendored mcp.js) sends it. */
  async function legacy(method: string, params: Record<string, unknown> = {}, options: CallOptions = {}) {
    const headers: Record<string, string> = { "mcp-protocol-version": "2025-06-18", ...(await baseHeaders({ ...options, headers: {} })) };
    return post(envelope(method, params, options.id), overridden(headers, options));
  }

  /** A 2026-07-28 request: _meta in the body, MCP-Protocol-Version, Mcp-Method and Mcp-Name headers. */
  async function modern(method: string, params: Record<string, unknown> = {}, options: CallOptions = {}) {
    const meta = { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientInfo": { name: "spendwrit-test", version: "0.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
    const headers: Record<string, string> = { "mcp-protocol-version": MODERN_VERSION, "mcp-method": method };
    if (method === "tools/call" && typeof params.name === "string") headers["mcp-name"] = params.name;
    const all = { ...headers, ...(await baseHeaders({ ...options, headers: {} })) };
    return post(envelope(method, { ...params, _meta: meta }, options.id), overridden(all, options));
  }

  /** tools/call, modern era. */
  async function call(name: string, args: Record<string, unknown>, options: CallOptions = {}) {
    return modern("tools/call", { name, arguments: args }, options);
  }

  return { ...h, mcp, app, post, legacy, modern, call };
}
