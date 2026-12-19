import { describe, expect, it } from "vitest";
import { createAjv, readJson } from "./helpers.js";

type Json = Record<string, unknown>;

const file = readJson("mcp/tools.json") as {
  protocolVersion: string;
  server: { stateless: boolean; endpoint: string };
  tools: { name: string; title: string; description: string; inputSchema: Json; outputSchema: Json; annotations: Json }[];
};

const samples: Record<string, { input: Json[]; output: Json }> = {
  check_purchase_authority: {
    input: [{ amount: { amount_minor: 478080, currency: "USD" }, category: "office_furniture", merchant_id: "spendwrit-supplier-a" }, { requisition_id: "req_chairs_0001" }],
    output: { outcome: "NEEDS_MANAGER", reason_codes: ["DOA_NEEDS_MANAGER"], required_approver_role: "manager", quotes_required: 3, step_up_required: false, policy_version: "policy-1.0.0", dry_run: true }
  },
  get_mandate: {
    input: [{ mandate_id: "mdc_chairs_0001" }],
    output: {
      mandate_id: "mdc_chairs_0001",
      kind: "closed",
      status: "active",
      summary: {
        iss: "https://spendwrit-buyer.pages.dev",
        iat: 1799775600,
        exp: 1799777400,
        merchant_id: "spendwrit-supplier-a",
        request_id: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
        amount: { amount_minor: 478080, currency: "USD" },
        line_items: [{ sku: "A-CHAIR-ERGO-220", quantity: 20, unit_amount: { amount_minor: 23904, currency: "USD" } }]
      },
      presentation_digest: "A".repeat(43)
    }
  },
  verify_receipt: {
    input: [{ receipt_id: "rcpt_approval_0001" }, { request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60" }],
    output: {
      valid: true,
      receipt_ids: ["rcpt_approval_0001"],
      checks: [{ receipt_id: "rcpt_approval_0001", check: "hash", result: "pass" }],
      head_hash: "A".repeat(43),
      jwks_uri: "https://spendwrit-buyer.pages.dev/.well-known/jwks.json"
    }
  }
};

describe("mcp/tools.json", () => {
  it("pins MCP 2026-07-28, stateless", () => {
    expect(file.protocolVersion).toBe("2026-07-28");
    expect(file.server.stateless).toBe(true);
    expect(file.server.endpoint).toBe("/mcp");
  });

  it("defines exactly the three read-only tools", () => {
    expect(file.tools.map((tool) => tool.name)).toEqual(["check_purchase_authority", "get_mandate", "verify_receipt"]);
    for (const tool of file.tools) {
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema.type).toBe("object");
      expect(tool.description.length).toBeGreaterThan(40);
    }
  });

  it("input schemas $ref only contract $ids (single source) and compile under ajv strict", () => {
    const ajv = createAjv();
    for (const tool of file.tools) {
      const refs = [...JSON.stringify(tool.inputSchema).matchAll(/"\$ref":"([^"]+)"/g)].map((match) => match[1] ?? "");
      for (const ref of refs) {
        expect(ref, tool.name).toMatch(/^https:\/\/spendwrit\.dev\/contracts\/v1\/[a-z-]+\.json(#\/\$defs\/[a-z_0-9]+)?$/);
      }
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain('"pattern"');
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
    }
  });

  it("get_mandate never returns a replayable presentation, and dry_run is always true", () => {
    const ajv = createAjv();
    const getMandate = file.tools.find((entry) => entry.name === "get_mandate");
    const text = JSON.stringify(getMandate?.outputSchema);
    expect(text).not.toContain("closed-mandate-claims.json");
    expect(text).not.toContain("open-mandate.json");
    expect(text).not.toMatch(/"(presentation|nonce|cnf|card_ref)"/);
    const output = ajv.compile(getMandate?.outputSchema as Json);
    const sample = samples.get_mandate?.output as Json;
    expect(output({ ...sample, presentation: "a.b.c~d.e.f" })).toBe(false);
    expect(output({ ...sample, summary: { ...(sample.summary as Json), nonce: "x".repeat(22) } })).toBe(false);
    const check = file.tools.find((entry) => entry.name === "check_purchase_authority");
    const checkOutput = ajv.compile(check?.outputSchema as Json);
    expect(checkOutput({ ...samples.check_purchase_authority?.output, dry_run: false })).toBe(false);
  });

  it("check_purchase_authority rejects a lowercase currency and a confusable merchant ID", () => {
    const ajv = createAjv();
    const tool = file.tools.find((entry) => entry.name === "check_purchase_authority");
    const input = ajv.compile(tool?.inputSchema as Json);
    expect(input({ amount: { amount_minor: 100, currency: "usd" }, category: "office_furniture" })).toBe(false);
    expect(input({ amount: { amount_minor: 100, currency: "XYZ" }, category: "office_furniture" })).toBe(false);
    expect(input({ amount: { amount_minor: 100, currency: "USD" }, category: "office_furniture", merchant_id: "spendwrit-supplier-\u0430" })).toBe(false);
  });

  it("output schemas resolve their contract $refs and accept sample results", () => {
    const ajv = createAjv();
    for (const tool of file.tools) {
      const output = ajv.compile(tool.outputSchema);
      const input = ajv.compile(tool.inputSchema);
      const sample = samples[tool.name];
      expect(sample, tool.name).toBeDefined();
      for (const args of sample?.input ?? []) {
        expect(input(args), `${tool.name} input ${JSON.stringify(args)}`).toBe(true);
      }
      expect(output(sample?.output), `${tool.name} output ${JSON.stringify(output.errors)}`).toBe(true);
    }
  });

  it("check_purchase_authority rejects a float amount", () => {
    const ajv = createAjv();
    const tool = file.tools.find((entry) => entry.name === "check_purchase_authority");
    const input = ajv.compile(tool?.inputSchema as Json);
    expect(input({ amount: { amount_minor: 4780.8, currency: "USD" }, category: "office_furniture" })).toBe(false);
  });
});
