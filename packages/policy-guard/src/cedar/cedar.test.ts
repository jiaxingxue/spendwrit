import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { JUNIPER_BAKERY_POLICY } from "../config.js";
import { RULE_CASES } from "../rule-cases.js";
import { arbPolicyInput, GOLDEN_INPUTS } from "../test-support.js";
import { CEDAR_POLICY_IDS, CEDAR_SCHEMA, renderCedarPolicies, CEDAR_POLICIES } from "./policies.js";
import { buildCedarRequest, type CedarRequest } from "./request.js";
import { evaluateCedarTs } from "./ts-evaluator.js";
import { cedarWasm, cedarWasmAuthorizer } from "./wasm-node.js";

const fromPackage = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");

describe("Cedar policy files", () => {
  it("cedar/policies.cedar and cedar/schema.cedarschema match the TypeScript source", () => {
    expect(fromPackage("cedar/policies.cedar")).toBe(renderCedarPolicies());
    expect(fromPackage("cedar/schema.cedarschema")).toBe(CEDAR_SCHEMA);
  });

  it("the policy set validates against the schema in strict mode", () => {
    const answer = cedarWasm.validate({ validationSettings: { mode: "strict" }, schema: CEDAR_SCHEMA, policies: { staticPolicies: { ...CEDAR_POLICIES } } });
    expect(answer.type).toBe("success");
    if (answer.type === "success") {
      expect(answer.validationErrors).toEqual([]);
      expect(answer.validationWarnings).toEqual([]);
    }
  });

  it("every request the engine builds conforms to the schema (Cedar request validation)", () => {
    for (const input of [...Object.values(GOLDEN_INPUTS), ...RULE_CASES.map((c) => c.input)]) {
      const request = buildCedarRequest(input, JUNIPER_BAKERY_POLICY);
      const answer = cedarWasm.isAuthorized({ ...request, context: request.context as never, entities: request.entities as never, schema: CEDAR_SCHEMA, validateRequest: true, policies: { staticPolicies: { ...CEDAR_POLICIES } } });
      expect(answer.type, JSON.stringify(answer)).toBe("success");
    }
  });
});

describe("TypeScript fallback agrees with Cedar (Cedar as oracle)", () => {
  const agree = (request: CedarRequest) => {
    expect(evaluateCedarTs(request)).toEqual(cedarWasmAuthorizer.authorize(request));
  };

  it("on the golden fixtures", () => {
    for (const input of Object.values(GOLDEN_INPUTS)) {
      agree(buildCedarRequest(input, JUNIPER_BAKERY_POLICY));
    }
  });

  it.each(RULE_CASES.map((c) => [`${c.rule}: ${c.name}`, c.input] as const))("on rule case %s", (_label, input) => {
    agree(buildCedarRequest(input, JUNIPER_BAKERY_POLICY));
  });

  it("on 2,000 generated inputs", () => {
    fc.assert(
      fc.property(arbPolicyInput, (input) => {
        agree(buildCedarRequest(input, JUNIPER_BAKERY_POLICY));
      }),
      { numRuns: 2000, seed: 20261219 }
    );
  });

  it("on a different action (nothing permits it)", () => {
    const request = buildCedarRequest(GOLDEN_INPUTS.chairsAward, JUNIPER_BAKERY_POLICY);
    agree({ ...request, action: { type: "SpendWrit::Action", id: "other" } });
    agree({ ...request, action: { type: "SpendWrit::Action", id: "other" }, context: { ...request.context, kill_switch_active: true } });
  });

  it("every policy determines at least one decision across the rule cases", () => {
    const seen = new Set<string>();
    for (const c of RULE_CASES) {
      for (const id of cedarWasmAuthorizer.authorize(buildCedarRequest(c.input, JUNIPER_BAKERY_POLICY)).reasons) {
        seen.add(id);
      }
    }
    expect([...seen].sort()).toEqual([...CEDAR_POLICY_IDS].sort());
  });
});

describe("fail closed", () => {
  it("a missing entity is an error in both evaluators, never an allow", () => {
    const request = buildCedarRequest(GOLDEN_INPUTS.chairsAward, JUNIPER_BAKERY_POLICY);
    const broken = { ...request, entities: request.entities.filter((e) => e.uid.type !== "SpendWrit::Org") };
    expect(() => cedarWasmAuthorizer.authorize(broken)).toThrow(/cedar/);
    expect(() => evaluateCedarTs(broken)).toThrow(/cedar-ts/);
  });
});
