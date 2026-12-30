/**
 * Test support (not shipped to the Worker): ajv with the contract schemas, golden fixtures,
 * input builders and fast-check arbitraries. All data is synthetic.
 */
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import * as fc from "fast-check";
import { SCHEMA_NAMES, type PolicyInput, type PolicyOutcome, type Role } from "@spendwrit/contracts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import chairsAward from "@spendwrit/contracts/fixtures/valid/policy-input/chairs-award.json" with { type: "json" };
import chairsPrecheck from "@spendwrit/contracts/fixtures/valid/policy-input/chairs-precheck.json" with { type: "json" };
import flourAutonomous from "@spendwrit/contracts/fixtures/valid/policy-input/flour-autonomous.json" with { type: "json" };
import outcomeChairsAward from "@spendwrit/contracts/fixtures/valid/policy-outcome/chairs-award.json" with { type: "json" };
import outcomeChairsPrecheck from "@spendwrit/contracts/fixtures/valid/policy-outcome/chairs-precheck.json" with { type: "json" };
import outcomeFlour from "@spendwrit/contracts/fixtures/valid/policy-outcome/flour-autonomous.json" with { type: "json" };
import outcomeSplit from "@spendwrit/contracts/fixtures/valid/policy-outcome/split-blocked.json" with { type: "json" };
import { createPolicyEngine } from "./engine.js";
import { tsCedarAuthorizer } from "./cedar/ts-evaluator.js";
import type { CedarAuthorizer } from "./cedar/request.js";

const require = createRequire(import.meta.url);
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => Ajv2020;

function buildAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "x-unverified", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-mapping", schemaType: "object" });
  for (const name of SCHEMA_NAMES) {
    ajv.addSchema(JSON.parse(readFileSync(require.resolve(`@spendwrit/contracts/schemas/${name}.json`), "utf8")) as object);
  }
  return ajv;
}

const ajv = buildAjv();
const inputValidator = ajv.getSchema("https://spendwrit.dev/contracts/v1/policy-input.json") as ValidateFunction;
const outcomeValidator = ajv.getSchema("https://spendwrit.dev/contracts/v1/policy-outcome.json") as ValidateFunction;

export function assertValidInput(input: unknown): asserts input is PolicyInput {
  if (!inputValidator(input)) {
    throw new Error(`policy-input schema: ${ajv.errorsText(inputValidator.errors)}`);
  }
}

export function assertValidOutcome(outcome: unknown): asserts outcome is PolicyOutcome {
  if (!outcomeValidator(outcome)) {
    throw new Error(`policy-outcome schema: ${ajv.errorsText(outcomeValidator.errors)}`);
  }
}

export const GOLDEN_INPUTS = {
  chairsPrecheck: chairsPrecheck as PolicyInput,
  chairsAward: chairsAward as PolicyInput,
  flourAutonomous: flourAutonomous as PolicyInput
};

export const GOLDEN_OUTCOMES = {
  chairsPrecheck: outcomeChairsPrecheck as PolicyOutcome,
  chairsAward: outcomeChairsAward as PolicyOutcome,
  flourAutonomous: outcomeFlour as PolicyOutcome,
  splitBlocked: outcomeSplit as PolicyOutcome
};

export const usd = (amount_minor: number) => ({ amount_minor, currency: "USD" as const });

export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** The judge-path award input with overrides (deep-merged one level). */
export function awardInput(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return { ...clone(GOLDEN_INPUTS.chairsAward), ...clone(overrides) };
}

export function precheckInput(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return { ...clone(GOLDEN_INPUTS.chairsPrecheck), ...clone(overrides) };
}

export const RUNTIME_VERSION = "authority-0.1.0+0000000";

export function engineWith(authorizer: CedarAuthorizer = tsCedarAuthorizer) {
  return createPolicyEngine({ authorizer, runtimeVersion: RUNTIME_VERSION });
}

/** Evaluates and validates against the policy-outcome schema. */
export async function evaluateValid(input: PolicyInput, authorizer: CedarAuthorizer = tsCedarAuthorizer): Promise<PolicyOutcome> {
  assertValidInput(input);
  const outcome = await engineWith(authorizer).evaluate(input);
  assertValidOutcome(outcome);
  return outcome;
}

// ------------------------------------------------------------------ arbitraries

const ACTORS = ["usr_requester_rowan", "usr_manager_mara", "usr_owner_june", "usr_receiver_kim", "agt_flour_reorder"] as const;
const ROLES: Role[] = ["requester", "manager", "receiver", "owner", "solo_owner", "bookkeeper", "system"];

const arbParty = fc.record({ actor_id: fc.constantFrom(...ACTORS), role: fc.constantFrom(...ROLES) });
/** Amounts clustered around the limits so boundaries get exercised. */
export const arbAmount = fc.oneof(
  fc.integer({ min: 0, max: 2_000_000 }),
  fc.constantFrom(0, 1, 49_999, 50_000, 50_001, 249_999, 250_000, 250_001, 499_999, 500_000, 500_001, 478_080, 600_000)
);

export const arbPolicyInput: fc.Arbitrary<PolicyInput> = fc
  .record({
    stage: fc.constantFrom("precheck", "award", "approval", "reconfirm", "autonomous" as const),
    requester: arbParty,
    approver: fc.option(arbParty, { nil: undefined }),
    approverAtApproval: arbParty,
    receiver: fc.option(arbParty, { nil: undefined }),
    amount: arbAmount,
    previous: fc.option(arbAmount, { nil: undefined }),
    payee: fc.option(
      fc.record({
        verified_vendor: fc.boolean(),
        agentfacts_valid: fc.boolean(),
        ofac: fc.constantFrom("clear", "grey_band", "match", "unavailable" as const),
        payout_details_changed: fc.boolean(),
        confirmed: fc.option(fc.boolean(), { nil: undefined })
      }),
      { nil: undefined }
    ),
    required: fc.integer({ min: 0, max: 5 }),
    compliant: fc.integer({ min: 0, max: 5 }),
    price: fc.option(fc.tuple(fc.integer({ min: 0, max: 60_000 }), fc.integer({ min: 0, max: 30_000 }), fc.integer({ min: 30_000, max: 60_000 })), { nil: undefined }),
    history: arbAmount,
    remaining: arbAmount,
    mandate: fc.option(fc.tuple(arbAmount, arbAmount, arbAmount), { nil: undefined }),
    kill: fc.boolean(),
    solo: fc.boolean(),
    strict: fc.boolean()
  })
  .map((r): PolicyInput => {
    const input: PolicyInput = {
      request_id: "3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60",
      requisition_id: "req_prop_0001",
      org_id: "org_juniper_bakery",
      stage: r.stage,
      requester: r.requester,
      category: "office_furniture",
      amount: usd(r.amount),
      quotes: { required_count: r.required, compliant_count: r.compliant },
      history: { window_days: 14, aggregated_amount: usd(r.history), related_request_ids: r.history > 0 ? ["11111111-2222-4333-8444-555555555555"] : [] },
      budget: { period: "2027-Q1", remaining: usd(r.remaining) },
      flags: { kill_switch_active: r.kill, solo_mode: r.solo, strict_owner: r.strict },
      policy_version: "policy-1.0.0",
      evaluated_at: "2027-01-12T17:10:00Z"
    };
    // The approval stage is the approver acting: the engine refuses it without one.
    if (r.approver) input.approver = r.approver;
    else if (r.stage === "approval") input.approver = r.approverAtApproval;
    if (r.receiver) input.receiver = r.receiver;
    if (r.previous !== undefined) input.previously_approved_amount = usd(r.previous);
    if (r.payee) {
      input.payee = { merchant_id: "spendwrit-supplier-a", verified_vendor: r.payee.verified_vendor, agentfacts_valid: r.payee.agentfacts_valid, ofac: r.payee.ofac, payout_details_changed: r.payee.payout_details_changed };
      if (r.payee.confirmed !== undefined) input.payee.payout_change_confirmed_out_of_band = r.payee.confirmed;
    }
    if (r.price) input.price_reference = { unit_amount: usd(r.price[0]), band_low: usd(r.price[1]), band_high: usd(r.price[2]) };
    if (r.mandate) input.open_mandate = { mandate_id: "mdo_flour_weekly_01", per_order_max: usd(r.mandate[0]), period_max: usd(r.mandate[1]), period_spent: usd(r.mandate[2]) };
    return input;
  });
