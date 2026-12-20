import { describe, expect, it } from "vitest";
import { REASON_CODE_CATALOGUE, type PolicyInput, type PolicyOutcome, type ReasonCode } from "@spendwrit/contracts";
import { cedarWasmAuthorizer } from "./cedar/wasm-node.js";
import { tsCedarAuthorizer } from "./cedar/ts-evaluator.js";
import { jcs, sha256b64u } from "./digest.js";
import { PolicyInputError } from "./engine.js";
import { awardInput, clone, engineWith, evaluateValid, GOLDEN_INPUTS, GOLDEN_OUTCOMES, precheckInput, usd } from "./test-support.js";

const OWNER = new Map(REASON_CODE_CATALOGUE.map((e) => [e.code, e.owner]));
/** The rules' share of a golden outcome: drop Jev and award (WS4/WS9) codes. */
const rulesShare = (codes: readonly ReasonCode[]) => codes.filter((code) => OWNER.get(code) === "WS1" || code === "KILL_SWITCH_ACTIVE" || code === "STEP_UP_PASSKEY_REQUIRED" || code === "SOLO_COOLING_OFF" || code === "VENDOR_AGENTFACTS_INVALID");

describe.each([tsCedarAuthorizer, cedarWasmAuthorizer])("golden fixtures with $name", (authorizer) => {
  const pairs: Array<[string, PolicyInput, PolicyOutcome]> = [
    ["chairs precheck", GOLDEN_INPUTS.chairsPrecheck, GOLDEN_OUTCOMES.chairsPrecheck],
    ["chairs award", GOLDEN_INPUTS.chairsAward, GOLDEN_OUTCOMES.chairsAward],
    ["flour autonomous", GOLDEN_INPUTS.flourAutonomous, GOLDEN_OUTCOMES.flourAutonomous]
  ];
  it.each(pairs)("%s: same rules outcome, codes, approver, step-up and quotes as the contract fixture", async (_label, input, golden) => {
    const outcome = await evaluateValid(input, authorizer);
    expect(outcome.rules_outcome).toBe(golden.rules_outcome);
    expect(outcome.reason_codes).toEqual(rulesShare(golden.reason_codes));
    expect(outcome.required_approver_role).toBe(golden.required_approver_role);
    expect(outcome.step_up_required).toBe(golden.step_up_required);
    expect(outcome.quotes_required).toBe(golden.quotes_required);
    expect(outcome.request_id).toBe(golden.request_id);
    expect(outcome.stage).toBe(golden.stage);
    expect(outcome.evaluated_at).toBe(golden.evaluated_at);
  });
});

describe("judge path (decision 15: provisional at precheck, final at award)", () => {
  it("$6,000 cap at precheck → provisional NEEDS_OWNER, three quotes required", async () => {
    const outcome = await evaluateValid(precheckInput({ amount: usd(600_000) }));
    expect(outcome.outcome).toBe("NEEDS_OWNER");
    expect(outcome.required_approver_role).toBe("owner");
    expect(outcome.reason_codes).toEqual(["DOA_NEEDS_OWNER", "QUOTES_THREE_REQUIRED", "BUDGET_WITHIN"]);
    expect(outcome.quotes_required).toBe(3);
    expect(outcome.step_up_required).toBe(false);
  });

  it("award $4,780.80 with three compliant quotes → NEEDS_MANAGER", async () => {
    const outcome = await evaluateValid(awardInput({ amount: usd(478_080), quotes: { required_count: 3, compliant_count: 3 } }));
    expect(outcome.outcome).toBe("NEEDS_MANAGER");
    expect(outcome.required_approver_role).toBe("manager");
    expect(outcome.reason_codes[0]).toBe("DOA_NEEDS_MANAGER");
    expect(outcome.step_up_required).toBe(false);
  });

  it("the split-blocked fixture's codes are produced for two $2,400 orders", async () => {
    const golden = GOLDEN_OUTCOMES.splitBlocked;
    const outcome = await evaluateValid(
      precheckInput({ request_id: golden.request_id, requisition_id: golden.requisition_id, amount: usd(240_000), quotes: { required_count: 0, compliant_count: 0 }, history: { window_days: 14, aggregated_amount: usd(240_000), related_request_ids: golden.linked_request_ids ?? [] }, evaluated_at: golden.evaluated_at })
    );
    expect(outcome.outcome).toBe("BLOCK");
    expect(outcome.required_approver_role).toBe("none");
    expect(outcome.quotes_required).toBe(golden.quotes_required);
    expect(outcome.linked_request_ids).toEqual(golden.linked_request_ids);
    expect(outcome.reason_codes.slice(0, 2)).toEqual(golden.reason_codes);
  });
});

describe("determinism and digest", () => {
  it("same input → identical outcome, digest and decision ID", async () => {
    const a = await evaluateValid(GOLDEN_INPUTS.chairsAward);
    const b = await evaluateValid(GOLDEN_INPUTS.chairsAward, cedarWasmAuthorizer);
    expect(b).toEqual(a);
  });

  it("decision_digest is SHA-256 over the JCS form without the digest (checked on the contract fixtures)", async () => {
    for (const golden of Object.values(GOLDEN_OUTCOMES)) {
      const { decision_digest, ...rest } = golden;
      expect(await sha256b64u(jcs(rest))).toBe(decision_digest);
    }
    const outcome = await evaluateValid(GOLDEN_INPUTS.chairsAward);
    const { decision_digest, ...rest } = outcome;
    expect(await sha256b64u(jcs(rest))).toBe(decision_digest);
  });
});

describe("inputs the engine refuses (throws; the caller must not proceed)", () => {
  const engine = engineWith();
  it.each<[string, PolicyInput]>([
    ["another organisation", awardInput({ org_id: "org_other_cafe" })],
    ["another policy version", awardInput({ policy_version: "policy-2.0.0" })],
    ["a non-USD amount", awardInput({ amount: { amount_minor: 478080, currency: "EUR" } })],
    ["a float amount", awardInput({ amount: usd(4780.8) })],
    ["a negative budget", awardInput({ budget: { period: "2027-Q1", remaining: usd(-1) } })],
    ["the approval stage with no approver (SoD cannot be checked)", awardInput({ stage: "approval" })],
    ["the approval stage with no approver, receiver is the requester", awardInput({ stage: "approval", receiver: { ...GOLDEN_INPUTS.chairsAward.requester, role: "receiver" } })],
    [
      "an open-mandate period total past 2^53 - 1",
      {
        ...clone(GOLDEN_INPUTS.flourAutonomous),
        open_mandate: { ...clone(GOLDEN_INPUTS.flourAutonomous.open_mandate!), period_spent: usd(Number.MAX_SAFE_INTEGER) }
      }
    ]
  ])("%s", async (_label, input) => {
    await expect(engine.evaluate(input)).rejects.toBeInstanceOf(PolicyInputError);
  });
});

describe("refusal reasons", () => {
  it("approval with no approver names separation of duties", async () => {
    await expect(engineWith().evaluate(awardInput({ stage: "approval" }))).rejects.toThrow(/requires an approver/);
  });

  it("the open-mandate period total is overflow-checked", async () => {
    const input = clone(GOLDEN_INPUTS.flourAutonomous);
    input.open_mandate!.period_spent = usd(Number.MAX_SAFE_INTEGER);
    await expect(engineWith().evaluate(input)).rejects.toThrow(/open-mandate period overflow/);
  });
});
