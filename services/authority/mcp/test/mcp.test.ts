/**
 * The MCP server (WS8) over the real authority service: both eras, header and Origin validation,
 * size limits, read-only tools whose answers validate against the contract's outputSchemas.
 * Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import type { PolicyEngine, PolicyInput } from "@spendwrit/contracts";
import type { ValidateFunction } from "ajv";
import toolsFile from "@spendwrit/contracts/mcp/tools.json" with { type: "json" };
import { exportChain, ReceiptChainWriter } from "@spendwrit/receipts";
import { createAjv } from "../../../../packages/contracts/test/helpers.js";
import { draftFor, honestChain, makeKeys, pins } from "../../../../packages/receipts/src/test-support.js";
import { CHAIRS, MANAGER, REQUESTER, requestId, T0 } from "../../test/harness.js";
import type { Persona } from "../../src/session.js";
import { MAX_BODY_BYTES, originPolicy, TOOL_DEFINITIONS, validateCheckArgs, validateMandateArgs, validateReceiptArgs, type MandateRecord, type ReceiptChainSource } from "../src/index.js";
import { BUYER, mcpHarness } from "./helpers.js";

type Json = Record<string, unknown>;
const contract = toolsFile as unknown as { tools: { name: string; inputSchema: Json; outputSchema: Json }[] };
const ajv = createAjv();
const output: Record<string, ValidateFunction> = Object.fromEntries(contract.tools.map((t) => [t.name, ajv.compile(t.outputSchema)]));
const contractInput: Record<string, ValidateFunction> = Object.fromEntries(contract.tools.map((t) => [t.name, ajv.compile(t.inputSchema)]));

function expectOutput(tool: string, value: unknown): void {
  const validate = output[tool]!;
  expect(validate(value), `${tool}: ${ajv.errorsText(validate.errors)}`).toBe(true);
}

const PROPOSAL = { amount: { amount_minor: 478080, currency: "USD" }, category: "office_furniture", merchant_id: "spendwrit-supplier-a" };
const OTHER_ORG: Persona = { actor_id: "usr_requester_zed", role: "requester", org_id: "org_other_bakery" };

describe("MCP transport: the buyer runtime's 2025-06-18 client (legacy era)", () => {
  it("initialize, notifications/initialized, tools/list, tools/call; never mints a session", async () => {
    const m = mcpHarness();
    const init = await m.legacy("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "neuro-san-web", version: "0.1.0" } });
    expect(init.status).toBe(200);
    expect(init.json?.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "spendwrit-authority" } });
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(init.headers.get("content-type")).toMatch(/^application\/json/);
    expect(init.headers.get("access-control-allow-origin")).toBeNull();

    const note = await m.legacy("notifications/initialized", {}, { id: null });
    expect(note.status).toBe(202);
    expect(note.text).toBe("");

    const list = await m.legacy("tools/list", {}, { headers: { "mcp-session-id": "ignored-session" } });
    expect(list.status).toBe(200);
    expect(list.json?.result?.tools?.map((t) => t.name)).toEqual(["check_purchase_authority", "get_mandate", "verify_receipt"]);
    expect(list.headers.get("mcp-session-id")).toBeNull();

    const call = await m.legacy("tools/call", { name: "check_purchase_authority", arguments: PROPOSAL });
    expect(call.status).toBe(200);
    expect(call.json?.result?.isError).toBeUndefined();
    expectOutput("check_purchase_authority", call.json?.result?.structuredContent);
  });

  it("answers an unknown legacy version by naming a supported one, and refuses requests without the version header", async () => {
    const m = mcpHarness();
    const init = await m.legacy("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "old", version: "1" } });
    expect(init.json?.result?.protocolVersion).toBe("2025-11-25");
    const bare = await m.legacy("tools/list", {}, { headers: { "mcp-protocol-version": null } });
    expect(bare.status).toBe(400);
    expect(bare.json?.error?.code).toBe(-32020);
    const old = await m.legacy("tools/list", {}, { headers: { "mcp-protocol-version": "2025-03-26" } });
    expect(old.status).toBe(400);
    expect(old.json?.error).toMatchObject({ code: -32022, data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: "2025-03-26" } });
    const ping = await m.legacy("ping");
    expect(ping.json?.result).toEqual({});
    // Legacy clients read a 404 on POST as "session expired": method-not-found stays on 200 there.
    const prompts = await m.legacy("prompts/list");
    expect(prompts.status).toBe(200);
    expect(prompts.json?.error?.code).toBe(-32601);
  });

  it("still checks Mcp-Method and Mcp-Name when a legacy client sends them", async () => {
    const m = mcpHarness();
    const wrong = await m.legacy("tools/list", {}, { headers: { "mcp-method": "tools/call" } });
    expect(wrong.status).toBe(400);
    expect(wrong.json?.error?.code).toBe(-32020);
    const name = await m.legacy("tools/call", { name: "get_mandate", arguments: { mandate_id: "mdc_chairs_0001" } }, { headers: { "mcp-method": "tools/call", "mcp-name": "verify_receipt" } });
    expect(name.status).toBe(400);
  });
});

describe("MCP transport: 2026-07-28 (modern era)", () => {
  it("server/discover names the versions, the tools capability and cache hints", async () => {
    const m = mcpHarness();
    const res = await m.modern("server/discover", {}, { persona: null });
    expect(res.status).toBe(200);
    expect(res.json?.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18"], capabilities: { tools: {} }, cacheScope: "public", _meta: { "io.modelcontextprotocol/serverInfo": { name: "spendwrit-authority", version: "1.0.0" } } });
    expect(res.json?.result?.ttlMs).toBeGreaterThan(0);
  });

  it("tools/list needs no persona and inlines every contract $ref", async () => {
    const m = mcpHarness();
    const res = await m.modern("tools/list", {}, { persona: null });
    expect(res.status).toBe(200);
    expect(res.json?.result).toMatchObject({ resultType: "complete", cacheScope: "public" });
    const tools = res.json!.result!.tools!;
    expect(tools.map((t) => t.name)).toEqual(contract.tools.map((t) => t.name));
    for (const tool of tools) {
      expect(JSON.stringify(tool), tool.name).not.toContain("$ref");
      expect(JSON.stringify(tool), tool.name).not.toContain("spendwrit.dev/contracts");
      expect(tool.inputSchema.oneOf, tool.name).toBeUndefined();
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      // The served schemas compile standalone (no $id to fetch).
      expect(() => createAjv().compile(tool.inputSchema), tool.name).not.toThrow();
      expect(() => createAjv().compile(tool.outputSchema), tool.name).not.toThrow();
    }
    expect(tools[0]!.description).toContain("Give either requisition_id alone, or amount and category");
    expect(tools[2]!.description).toContain("Give exactly one of receipt_id or request_id");
  });

  it("served output schemas accept exactly what the contract's accept (the inlining loses nothing)", async () => {
    const samples: Record<string, unknown[]> = {
      check_purchase_authority: [
        { outcome: "NEEDS_MANAGER", reason_codes: ["DOA_NEEDS_MANAGER"], required_approver_role: "manager", quotes_required: 3, step_up_required: false, policy_version: "policy-1.0.0", dry_run: true },
        { outcome: "NEEDS_MANAGER", reason_codes: ["DOA_NEEDS_MANAGER"], required_approver_role: "manager", quotes_required: 3, step_up_required: false, policy_version: "policy-1.0.0", dry_run: false },
        { outcome: "MAYBE", reason_codes: [], required_approver_role: "manager", quotes_required: 3, step_up_required: false, policy_version: "policy-1.0.0", dry_run: true }
      ],
      get_mandate: [{ mandate_id: "mdc_chairs_0001", kind: "closed", status: "active", summary: { iss: BUYER, iat: 1799775600, exp: 1799777400, merchant_id: "spendwrit-supplier-a", amount: { amount_minor: 478080, currency: "usd" } }, presentation_digest: "A".repeat(43) }],
      verify_receipt: [{ valid: true, receipt_ids: ["rcpt_approval_0001"], checks: [], head_hash: "A".repeat(43), jwks_uri: `${BUYER}/.well-known/jwks.json` }]
    };
    for (const tool of TOOL_DEFINITIONS) {
      const served = createAjv().compile(tool.outputSchema);
      for (const sample of samples[tool.name] ?? []) {
        expect(served(sample), `${tool.name} ${JSON.stringify(sample)}`).toBe(output[tool.name]!(sample));
      }
    }
  });

  it("rejects missing or mismatched MCP headers with 400 HeaderMismatch (-32020)", async () => {
    const m = mcpHarness();
    const cases: [string, Parameters<typeof m.modern>][] = [
      ["no Mcp-Method", ["tools/list", {}, { headers: { "mcp-method": null } }]],
      ["Mcp-Method differs", ["tools/list", {}, { headers: { "mcp-method": "tools/call" } }]],
      ["no Mcp-Name on tools/call", ["tools/call", { name: "check_purchase_authority", arguments: PROPOSAL }, { headers: { "mcp-name": null } }]],
      ["Mcp-Name differs", ["tools/call", { name: "check_purchase_authority", arguments: PROPOSAL }, { headers: { "mcp-name": "verify_receipt" } }]],
      ["no MCP-Protocol-Version", ["tools/list", {}, { headers: { "mcp-protocol-version": null } }]],
      ["version header differs from _meta", ["tools/list", {}, { headers: { "mcp-protocol-version": "2025-06-18" } }]],
      ["control character", ["tools/list", {}, { headers: { "mcp-method": "tools/list\u0001" } }]],
      ["over-long header", ["tools/list", {}, { headers: { "mcp-method": "x".repeat(300) } }]]
    ];
    for (const [label, args] of cases) {
      let res;
      try {
        res = await m.modern(...args);
      } catch {
        continue; // the Fetch API itself refuses some header values: also never reaches the server
      }
      expect(res.status, label).toBe(400);
      expect(res.json?.error?.code, label).toBe(-32020);
      expect(res.json?.id, label).toBe(1);
    }
  });

  it("accepts Mcp-Name in the base64 sentinel form and refuses a bad one", async () => {
    const m = mcpHarness();
    const encoded = `=?base64?${btoa("check_purchase_authority")}?=`;
    const ok = await m.call("check_purchase_authority", PROPOSAL, { headers: { "mcp-name": encoded } });
    expect(ok.status).toBe(200);
    const bad = await m.call("check_purchase_authority", PROPOSAL, { headers: { "mcp-name": "=?base64?***?=" } });
    expect(bad.status).toBe(400);
  });

  it("names its versions for an unsupported one (400 -32022) and needs _meta client capabilities", async () => {
    const m = mcpHarness();
    const meta = { "io.modelcontextprotocol/protocolVersion": "1900-01-01", "io.modelcontextprotocol/clientCapabilities": {} };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: meta } });
    const res = await m.post(body, { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ id: 7, error: { code: -32022, data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: "1900-01-01" } } });
    const noCaps = JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
    const res2 = await m.post(noCaps, { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
    expect(res2.status).toBe(400);
    expect(res2.json?.error?.code).toBe(-32602);
    const headerOnly = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
    const res3 = await m.post(headerOnly, { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
    expect(res3.status).toBe(400);
    expect(res3.json?.error?.code).toBe(-32020);
  });

  it("a malformed _meta is 400 invalid params (-32602), never a 500", async () => {
    const m = mcpHarness();
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" };
    const metas: unknown[] = [
      { "io.modelcontextprotocol/protocolVersion": { toString: 1 }, "io.modelcontextprotocol/clientCapabilities": {} },
      { "io.modelcontextprotocol/protocolVersion": 20260728, "io.modelcontextprotocol/clientCapabilities": {} },
      { "io.modelcontextprotocol/protocolVersion": null, "io.modelcontextprotocol/clientCapabilities": {} },
      "2026-07-28",
      ["2026-07-28"],
      null
    ];
    for (const [i, _meta] of metas.entries()) {
      const res = await m.post(JSON.stringify({ jsonrpc: "2.0", id: 20 + i, method: "tools/list", params: { _meta } }), headers);
      expect(res.status, JSON.stringify(_meta)).toBe(400);
      expect(res.json, JSON.stringify(_meta)).toMatchObject({ jsonrpc: "2.0", id: 20 + i, error: { code: -32602 } });
    }
    const legacy = await m.legacy("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": { toString: 1 } } });
    expect(legacy.status).toBe(400);
    expect(legacy.json?.error?.code).toBe(-32602);
  });

  it("unknown methods are 404 -32601; removed 2026-07-28 methods too", async () => {
    const m = mcpHarness();
    for (const method of ["resources/list", "ping", "tools/delete"]) {
      const res = await m.modern(method);
      expect(res.status, method).toBe(404);
      expect(res.json?.error?.code, method).toBe(-32601);
    }
  });
  it("initialize framed as 2026-07-28 is 404 -32601 (no handshake in that revision); a legacy initialize still works", async () => {
    const m = mcpHarness();
    const modern = await m.modern("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "x", version: "0" } });
    expect(modern.status).toBe(404);
    expect(modern.json).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32601 } });
    // The header alone frames it as 2026-07-28, and the header checks still apply first.
    const headerOnly = await m.legacy("initialize", { protocolVersion: "2026-07-28" }, { headers: { "mcp-protocol-version": "2026-07-28" } });
    expect(headerOnly.status).toBe(400);
    expect(headerOnly.json?.error?.code).toBe(-32020);
    const unsupported = await m.legacy("initialize", { protocolVersion: "2025-06-18" }, { headers: { "mcp-protocol-version": "1900-01-01" } });
    expect(unsupported.status).toBe(400);
    expect(unsupported.json?.error?.code).toBe(-32022);
    const noHeader = await m.legacy("initialize", { protocolVersion: "2025-06-18" }, { headers: { "mcp-protocol-version": null } });
    expect(noHeader.status).toBe(200);
    expect(noHeader.json?.result?.protocolVersion).toBe("2025-06-18");
  });

  it("a notification with an unsupported MCP-Protocol-Version is 400 (2025-06-18); supported or absent is 202", async () => {
    const m = mcpHarness();
    const bad = await m.legacy("notifications/initialized", {}, { id: null, headers: { "mcp-protocol-version": "1900-01-01" } });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ jsonrpc: "2.0", error: { code: -32022, data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: "1900-01-01" } } });
    expect(bad.json?.id).toBeUndefined();
    for (const version of ["2025-06-18", "2025-11-25", null]) {
      const ok = await m.legacy("notifications/initialized", {}, { id: null, headers: { "mcp-protocol-version": version } });
      expect(ok.status, String(version)).toBe(202);
    }
    expect((await m.modern("notifications/cancelled", { requestId: 1 }, { id: null })).status).toBe(202);
  });
});

describe("MCP transport: HTTP rules, Origin and size limits", () => {
  it("POST only (405 with Allow), JSON only (415), JSON must be acceptable (406)", async () => {
    const m = mcpHarness();
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await m.post("", { origin: BUYER, accept: "text/event-stream" }, method);
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect((await m.post(body, { "content-type": "text/plain", accept: "application/json", "mcp-protocol-version": "2025-06-18" })).status).toBe(415);
    expect((await m.post(body, { "content-type": "application/json", accept: "text/html", "mcp-protocol-version": "2025-06-18" })).status).toBe(406);
    expect((await m.post(body, { "content-type": "application/json", "mcp-protocol-version": "2025-06-18" })).status).toBe(406);
    expect((await m.post(body, { "content-type": "application/json", accept: "application/json;q=0, */*;q=0", "mcp-protocol-version": "2025-06-18" })).status).toBe(406);
    expect((await m.post(body, { "content-type": "application/json; charset=utf-8", accept: "*/*", "mcp-protocol-version": "2025-06-18" })).status).toBe(200);
  });

  it("403 for a present Origin that is not the buyer site; no Origin (non-browser client) is served", async () => {
    const m = mcpHarness();
    for (const origin of ["https://evil.example", "https://spendwrit-supplier-a.pages.dev", "https://pr-12.spendwrit-buyer.pages.dev", "http://127.0.0.1:8788", "null", "https://spendwrit-buyer.pages.dev.evil.example", "https://spendwrit-buyer\\.pages.dev", "https://spendwrit-buyer.pages.dev\\"]) {
      const res = await m.legacy("tools/list", {}, { origin });
      expect(res.status, origin).toBe(403);
      expect(res.json?.error?.code).toBe(-32600);
      expect(res.json?.id).toBeUndefined();
    }
    expect((await m.legacy("tools/list", {}, { origin: null })).status).toBe(200);
  });

  it("preview also accepts its own pr-<N> aliases; local also accepts loopback", async () => {
    const preview = mcpHarness({ deployment: "preview", buyerOrigin: "https://spendwrit-pv-buyer.pages.dev" });
    expect((await preview.legacy("tools/list", {}, { origin: "https://pr-16.spendwrit-pv-buyer.pages.dev" })).status).toBe(200);
    expect((await preview.legacy("tools/list", {}, { origin: "https://spendwrit-pv-buyer.pages.dev" })).status).toBe(200);
    expect((await preview.legacy("tools/list", {}, { origin: "https://abc123.spendwrit-pv-buyer.pages.dev" })).status).toBe(403);
    expect((await preview.legacy("tools/list", {}, { origin: "https://pr-16.spendwrit-buyer.pages.dev" })).status).toBe(403);
    expect((await preview.legacy("tools/list", {}, { origin: "http://127.0.0.1:8788" })).status).toBe(403);
    const local = mcpHarness({ deployment: "local" });
    expect((await local.legacy("tools/list", {}, { origin: "http://127.0.0.1:8788" })).status).toBe(200);
    expect((await local.legacy("tools/list", {}, { origin: "http://localhost:8788" })).status).toBe(200);
    expect((await local.legacy("tools/list", {}, { origin: "http://evil.example:8788" })).status).toBe(403);
  });

  it("matches origins exactly: a backslash or any other lookalike of the buyer site is refused", () => {
    for (const deployment of ["production", "preview", "local", "", "Production", undefined]) {
      const allowed = originPolicy("https://spendwrit-pv-buyer.pages.dev", deployment);
      expect(allowed("https://spendwrit-pv-buyer.pages.dev"), deployment).toBe(true);
      for (const origin of [
        "https://spendwrit-pv-buyer\\.pages.dev",
        "https://spendwrit-pv-buyer.pages.dev\\",
        "https:\\\\spendwrit-pv-buyer.pages.dev",
        "https://pr-16\\.spendwrit-pv-buyer.pages.dev",
        "https://pr-16.spendwrit-pv-buyer\\.pages.dev",
        "https://pr-16.spendwrit-pv-buyer.pages.dev\\",
        "https://pr-1\\6.spendwrit-pv-buyer.pages.dev",
        "https://pr-16.spendwrit-pv-buyerXpages.dev",
        "https://pr-16.spendwrit-pv-buyer.pages.dev/",
        "https://pr-16.spendwrit-pv-buyer.pages.dev:443",
        "https://pr-016.spendwrit-pv-buyer.pages.dev",
        "https://pr-.spendwrit-pv-buyer.pages.dev",
        "https://pr-1.pr-2.spendwrit-pv-buyer.pages.dev",
        "http://pr-16.spendwrit-pv-buyer.pages.dev"
      ]) {
        expect(allowed(origin), `${deployment} ${origin}`).toBe(false);
      }
      expect(allowed("https://pr-16.spendwrit-pv-buyer.pages.dev"), deployment).toBe(deployment === "preview");
    }
  });

  it("refuses bodies over 16 KiB (413), batches, JSON-RPC responses and malformed messages (400)", async () => {
    const m = mcpHarness();
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(MAX_BODY_BYTES) } });
    expect((await m.post(big, headers)).status).toBe(413);
    const batch = await m.post(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]), headers);
    expect(batch.status).toBe(400);
    expect(batch.json?.error?.code).toBe(-32600);
    const parse = await m.post("{not json", headers);
    expect(parse.status).toBe(400);
    expect(parse.json?.error?.code).toBe(-32700);
    for (const body of [{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "1.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 1.5, method: "tools/list" }, { jsonrpc: "2.0", id: null, method: "tools/list" }, { jsonrpc: "2.0", id: 1, method: "tools/list", params: [] }]) {
      expect((await m.post(JSON.stringify(body), headers)).status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("check_purchase_authority: read-only policy dry run", () => {
  it("runs the real pre-check rules for the judge-path purchase and writes nothing", async () => {
    const m = mcpHarness();
    const before = { requests: await m.count("requests"), requisitions: await m.count("requisitions"), decisions: await m.count("decisions"), spend: await m.count("spend_records"), receipts: m.receipts.records.length };
    const res = await m.call("check_purchase_authority", PROPOSAL);
    expect(res.status).toBe(200);
    const result = res.json!.result!;
    expect(result.isError).toBeUndefined();
    expect(result.resultType).toBe("complete");
    expectOutput("check_purchase_authority", result.structuredContent);
    expect(result.structuredContent).toMatchObject({ outcome: "NEEDS_MANAGER", required_approver_role: "manager", quotes_required: 3, step_up_required: false, policy_version: "policy-1.0.0", dry_run: true });
    expect(result.structuredContent?.reason_codes).toEqual(expect.arrayContaining(["DOA_NEEDS_MANAGER", "QUOTES_THREE_REQUIRED", "VENDOR_VERIFIED", "OFAC_CLEAR"]));
    expect(JSON.parse(result.content![0]!.text)).toEqual(result.structuredContent);
    expect(result.content![1]!.text).toMatch(/Nothing was created, recorded or authorized/);
    const after = { requests: await m.count("requests"), requisitions: await m.count("requisitions"), decisions: await m.count("decisions"), spend: await m.count("spend_records"), receipts: m.receipts.records.length };
    expect(after).toEqual(before);
  });

  it("follows the policy tiers (staff limit, owner with step-up via budget share) and the caller's demo run", async () => {
    const m = mcpHarness();
    const small = await m.call("check_purchase_authority", { amount: { amount_minor: 4500, currency: "USD" }, category: "general_supplies" });
    expect(small.json?.result?.structuredContent).toMatchObject({ outcome: "APPROVE_WITHIN_LIMIT", required_approver_role: "none", quotes_required: 0 });
    const owner = await m.call("check_purchase_authority", { amount: { amount_minor: 600000, currency: "USD" }, category: "office_furniture" });
    expectOutput("check_purchase_authority", owner.json?.result?.structuredContent);
    expect(owner.json?.result?.structuredContent).toMatchObject({ outcome: "NEEDS_OWNER", required_approver_role: "owner" });
    expect(owner.json?.result?.content?.[1]?.text).toMatch(/for a request by this persona \(requester\)/);
  });

  it("labels a dry run for another requester_role as hypothetical, not as the caller's own decision", async () => {
    const m = mcpHarness();
    const res = await m.call("check_purchase_authority", { ...PROPOSAL, requester_role: "owner" });
    expectOutput("check_purchase_authority", res.json?.result?.structuredContent);
    expect(res.json?.result?.content?.[1]?.text).toMatch(/hypothetical owner requester, not for this persona \(requester\)/);
  });

  it("reads a requisition's recorded decision by ID, scoped to the caller's org", async () => {
    const m = mcpHarness();
    const res = await m.app.fetch(new Request(`${BUYER}/api/requisitions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": requestId(), cookie: await m.cookie(MANAGER) }, body: JSON.stringify(CHAIRS) }), () => undefined);
    expect(res.status).toBe(201);
    const ack = (await res.json()) as { requisition_id: string };
    const read = await m.call("check_purchase_authority", { requisition_id: ack.requisition_id });
    expectOutput("check_purchase_authority", read.json?.result?.structuredContent);
    expect(read.json?.result?.structuredContent).toMatchObject({ outcome: "NEEDS_OWNER", dry_run: true });
    expect(read.json?.result?.structuredContent?.decision_digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const other = await m.call("check_purchase_authority", { requisition_id: ack.requisition_id }, { persona: OTHER_ORG });
    expect(other.json?.result?.isError).toBe(true);
    expect(other.json?.result?.structuredContent).toBeUndefined();
    const unknown = await m.call("check_purchase_authority", { requisition_id: "req_unknown_0001" });
    expect(unknown.json?.result?.isError).toBe(true);
  });

  it("dry-runs against the caller's own demo run: another run's history does not count", async () => {
    const m = mcpHarness();
    const RUN_A: Persona = { ...REQUESTER, demo_run: "run_a" };
    const RUN_B: Persona = { ...REQUESTER, demo_run: "run_b" };
    const TWO_FOUR = { items: [{ description: "Ergonomic office chairs", quantity: 8, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" };
    // The chairs are filed by keyword under office furniture: dry-run that category.
    const proposal = { amount: { amount_minor: 240000, currency: "USD" }, category: "office_furniture" };
    const before = { a: (await m.call("check_purchase_authority", proposal, { persona: RUN_A })).json?.result?.structuredContent, b: (await m.call("check_purchase_authority", proposal, { persona: RUN_B })).json?.result?.structuredContent };
    expect(before.a).toEqual({ ...before.b, decision_digest: before.a?.decision_digest });
    const res = await m.app.fetch(new Request(`${BUYER}/api/requisitions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": requestId(), cookie: await m.cookie(RUN_A) }, body: JSON.stringify(TWO_FOUR) }), () => undefined);
    expect(res.status).toBe(201);
    const a = (await m.call("check_purchase_authority", proposal, { persona: RUN_A })).json?.result?.structuredContent;
    const b = (await m.call("check_purchase_authority", proposal, { persona: RUN_B })).json?.result?.structuredContent;
    expectOutput("check_purchase_authority", a);
    expectOutput("check_purchase_authority", b);
    expect(a?.reason_codes).toContain("SPLIT_AGGREGATED");
    expect(b?.reason_codes).not.toContain("SPLIT_AGGREGATED");
    expect(b).toEqual({ ...before.b, decision_digest: b?.decision_digest });
    expect(a?.outcome).not.toBe(b?.outcome);
  });

  it("counts only the caller's run's kill switch (PR #33 run scoping)", async () => {
    const m = mcpHarness();
    const RUN_A: Persona = { ...REQUESTER, demo_run: "run_a" };
    const RUN_B: Persona = { ...REQUESTER, demo_run: "run_b" };
    const proposal = { amount: { amount_minor: 4500, currency: "USD" }, category: "general_supplies" };
    await m.d1
      .prepare("INSERT INTO payment_run_kill_switch (org_id, demo_run, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms, receipt_id) VALUES (?, ?, 1, ?, ?, 0, 0, 0, NULL)")
      .bind(REQUESTER.org_id, "run_a", new Date(T0).toISOString().replace(/\.\d{3}Z$/, "Z"), "usr_owner_synthetic")
      .run();
    const a = (await m.call("check_purchase_authority", proposal, { persona: RUN_A })).json?.result?.structuredContent;
    const b = (await m.call("check_purchase_authority", proposal, { persona: RUN_B })).json?.result?.structuredContent;
    expectOutput("check_purchase_authority", a);
    expect(a?.outcome).toBe("BLOCK");
    expect(a?.reason_codes).toContain("KILL_SWITCH_ACTIVE");
    expect(b?.outcome).toBe("APPROVE_WITHIN_LIMIT");
  });

  it("builds the same policy input as a real requisition (dry run and createRequisition cannot drift)", async () => {
    const inputs: PolicyInput[] = [];
    const m = mcpHarness({ engine: (engine): PolicyEngine => ({ policyVersion: engine.policyVersion, evaluate: (input) => (inputs.push(structuredClone(input)), engine.evaluate(input)) }) });
    const RUN: Persona = { ...REQUESTER, demo_run: "run_parity" };
    const CHAIRS_2400 = { items: [{ description: "Ergonomic office chairs", quantity: 8, requirements: ["lumbar support"] }], budget_cap: { amount_minor: 240000, currency: "USD" }, need_by: "2027-01-30" };
    const file = async () => {
      const res = await m.app.fetch(new Request(`${BUYER}/api/requisitions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": requestId(), cookie: await m.cookie(RUN) }, body: JSON.stringify(CHAIRS_2400) }), () => undefined);
      expect(res.status).toBe(201);
    };
    await file(); // some history in the run, so history and budget are not all zero
    inputs.length = 0;
    // The harness's Jev has no opinion, so the requisition is filed under "other".
    const dry = await m.call("check_purchase_authority", { amount: CHAIRS_2400.budget_cap, category: "office_furniture" }, { persona: RUN });
    expect(dry.json?.result?.isError).toBeUndefined();
    await file();
    expect(inputs).toHaveLength(2);
    const [fromDryRun, fromCreate] = inputs as [PolicyInput, PolicyInput];
    expect(fromCreate.history.related_request_ids).toHaveLength(1);
    expect(fromCreate.history.aggregated_amount.amount_minor).toBeGreaterThan(0);
    // Only the IDs differ: the dry run uses placeholders, since it records nothing.
    expect({ ...fromDryRun, request_id: "", requisition_id: "" }).toEqual({ ...fromCreate, request_id: "", requisition_id: "" });
  });

  it("reads a recorded decision only from the caller's demo run (another run gets not found)", async () => {
    const m = mcpHarness();
    const RUN_A: Persona = { ...MANAGER, demo_run: "run_a" };
    const res = await m.app.fetch(new Request(`${BUYER}/api/requisitions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": requestId(), cookie: await m.cookie(RUN_A) }, body: JSON.stringify(CHAIRS) }), () => undefined);
    expect(res.status).toBe(201);
    const { requisition_id } = (await res.json()) as { requisition_id: string };
    const same = await m.call("check_purchase_authority", { requisition_id }, { persona: { ...REQUESTER, demo_run: "run_a" } });
    expect(same.json?.result?.isError).toBeUndefined();
    expect(same.json?.result?.structuredContent).toMatchObject({ outcome: "NEEDS_OWNER" });
    for (const persona of [{ ...REQUESTER, demo_run: "run_b" }, REQUESTER]) {
      const other = await m.call("check_purchase_authority", { requisition_id }, { persona });
      expect(other.json?.result?.isError, persona.demo_run ?? "default").toBe(true);
      expect(other.json?.result?.structuredContent).toBeUndefined();
      expect(other.json?.result?.content?.[0]?.text).toBe("No decision for that requisition.");
    }
  });

  it("answers tool errors (isError) for bad arguments, unknown merchants, other currencies and no persona", async () => {
    const m = mcpHarness();
    const bad: Json[] = [
      { amount: { amount_minor: 4780.8, currency: "USD" }, category: "office_furniture" },
      { amount: { amount_minor: 100, currency: "usd" }, category: "office_furniture" },
      { amount: { amount_minor: 100, currency: "USD" }, category: "office_furniture", merchant_id: "spendwrit-supplier-\u0430" },
      { amount: { amount_minor: 100, currency: "USD" } },
      { requisition_id: "req_chairs_0001", amount: { amount_minor: 100, currency: "USD" }, category: "office_furniture" },
      { amount: { amount_minor: 100, currency: "USD" }, category: "office_furniture", approve: true }
    ];
    for (const args of bad) {
      const res = await m.call("check_purchase_authority", args);
      expect(res.status, JSON.stringify(args)).toBe(200);
      expect(res.json?.result?.isError, JSON.stringify(args)).toBe(true);
      expect(res.json?.result?.content?.[0]?.text).toMatch(/^Invalid arguments: /);
    }
    const unknownVendor = await m.call("check_purchase_authority", { ...PROPOSAL, merchant_id: "spendwrit-supplier-z" });
    expect(unknownVendor.json?.result?.content?.[0]?.text).toMatch(/not in the vendor registry/);
    const euro = await m.call("check_purchase_authority", { amount: { amount_minor: 100, currency: "EUR" }, category: "office_furniture" });
    expect(euro.json?.result?.content?.[0]?.text).toMatch(/Only USD/);
    const anonymous = await m.call("check_purchase_authority", PROPOSAL, { persona: null });
    expect(anonymous.json?.result).toMatchObject({ isError: true });
    expect(anonymous.json?.result?.content?.[0]?.text).toMatch(/persona session is required/);
    const tooLate = mcpHarness();
    const expired = await tooLate.post(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_purchase_authority", arguments: PROPOSAL } }),
      { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", cookie: await tooLate.cookie(MANAGER, -1) }
    );
    expect(expired.json?.result?.isError).toBe(true);
  });

  it("an unknown tool is a JSON-RPC error (-32602), not a tool result", async () => {
    const m = mcpHarness();
    const res = await m.call("create_requisition", { items: [] });
    expect(res.status).toBe(200);
    expect(res.json?.error?.code).toBe(-32602);
    expect(res.json?.result).toBeUndefined();
  });
});

describe("get_mandate", () => {
  const record = (overrides: Partial<MandateRecord> = {}): MandateRecord => ({
    mandate_id: "mdc_chairs_0001",
    kind: "closed",
    org_id: "org_juniper_bakery",
    demo_run: "default",
    revoked: false,
    consumed: false,
    summary: {
      iss: BUYER,
      iat: Math.floor(T0 / 1000) - 60,
      exp: Math.floor(T0 / 1000) + 1800,
      merchant_id: "spendwrit-supplier-a",
      request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
      amount: { amount_minor: 478080, currency: "USD" },
      line_items: [{ sku: "A-CHAIR-ERGO-220", quantity: 20, unit_amount: { amount_minor: 23904, currency: "USD" } }]
    },
    presentation_digest: "B".repeat(43),
    ...overrides
  });

  it("says plainly that mandates are not served yet on this deployment", async () => {
    const m = mcpHarness();
    const res = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" });
    expect(res.json?.result?.isError).toBe(true);
    expect(res.json?.result?.content?.[0]?.text).toMatch(/not served on this deployment yet/);
  });

  it("returns the claims summary and digest only, never the presentation, nonce, cnf or card", async () => {
    const leaky = { ...record(), presentation: "eyJ.a.b~c~", summary: { ...record().summary, nonce: "n".repeat(22), cnf: { jwk: {} }, card_ref: "ic_SYNTHETIC" } } as unknown as MandateRecord;
    const m = mcpHarness({ mandates: { available: true, get: async (id) => (id === "mdc_chairs_0001" ? leaky : null) } });
    const res = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" });
    const out = res.json?.result?.structuredContent;
    expectOutput("get_mandate", out);
    expect(out).toMatchObject({ mandate_id: "mdc_chairs_0001", kind: "closed", status: "active", presentation_digest: "B".repeat(43) });
    expect(JSON.stringify(res.json)).not.toMatch(/presentation"|nonce|cnf|card_ref|eyJ/);
    const other = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" }, { persona: OTHER_ORG });
    expect(other.json?.result?.isError).toBe(true);
    const missing = await m.call("get_mandate", { mandate_id: "mdo_flour_0001" });
    expect(missing.json?.result?.isError).toBe(true);
  });

  it("reads a mandate only from the caller's demo run", async () => {
    const m = mcpHarness({ mandates: { available: true, get: async () => record({ demo_run: "run_a" }) } });
    const same = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" }, { persona: { ...REQUESTER, demo_run: "run_a" } });
    expectOutput("get_mandate", same.json?.result?.structuredContent);
    for (const persona of [{ ...REQUESTER, demo_run: "run_b" }, REQUESTER]) {
      const other = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" }, { persona });
      expect(other.json?.result?.isError, persona.demo_run ?? "default").toBe(true);
      expect(other.json?.result?.content?.[0]?.text).toBe("No mandate mdc_chairs_0001 for this organisation.");
    }
  });

  it("reports revoked, consumed and expired", async () => {
    for (const [overrides, status] of [[{ revoked: true }, "revoked"], [{ consumed: true }, "consumed"], [{ summary: { ...record().summary, exp: Math.floor(T0 / 1000) - 1 } }, "expired"]] as const) {
      const m = mcpHarness({ mandates: { available: true, get: async () => record(overrides as Partial<MandateRecord>) } });
      const res = await m.call("get_mandate", { mandate_id: "mdc_chairs_0001" });
      expectOutput("get_mandate", res.json?.result?.structuredContent);
      expect(res.json?.result?.structuredContent?.status).toBe(status);
    }
  });
});

describe("verify_receipt", () => {
  async function source(tamper = false): Promise<ReceiptChainSource> {
    const keys = await makeKeys();
    const { exported } = await honestChain(4, keys);
    const chain = tamper ? exportChain({ issuer: BUYER, receipts: exported.receipts, exported_at: exported.exported_at, external_records: [] }) : exported;
    if (tamper) chain.receipts[1] = { ...chain.receipts[1]!, recorded_at: "2027-01-12T17:59:59Z" };
    return { available: true, load: async (persona) => (persona.org_id === "org_juniper_bakery" ? { chain, ...pins(keys) } : null) };
  }

  it("says plainly that the signed chain is not served yet on this deployment", async () => {
    const m = mcpHarness();
    const res = await m.call("verify_receipt", { receipt_id: "rcpt_approval_0001" });
    expect(res.json?.result?.isError).toBe(true);
    expect(res.json?.result?.content?.[0]?.text).toMatch(/not served on this deployment yet/);
  });

  it("verifies a real signed chain (hash, link, ES256) by receipt and by request", async () => {
    const m = mcpHarness({ receipts: await source() });
    const one = await m.call("verify_receipt", { receipt_id: "rcpt_synthetic_0002" });
    expectOutput("verify_receipt", one.json?.result?.structuredContent);
    expect(one.json?.result?.structuredContent).toMatchObject({ valid: true, receipt_ids: ["rcpt_synthetic_0002"], jwks_uri: `${BUYER}/.well-known/jwks.json` });
    const checks = one.json!.result!.structuredContent!.checks!;
    expect(checks.filter((c) => ["hash", "prev_link", "signature"].includes(c.check)).every((c) => c.result === "pass")).toBe(true);
    const all = await m.call("verify_receipt", { request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" });
    expectOutput("verify_receipt", all.json?.result?.structuredContent);
    expect(all.json?.result?.structuredContent?.receipt_ids).toHaveLength(4);
    const none = await m.call("verify_receipt", { receipt_id: "rcpt_unknown_0000" });
    expect(none.json?.result?.structuredContent).toMatchObject({ valid: false, receipt_ids: [] });
    const other = await m.call("verify_receipt", { receipt_id: "rcpt_synthetic_0002" }, { persona: OTHER_ORG });
    expect(other.json?.result?.isError).toBe(true);
  });

  it("names the first break of an edited chain", async () => {
    const m = mcpHarness({ receipts: await source(true) });
    const res = await m.call("verify_receipt", { receipt_id: "rcpt_synthetic_0003" });
    expectOutput("verify_receipt", res.json?.result?.structuredContent);
    expect(res.json?.result?.structuredContent).toMatchObject({ valid: false, first_break: "rcpt_synthetic_0001" });
    expect(res.json?.result?.content?.[1]?.text).toMatch(/first break at rcpt_synthetic_0001/);
  });

  it("mandate_binding: the receipt and the mandate it names must agree", async () => {
    const keys = await makeKeys();
    const writer = new ReceiptChainWriter("chn_synthetic_test", keys.authority);
    await writer.append(await draftFor(0, "mandate_issued", keys, { subject: { requisition_id: "req_chairs_0001", mandate_id: "mdc_chairs_0001" } }));
    const exported = exportChain({ issuer: BUYER, receipts: writer.receipts, exported_at: "2027-01-12T18:00:00Z", external_records: [] });
    const receipts: ReceiptChainSource = { available: true, load: async () => ({ chain: exported, ...pins(keys) }) };
    const bound = exported.receipts[0]!;
    const right: MandateRecord = { mandate_id: bound.subject.mandate_id!, kind: "closed", org_id: "org_juniper_bakery", demo_run: "default", revoked: false, consumed: true, approved_action_digest: bound.approved_action_digest!, presentation_digest: "B".repeat(43), summary: { iss: BUYER, iat: 1, exp: 2, merchant_id: "spendwrit-supplier-a", request_id: bound.request_id, ...(bound.amount ? { amount: bound.amount } : {}) } };
    const check = async (mandate: MandateRecord | null) => {
      const m = mcpHarness({ receipts, mandates: { available: true, get: async () => mandate } });
      const out = (await m.call("verify_receipt", { receipt_id: bound.receipt_id })).json?.result?.structuredContent;
      expectOutput("verify_receipt", out);
      return { valid: out?.valid, result: out?.checks?.find((c) => c.check === "mandate_binding")?.result };
    };
    expect(await check(right)).toEqual({ valid: true, result: "pass" });
    for (const wrong of [null, { ...right, demo_run: "run_b" }, { ...right, approved_action_digest: "C".repeat(43) }, { ...right, summary: { ...right.summary, request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a61" } }]) {
      expect(await check(wrong)).toEqual({ valid: false, result: "fail" });
    }
  });

  it("refuses both or neither of receipt_id and request_id", async () => {
    const m = mcpHarness({ receipts: await source() });
    for (const args of [{}, { receipt_id: "rcpt_synthetic_0002", request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" }, { receipt_id: "r1" }]) {
      expect((await m.call("verify_receipt", args)).json?.result?.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("argument validators match the contract's input schemas (no drift)", () => {
  const cases: Record<string, unknown[]> = {
    check_purchase_authority: [
      PROPOSAL,
      { requisition_id: "req_chairs_0001" },
      { requisition_id: "req_chairs_0001", merchant_id: "spendwrit-supplier-a" },
      { requisition_id: "req_chairs_0001", amount: { amount_minor: 1, currency: "USD" } },
      { requisition_id: "req_chairs_0001", amount: { amount_minor: 1, currency: "USD" }, category: "other" },
      { amount: { amount_minor: 1, currency: "USD" }, category: "other", requester_role: "solo_owner" },
      { amount: { amount_minor: 1, currency: "USD" }, category: "other", requester_role: "receiver" },
      { amount: { amount_minor: 1, currency: "JPY" }, category: "packaging" },
      { amount: { amount_minor: 1, currency: "XYZ" }, category: "packaging" },
      { amount: { amount_minor: -1, currency: "USD" }, category: "packaging" },
      { amount: { amount_minor: 9007199254740992, currency: "USD" }, category: "packaging" },
      { amount: { amount_minor: 1, currency: "USD", exponent: 2 }, category: "packaging" },
      { amount: { amount_minor: 1, currency: "USD" }, category: "cars" },
      { amount: { amount_minor: 1, currency: "USD" }, category: "other", merchant_id: "Supplier-A" },
      { amount: { amount_minor: 1, currency: "USD" }, category: "other", merchant_id: "" },
      { requisition_id: "REQ_1" },
      { requisition_id: 5 },
      { category: "other" },
      {},
      [],
      "req_chairs_0001",
      null
    ],
    get_mandate: [{ mandate_id: "mdc_chairs_0001" }, { mandate_id: "mdo_flour_0001" }, { mandate_id: "mdx_flour_0001" }, { mandate_id: "mdc_x" }, {}, { mandate_id: "mdc_chairs_0001", presentation: true }],
    verify_receipt: [{ receipt_id: "rcpt_approval_0001" }, { request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" }, { request_id: "3f2b9c4e-6d1a-1e8b-9a7c-1b2d3e4f5a60" }, { receipt_id: "rcpt_short" }, {}, { receipt_id: "rcpt_approval_0001", request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" }]
  };
  const validators: Record<string, (value: unknown) => { ok: boolean }> = { check_purchase_authority: validateCheckArgs, get_mandate: validateMandateArgs, verify_receipt: validateReceiptArgs };

  for (const [tool, inputs] of Object.entries(cases)) {
    it(tool, () => {
      for (const input of inputs) {
        expect(validators[tool]!(input).ok, `${tool} ${JSON.stringify(input)}`).toBe(contractInput[tool]!(input));
      }
    });
  }
});
