import { describe, expect, it } from "vitest";
import { PART_SCHEMAS, type MustRejectCase, type MustRejectPart } from "../fixtures/must-reject.js";
import { REASON_CODE_CATALOGUE } from "../src/reason-codes.js";
import { describeErrors, readJson, validatorFor } from "./helpers.js";

const doc = readJson("fixtures/must-reject/mandates.json") as { synthetic: boolean; frozen: string; cases: MustRejectCase[] };
const parts = (entry: MustRejectCase): MustRejectPart[] => (["mandate", "checkout", "complete_request"] as const).filter((part) => entry.input[part] !== undefined);

/** The F2 list the design and the task require, by expected reason code. */
const REQUIRED_KINDS = [
  "MANDATE_FLOAT_AMOUNT",
  "MANDATE_MERCHANT_ID_EMPTY",
  "MANDATE_CHECKOUT_UNBOUND",
  "MANDATE_CALLER_SUPPLIED_TOTALS",
  "MANDATE_NONCE_REPLAYED",
  "MANDATE_MERCHANT_MISMATCH",
  "MANDATE_AMOUNT_EXPONENT_ERROR",
  "MANDATE_EXPIRED",
  "MANDATE_LIFETIME_TOO_LONG",
  "MANDATE_CURRENCY_MISMATCH",
  "MANDATE_LINE_ITEMS_MISMATCH",
  "MANDATE_KEY_BINDING_MISSING",
  "MANDATE_ALG_NOT_ALLOWED",
  "MANDATE_KB_NONCE_MISMATCH"
];

describe("F2 must-reject file (fixtures/must-reject/mandates.json)", () => {
  it("is synthetic, frozen, and covers every required case", () => {
    expect(doc.synthetic).toBe(true);
    expect(doc.frozen).toBe("2026-12-19");
    const codes = new Set<string>(doc.cases.map((entry) => entry.expected_reason_code));
    expect(REQUIRED_KINDS.filter((code) => !codes.has(code))).toEqual([]);
  });

  it("every case is well-formed", () => {
    const ids = doc.cases.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of doc.cases) {
      expect(entry.id).toMatch(/^F2-[0-9]{2}-[a-z0-9-]+$/);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(parts(entry).length, entry.id).toBeGreaterThan(0);
      expect(Number.isInteger(entry.input.context.now)).toBe(true);
      expect(Array.isArray(entry.input.context.consumed_nonces)).toBe(true);
      const catalogued = REASON_CODE_CATALOGUE.find((code) => code.code === entry.expected_reason_code);
      expect(catalogued?.kind, entry.id).toBe("mandate");
      expect(["schema", "mandates-library"]).toContain(entry.detected_by);
      if (entry.detected_by === "schema") {
        expect(entry.schema_target, entry.id).toBeDefined();
      }
    }
  });

  const schemaCases = doc.cases.filter((entry) => entry.detected_by === "schema");
  const libraryCases = doc.cases.filter((entry) => entry.detected_by === "mandates-library");

  it.each(schemaCases.map((entry) => [entry.id, entry] as const))("%s is rejected by the schemas alone", (_id, entry) => {
    const target = entry.schema_target as NonNullable<MustRejectCase["schema_target"]>;
    expect(target.schema).toBe(PART_SCHEMAS[target.part]);
    const validate = validatorFor(target.schema);
    expect(validate(entry.input[target.part])).toBe(false);
  });

  it.each(libraryCases.map((entry) => [entry.id, entry] as const))("%s passes the schemas, so only the mandates library can reject it", (_id, entry) => {
    for (const part of parts(entry)) {
      const validate = validatorFor(PART_SCHEMAS[part]);
      expect(validate(entry.input[part]), `${entry.id} ${part}: ${describeErrors(validate.errors)}`).toBe(true);
    }
  });

  it("lists which cases need the mandates library (WS2)", () => {
    expect(libraryCases.map((entry) => entry.id)).toEqual([
      "F2-03-unbound-checkout",
      "F2-05-replayed-nonce",
      "F2-07-look-alike-merchant-extra-char",
      "F2-08-jpy-x100-exponent",
      "F2-09-expired",
      "F2-10-lifetime-over-30-minutes",
      "F2-11-wrong-currency",
      "F2-12-line-item-mismatch",
      "F2-17-kb-nonce-mismatch"
    ]);
    expect(schemaCases.map((entry) => entry.id)).toEqual([
      "F2-01-float-amount",
      "F2-02-empty-merchant-id",
      "F2-04-caller-supplied-totals",
      "F2-06-look-alike-merchant-confusable",
      "F2-13-missing-key-binding-cnf",
      "F2-14-missing-key-binding-jwt",
      "F2-15-alg-none",
      "F2-16-alg-hs256-public-key-as-secret"
    ]);
  });
});
