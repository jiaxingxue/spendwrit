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
    output: { mandate_id: "mdo_flour_weekly_01", kind: "open", status: "active", mandate: readJson("fixtures/valid/open-mandate/flour-weekly.json") as Json }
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

  it("input schemas are self-contained and compile under ajv strict", () => {
    const ajv = createAjv();
    for (const tool of file.tools) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain("$ref");
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
    }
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
