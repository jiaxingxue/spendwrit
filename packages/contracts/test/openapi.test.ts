import { describe, expect, it } from "vitest";
import { createAjv, readJson, walkJson } from "./helpers.js";
import { WRITE_METHODS, deref, doc, operations, resolveRef, toIdRefs, type Json } from "./openapi-helpers.js";

describe("openapi/authority.yaml", () => {
  it("is OpenAPI 3.1 with the 2020-12 dialect", () => {
    expect(String(doc.openapi)).toMatch(/^3\.1\.\d+$/);
    expect(doc.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  it("every $ref resolves", () => {
    const broken: string[] = [];
    walkJson(doc, (value, path) => {
      if (path[path.length - 1] === "$ref" && typeof value === "string" && resolveRef(value) === undefined) {
        broken.push(value);
      }
    });
    expect(broken).toEqual([]);
  });

  it("covers the authority endpoints", () => {
    const ids = operations().map(({ op }) => op.operationId);
    expect(ids).toEqual(
      expect.arrayContaining(["createRequisition", "requestQuotes", "getRequestStatus", "getDecision", "listApprovals", "decideApproval", "getKillSwitch", "setKillSwitch", "getReceipt", "exportChain", "getJwks"])
    );
    expect(new Set(ids).size).toBe(ids.length);
    for (const { path } of operations()) {
      expect(path.startsWith("/api/") || path === "/.well-known/jwks.json", path).toBe(true);
    }
  });

  it("every write requires an Idempotency-Key header equal to the request ID and returns a WriteAck bound to it", () => {
    const writes = operations().filter(({ method }) => WRITE_METHODS.has(method));
    expect(writes.length).toBeGreaterThanOrEqual(4);
    for (const { path, method, op } of writes) {
      const params = ((op.parameters as unknown[]) ?? []).map((param) => deref<Json>(param));
      const key = params.find((param) => param.name === "Idempotency-Key" && param.in === "header");
      expect(key, `${method} ${path}`).toBeDefined();
      expect(key?.required).toBe(true);
      expect((key?.schema as Json).$ref).toBe("../schemas/common.json#/$defs/request_id");
      const responses = op.responses as Json;
      const success = Object.entries(responses).filter(([status]) => status.startsWith("2"));
      expect(success.length).toBeGreaterThan(0);
      for (const [, response] of success) {
        const schema = (deref<Json>(response).content as Json)["application/json"] as Json;
        expect((schema.schema as Json).$ref, `${method} ${path}`).toBe("../schemas/write-ack.json");
      }
      expect(String(op.description)).toMatch(/never resend/i);
    }
  });

  it("documents that a timeout after a write means: call status, never resend", () => {
    const description = String((doc.info as Json).description);
    expect(description).toMatch(/outcome is\s+unknown/);
    expect(description).toMatch(/never resends the write/);
    expect(description).toContain("GET /api/requests/{request_id}/status");
  });

  it("component and inline schemas compile under ajv strict with the contract schemas", () => {
    const ajv = createAjv();
    const schemas = (doc.components as Json).schemas as Json;
    for (const [name, schema] of Object.entries(schemas)) {
      expect(() => ajv.compile(toIdRefs(schema) as Json), name).not.toThrow();
    }
  });

  it("CreateRequisitionBody accepts the site action's example arguments", () => {
    const ajv = createAjv();
    const body = ajv.compile(toIdRefs(((doc.components as Json).schemas as Json).CreateRequisitionBody) as Json);
    const actions = readJson("site-actions/buyer-actions.json") as { definitions: { register: { name: string }; example_arguments: unknown }[] };
    const create = actions.definitions.find((definition) => definition.register.name === "create_requisition");
    expect(body(create?.example_arguments)).toBe(true);
  });
});
