import { describe, expect, it } from "vitest";
import { cedarWasmAuthorizer } from "./cedar/wasm-node.js";
import { tsCedarAuthorizer } from "./cedar/ts-evaluator.js";
import { RULE_CASES } from "./rule-cases.js";
import { evaluateValid } from "./test-support.js";

describe.each([tsCedarAuthorizer, cedarWasmAuthorizer])("rules with $name", (authorizer) => {
  it.each(RULE_CASES.map((c) => [`${c.rule}: ${c.name}`, c] as const))("%s", async (_label, c) => {
    const outcome = await evaluateValid(c.input, authorizer);
    expect(outcome.reason_codes).toEqual(c.codes);
    expect(outcome.outcome).toBe(c.outcome);
    expect(outcome.rules_outcome).toBe(c.outcome);
    expect(outcome.jev_outcome).toBeUndefined();
    if (c.step_up !== undefined) {
      expect(outcome.step_up_required).toBe(c.step_up);
    }
    if (c.quotes_required !== undefined) {
      expect(outcome.quotes_required).toBe(c.quotes_required);
    }
    expect(outcome.linked_request_ids).toEqual(c.linked);
  });
});

describe("every rule has a positive and a negative case", () => {
  const rules = [...new Set(RULE_CASES.map((c) => c.rule))];
  it.each(rules)("%s", (rule) => {
    const cases = RULE_CASES.filter((c) => c.rule === rule);
    const outcomes = new Set(cases.map((c) => c.outcome));
    expect(cases.length).toBeGreaterThanOrEqual(2);
    expect(outcomes.size).toBeGreaterThanOrEqual(2);
  });
});
