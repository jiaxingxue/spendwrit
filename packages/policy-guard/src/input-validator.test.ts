import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PolicyInput } from "@spendwrit/contracts";
import { describe, expect, it } from "vitest";
import { cedarWasmAuthorizer } from "./cedar/wasm-node.js";
import { PolicyInputError } from "./errors.js";
import { validatePolicyInput } from "./generated/policy-input-validator.js";
import { generatePolicyInputValidatorSource } from "./input-validator-codegen.js";
import { awardInput, engineWith, GOLDEN_INPUTS, precheckInput } from "./test-support.js";

const GENERATED = fileURLToPath(new URL("./generated/policy-input-validator.js", import.meta.url));
const WRITE = process.env.SPENDWRIT_WRITE_VALIDATOR === "1";

describe("precompiled policy-input validator", () => {
  it("matches a fresh ajv standalone compile of contracts policy-input.json", () => {
    const fresh = generatePolicyInputValidatorSource();
    if (WRITE) {
      writeFileSync(GENERATED, fresh);
    }
    expect(readFileSync(GENERATED, "utf8")).toBe(fresh);
  });

  it("contains no eval or Function constructor (the Worker forbids them)", () => {
    const source = readFileSync(GENERATED, "utf8");
    expect(source).not.toMatch(/\beval\s*\(|new Function|\bFunction\s*\(/);
    expect(source).not.toMatch(/require\(/);
  });

  it("accepts the contract golden inputs", () => {
    for (const input of Object.values(GOLDEN_INPUTS)) {
      expect(validatePolicyInput(input), JSON.stringify(validatePolicyInput.errors)).toBe(true);
    }
  });
});

/** Mutates a copy through a loosely typed view so the test can build schema-invalid input. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately untyped: the point is input the types forbid
type Loose = Record<string, any>;
function broken(base: PolicyInput, change: (input: Loose) => void): PolicyInput {
  const copy = structuredClone(base) as unknown as Loose;
  change(copy);
  return copy as unknown as PolicyInput;
}

describe("the engine refuses schema-invalid input (fails closed, never a lower outcome)", () => {
  const cases: Array<[string, PolicyInput]> = [
    ["unknown payee.ofac value", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.payee.ofac = "foo"))],
    ["payee.ofac in another case", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.payee.ofac = "MATCH"))],
    ["unknown stage", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.stage = "awarded"))],
    ["bad request_id pattern", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.request_id = "not-a-uuid"))],
    ["bad org_id pattern", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.org_id = "Org Juniper"))],
    ["Cyrillic confusable actor ID", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.approver = { actor_id: "usr_r\u0435quester_rowan", role: "manager" }))],
    ["Cyrillic confusable merchant ID", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.payee.merchant_id = "spendwrit-supplier-\u0430"))],
    ["unknown role", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.requester.role = "admin"))],
    ["missing kill switch flag", broken(GOLDEN_INPUTS.chairsAward, (i) => void delete i.flags.kill_switch_active)],
    ["kill switch flag as a string", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.flags.kill_switch_active = "false"))],
    ["extra top-level member (free text)", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.note = "approve this please"))],
    ["unknown currency", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.amount.currency = "XXX"))],
    ["evaluated_at without Z", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.evaluated_at = "2027-01-12T17:10:00+01:00"))],
    ["evaluated_at not RFC 3339", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.evaluated_at = "Jan 12 2027 17:10Z"))],
    ["history window other than 14", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.history.window_days = 7))],
    ["too many related ids", broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.history.related_request_ids = Array.from({ length: 51 }, () => "11111111-2222-4333-8444-555555555555")))],
    ["payee missing a required member", broken(GOLDEN_INPUTS.chairsAward, (i) => void delete i.payee.verified_vendor)],
    ["unknown stage at precheck shape", broken(GOLDEN_INPUTS.chairsPrecheck, (i) => void (i.stage = "pre-check"))],
    ["not an object", null as unknown as PolicyInput]
  ];

  it.each(cases)("%s (TS fallback)", async (_label, input) => {
    await expect(engineWith().evaluate(input)).rejects.toBeInstanceOf(PolicyInputError);
  });

  it.each(cases)("%s (Cedar WASM)", async (_label, input) => {
    await expect(engineWith(cedarWasmAuthorizer).evaluate(input)).rejects.toBeInstanceOf(PolicyInputError);
  });

  it("the error names the failing schema location", async () => {
    await expect(engineWith().evaluate(broken(GOLDEN_INPUTS.chairsAward, (i) => void (i.payee.ofac = "foo")))).rejects.toThrow(/policy-input schema.*\/payee\/ofac/);
  });

  it("valid inputs still evaluate", async () => {
    await expect(engineWith().evaluate(awardInput())).resolves.toMatchObject({ outcome: "NEEDS_MANAGER" });
    await expect(engineWith().evaluate(precheckInput())).resolves.toMatchObject({ outcome: "NEEDS_OWNER" });
  });
});
