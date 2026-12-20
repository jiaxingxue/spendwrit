import { describe, expect, it } from "vitest";
import { createAjv, readJson } from "./helpers.js";
import { WRITE_METHODS, deref, doc, operations, type Json } from "./openapi-helpers.js";

interface Definition {
  register: { name: string; description: string; effect: string; timeoutMs: number; inputSchema: Json };
  destination: { method: string; path: string; same_origin: boolean; operation_id: string };
  request_id?: { source: string; header: string; shown_in_dialog: boolean };
  example_arguments: Json;
}

const file = readJson("site-actions/buyer-actions.json") as {
  actions: { version: number; module: string; agentTools: unknown[]; effects: Record<string, string[]> };
  definitions: Definition[];
};

/** Keywords the skill runtime accepts in inputSchema (references/site_actions.md "Register actions"). */
const ALLOWED_KEYWORDS = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "format", "title", "description", "default"]);
const REGISTER_FIELDS = new Set(["name", "description", "inputSchema", "effect", "availability", "timeoutMs", "slyData"]);

function checkRuntimeSchema(schema: Json, where: string, depth: number, problems: string[]): void {
  if (depth > 8) {
    problems.push(`${where}: deeper than 8`);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (!ALLOWED_KEYWORDS.has(key) && !key.startsWith("x-")) {
      problems.push(`${where}: keyword ${key} not allowed by the runtime`);
    }
    if (key === "additionalProperties" && value !== false) {
      problems.push(`${where}: additionalProperties must be false`);
    }
    if (key === "format" && value !== "date" && value !== "email") {
      problems.push(`${where}: format ${String(value)} not allowed`);
    }
  }
  if (schema.type === "object" && schema.additionalProperties !== false) {
    problems.push(`${where}: object without additionalProperties false`);
  }
  for (const [name, child] of Object.entries((schema.properties as Record<string, Json> | undefined) ?? {})) {
    checkRuntimeSchema(child, `${where}.${name}`, depth + 1, problems);
  }
  if (schema.items !== undefined) {
    checkRuntimeSchema(schema.items as Json, `${where}[]`, depth + 1, problems);
  }
}

describe("site-actions/buyer-actions.json", () => {
  it("holds the manifest actions block the reference runtime reads: agentTools as strings, effects grouped", () => {
    expect(file.actions.version).toBe(1);
    expect(file.actions.module).toBe("./site-actions.js");
    expect(file.actions.agentTools).toEqual(["create_requisition", "request_quotes", "get_request_status", "get_decision"]);
    expect(file.actions.agentTools.every((name) => typeof name === "string")).toBe(true);
    expect(file.actions.effects).toEqual({ read: ["get_request_status", "get_decision"], write: ["create_requisition", "request_quotes"] });
  });

  it("defines each action once, with the effect the actions block states", () => {
    const names = file.definitions.map((definition) => definition.register.name);
    expect(names).toEqual(file.actions.agentTools);
    for (const definition of file.definitions) {
      const { name, effect } = definition.register;
      expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/);
      expect(file.actions.effects[effect], name).toContain(name);
      expect(Object.keys(definition.register).every((key) => REGISTER_FIELDS.has(key)), name).toBe(true);
      expect(definition.register.description.length).toBeGreaterThan(40);
    }
  });

  it("uses only inputSchema keywords the runtime accepts", () => {
    const problems: string[] = [];
    for (const definition of file.definitions) {
      checkRuntimeSchema(definition.register.inputSchema, definition.register.name, 1, problems);
    }
    expect(problems).toEqual([]);
  });

  it("example arguments validate against each inputSchema", () => {
    const ajv = createAjv();
    for (const definition of file.definitions) {
      const validate = ajv.compile(definition.register.inputSchema);
      expect(validate(definition.example_arguments), definition.register.name).toBe(true);
    }
  });

  it("every destination is a same-origin authority operation with a matching method", () => {
    const ops = operations();
    for (const definition of file.definitions) {
      const { method, path, same_origin, operation_id } = definition.destination;
      expect(same_origin).toBe(true);
      expect(path.startsWith("/api/")).toBe(true);
      const op = ops.find((entry) => entry.path === path && entry.method === method.toLowerCase());
      expect(op, `${method} ${path}`).toBeDefined();
      expect(op?.op.operationId).toBe(operation_id);
      const isWrite = WRITE_METHODS.has(method.toLowerCase());
      expect(isWrite).toBe(definition.register.effect === "write");
      if (isWrite) {
        expect(definition.request_id?.source).toBe("browser");
        expect(definition.request_id?.header).toBe("Idempotency-Key");
        expect(definition.request_id?.shown_in_dialog).toBe(true);
        const params = ((op?.op.parameters as unknown[]) ?? []).map((param) => deref<Json>(param));
        expect(params.some((param) => param.name === "Idempotency-Key" && param.required === true)).toBe(true);
      }
    }
    expect(doc.paths).toBeDefined();
  });

  it("descriptions name other actions only by their runtime tool name website_<action>", () => {
    const names = file.definitions.map((definition) => definition.register.name);
    for (const definition of file.definitions) {
      const text = JSON.stringify(definition.register);
      for (const match of text.matchAll(/website_([a-z_]+)/g)) {
        expect(names, `${definition.register.name} mentions ${match[0]}`).toContain(match[1]);
      }
      for (const name of names.filter((other) => other !== definition.register.name)) {
        expect(definition.register.description.replace(/website_[a-z_]+/g, ""), `${definition.register.name} names ${name} without the website_ prefix`).not.toContain(name);
      }
    }
  });

  it("never tells the model to resend a write", () => {
    for (const definition of file.definitions.filter((entry) => entry.register.effect === "write")) {
      expect(definition.register.description).toMatch(/do not call it again/i);
      expect(definition.register.description).toMatch(/website_get_request_status/);
    }
  });
});
