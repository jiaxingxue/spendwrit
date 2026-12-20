/**
 * Coverage by reason code (in place of `vitest --coverage`, which would add a dependency):
 * every code the engine can emit is produced by at least one rule case, every WS1 policy code in
 * the catalogue is one the engine emits, and the engine emits nothing outside that set.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { REASON_CODE_CATALOGUE, type ReasonCode } from "@spendwrit/contracts";
import { CEDAR_POLICY_CODES } from "./cedar/policies.js";
import { RULE_ORDER } from "./engine.js";
import { RULE_CASES } from "./rule-cases.js";
import { arbPolicyInput, engineWith } from "./test-support.js";

describe("coverage by reason code", () => {
  it("every emittable code is produced by a rule case", async () => {
    const engine = engineWith();
    const seen = new Set<ReasonCode>();
    for (const c of RULE_CASES) {
      for (const code of (await engine.evaluate(c.input)).reason_codes) {
        seen.add(code);
      }
    }
    expect([...RULE_ORDER].filter((code) => !seen.has(code))).toEqual([]);
  });

  it("every WS1 policy and vendor code in the catalogue is emittable", () => {
    const ws1 = REASON_CODE_CATALOGUE.filter((e) => e.owner === "WS1").map((e) => e.code);
    expect(ws1.filter((code) => !RULE_ORDER.includes(code))).toEqual([]);
  });

  it("every Cedar policy maps to an emittable code (or none)", () => {
    for (const code of Object.values(CEDAR_POLICY_CODES)) {
      if (code !== null) {
        expect(RULE_ORDER).toContain(code);
      }
    }
  });

  it("the engine never emits a code outside the rule table", async () => {
    const engine = engineWith();
    await fc.assert(
      fc.asyncProperty(arbPolicyInput, async (input) => {
        for (const code of (await engine.evaluate(input)).reason_codes) {
          expect(RULE_ORDER).toContain(code);
        }
      }),
      { numRuns: 500 }
    );
  });
});
