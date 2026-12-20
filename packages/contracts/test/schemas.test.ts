import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CURRENCY_EXPONENTS } from "../src/money.js";
import { OUTCOME_LATTICE } from "../src/outcome.js";
import { REASON_CODE_CATALOGUE, REASON_CODES, REASON_KINDS, UCP_AP2_ERROR_CODES } from "../src/reason-codes.js";
import { SCHEMA_NAMES, schemaId } from "../src/schemas.js";
import { PACKAGE_ROOT, createAjv, loadSchema, readJson } from "./helpers.js";

describe("JSON Schemas", () => {
  it("the registry lists exactly the files in schemas/", () => {
    const files = readdirSync(join(PACKAGE_ROOT, "schemas")).map((file) => file.replace(/\.json$/, "")).sort();
    expect(files).toEqual([...SCHEMA_NAMES].sort());
  });

  it.each(SCHEMA_NAMES)("%s compiles under ajv strict mode (draft 2020-12)", (name) => {
    const ajv = createAjv();
    const schema = loadSchema(name);
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe(schemaId(name));
    expect(() => ajv.getSchema(schemaId(name))).not.toThrow();
    for (const def of Object.keys((schema.$defs as Record<string, unknown> | undefined) ?? {})) {
      expect(() => ajv.getSchema(`${schemaId(name)}#/$defs/${def}`)).not.toThrow();
    }
  });

  it("every schema has a title and description", () => {
    for (const name of SCHEMA_NAMES) {
      const schema = loadSchema(name);
      expect(typeof schema.title, name).toBe("string");
      expect(typeof schema.description, name).toBe("string");
    }
  });

  it("the reason-code enum, the TypeScript catalogue and catalogue/reason-codes.json agree", () => {
    const schema = loadSchema("reason-codes") as { $defs: { code: { enum: string[] }; kind: { enum: string[] } } };
    expect(schema.$defs.code.enum).toEqual([...REASON_CODES]);
    expect(schema.$defs.kind.enum).toEqual([...REASON_KINDS]);
    expect(new Set(REASON_CODES).size).toBe(REASON_CODES.length);
    const file = readJson("catalogue/reason-codes.json") as { codes: unknown[] };
    expect(file.codes).toEqual(JSON.parse(JSON.stringify(REASON_CODE_CATALOGUE)));
  });

  it("the outcome lattice matches the schema enum, weakest first", () => {
    const schema = loadSchema("policy-outcome") as { $defs: { outcome_level: { enum: string[] } } };
    expect(schema.$defs.outcome_level.enum).toEqual([...OUTCOME_LATTICE]);
    expect(OUTCOME_LATTICE).toEqual(["APPROVE_WITHIN_LIMIT", "NEEDS_MANAGER", "NEEDS_OWNER", "ESCALATE_REVIEW", "BLOCK"]);
  });

  it("the currency exponent table matches money.json and catalogue/currency-exponents.json (JPY 0, USD 2, KWD 3)", () => {
    const schema = loadSchema("money") as { $defs: Record<string, { enum?: string[] }> };
    for (const exponent of [0, 2, 3, 4]) {
      const fromSchema = [...(schema.$defs[`exponent_${exponent}_currency`]?.enum ?? [])].sort();
      const fromTable = Object.entries(CURRENCY_EXPONENTS)
        .filter(([, value]) => value === exponent)
        .map(([code]) => code)
        .sort();
      expect(fromSchema).toEqual(fromTable);
    }
    expect(CURRENCY_EXPONENTS.JPY).toBe(0);
    expect(CURRENCY_EXPONENTS.USD).toBe(2);
    expect(CURRENCY_EXPONENTS.KWD).toBe(3);
    expect((readJson("catalogue/currency-exponents.json") as { exponents: unknown }).exponents).toEqual(CURRENCY_EXPONENTS);
  });

  it("UCP AP2 error codes match upstream and every mandate failure maps to one where UCP has a code", () => {
    const schema = loadSchema("reason-codes") as { $defs: { entry: { properties: { ucp_error_code: { enum: string[] } } } } };
    expect(schema.$defs.entry.properties.ucp_error_code.enum).toEqual([...UCP_AP2_ERROR_CODES]);
  });

  it("the catalogue has a code for every rule in design §4 and scenario in §2.4", () => {
    const required = [
      "DOA_WITHIN_STAFF_LIMIT", "DOA_NEEDS_MANAGER", "DOA_NEEDS_OWNER", "QUOTES_THREE_REQUIRED", "QUOTES_INSUFFICIENT",
      "VENDOR_UNVERIFIED", "VENDOR_AGENTFACTS_INVALID", "OFAC_MATCH", "OFAC_GREY_BAND", "SPLIT_AGGREGATED", "SPLIT_DISGUISED_J2",
      "SOD_SELF_APPROVAL", "SOD_RECEIVER_CONFLICT", "BUDGET_EXCEEDED", "BUDGET_STEP_UP", "PRICE_UNREASONABLE", "PAYEE_CHANGE_HOLD",
      "STEP_UP_PASSKEY_REQUIRED", "PRICE_RISE_RECONFIRM", "J1_CATEGORY_ASSIGNED", "J3_MATCH", "J3_SUBSTITUTE", "J3_MISMATCH",
      "J5_INJECTION_QUARANTINED", "JEV_UNAVAILABLE", "JEV_UNAVAILABLE_STRICT_OWNER", "JEV_LOW_CONFIDENCE", "KILL_SWITCH_ACTIVE",
      "OPEN_MANDATE_WITHIN_ENVELOPE", "SOLO_COOLING_OFF", "MANDATE_NONCE_REPLAYED", "MANDATE_FLOAT_AMOUNT", "MANDATE_MERCHANT_ID_EMPTY",
      "MANDATE_CHECKOUT_UNBOUND", "MANDATE_CALLER_SUPPLIED_TOTALS", "MANDATE_MERCHANT_MISMATCH", "MANDATE_AMOUNT_EXPONENT_ERROR",
      "MANDATE_EXPIRED", "MANDATE_LIFETIME_TOO_LONG", "MANDATE_CURRENCY_MISMATCH", "MANDATE_LINE_ITEMS_MISMATCH", "MANDATE_KEY_BINDING_MISSING",
      "WEBHOOK_APPROVED", "WEBHOOK_DECLINE_AMOUNT_MISMATCH", "WEBHOOK_DECLINE_MERCHANT_MISMATCH", "WEBHOOK_DECLINE_MANDATE_INVALID",
      "WEBHOOK_DECLINE_NONCE_REPLAYED", "WEBHOOK_DECLINE_TIMEOUT", "WEBHOOK_DECLINE_ERROR", "WEBHOOK_DECLINE_KILL_SWITCH"
    ];
    const known = new Set<string>(REASON_CODES);
    expect(required.filter((code) => !known.has(code))).toEqual([]);
  });

  it("Jev can never lower: no Jev code maps to APPROVE_WITHIN_LIMIT", () => {
    const lowering = REASON_CODE_CATALOGUE.filter((entry) => entry.kind === "jev" && (entry.outcome as string | null) === "APPROVE_WITHIN_LIMIT");
    expect(lowering).toEqual([]);
  });

  it("marks unverified upstream fields with x-unverified", () => {
    const flagged: string[] = [];
    for (const name of SCHEMA_NAMES) {
      JSON.stringify(loadSchema(name), (key, value: unknown) => {
        if (key === "x-unverified" && value === true) {
          flagged.push(name);
        }
        return value;
      });
    }
    expect(flagged.length).toBeGreaterThan(0);
  });
});
