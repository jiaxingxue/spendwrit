/**
 * policy-guard's PolicyEngine (contracts src/policy.ts). Deterministic: no network, no LLM, no
 * clock (evaluated_at comes from the input). Cedar decides the authorization-shaped rules; the
 * TypeScript rules decide aggregation and arithmetic; strictest wins.
 */
import { CONTRACT_VERSION, type OutcomeLevel, type PolicyEngine, type PolicyInput, type PolicyOutcome, type ReasonCode } from "@spendwrit/contracts";
import { assertValidConfig, JUNIPER_BAKERY_POLICY, type PolicyConfig } from "./config.js";
import { jcs, sha256b64u } from "./digest.js";
import { levelOf, rank, strictest } from "./lattice.js";
import { CEDAR_POLICY_CODES } from "./cedar/policies.js";
import { buildCedarRequest, type CedarAuthorizer } from "./cedar/request.js";
import { evaluateRules } from "./rules.js";
import { PolicyInputError } from "./errors.js";
import { validatePolicyInput } from "./generated/policy-input-validator.js";

export { PolicyInputError };

export interface PolicyEngineOptions {
  /** Evaluates the Cedar policy set: `cedarWasmAuthorizer` in the Worker, or `tsCedarAuthorizer`. */
  authorizer: CedarAuthorizer;
  /** Authority build (semver + git SHA) for versions.runtime_version. */
  runtimeVersion: string;
  config?: PolicyConfig;
}

/** Reporting order for codes at the same lattice level (rule order in the README table). */
export const RULE_ORDER: readonly ReasonCode[] = [
  "KILL_SWITCH_ACTIVE",
  "OPEN_MANDATE_WITHIN_ENVELOPE",
  "OPEN_MANDATE_OUTSIDE_ENVELOPE",
  "DOA_WITHIN_STAFF_LIMIT",
  "DOA_NEEDS_MANAGER",
  "DOA_NEEDS_OWNER",
  "CASH_LIKE_NEEDS_OWNER",
  "QUOTES_THREE_REQUIRED",
  "QUOTES_INSUFFICIENT",
  "VENDOR_VERIFIED",
  "VENDOR_UNVERIFIED",
  "VENDOR_AGENTFACTS_INVALID",
  "OFAC_CLEAR",
  "OFAC_GREY_BAND",
  "OFAC_LIST_UNAVAILABLE",
  "OFAC_MATCH",
  "SOD_SELF_APPROVAL",
  "SOD_RECEIVER_CONFLICT",
  "SPLIT_AGGREGATED",
  "PAYEE_CHANGE_HOLD",
  "PRICE_REASONABLE",
  "PRICE_UNREASONABLE",
  "PRICE_RISE_RECONFIRM",
  "BUDGET_WITHIN",
  "BUDGET_STEP_UP",
  "BUDGET_EXCEEDED",
  "SOLO_COOLING_OFF",
  "STEP_UP_PASSKEY_REQUIRED"
];

/** Strictest codes first; within a level, rule order; informational codes last. */
export function orderCodes(codes: Iterable<ReasonCode>): ReasonCode[] {
  const unique = [...new Set(codes)];
  const levelRank = (code: ReasonCode): number => {
    const level = levelOf(code);
    return level === null ? -1 : rank(level);
  };
  return unique.sort((a, b) => levelRank(b) - levelRank(a) || RULE_ORDER.indexOf(a) - RULE_ORDER.indexOf(b));
}

const APPROVER_FOR: Record<OutcomeLevel, PolicyOutcome["required_approver_role"]> = {
  APPROVE_WITHIN_LIMIT: "none",
  NEEDS_MANAGER: "manager",
  NEEDS_OWNER: "owner",
  ESCALATE_REVIEW: "reviewer",
  BLOCK: "none"
};

/**
 * Validates against contracts policy-input.json (precompiled ajv, no eval) before anything else
 * reads the input: an unknown enum value (stage, ofac, role), a bad ID pattern, a missing flag or
 * an extra member throws instead of silently skipping a rule.
 */
function checkSchema(input: unknown): asserts input is PolicyInput {
  if (!validatePolicyInput(input)) {
    const errors = (validatePolicyInput.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? e.keyword}`).join("; ");
    throw new PolicyInputError(`policy-input schema: ${errors || "invalid"}`);
  }
}

function checkInput(input: PolicyInput, config: PolicyConfig): void {
  checkSchema(input);
  if (input.org_id !== config.org_id) {
    throw new PolicyInputError(`no policy configured for organisation ${input.org_id}`);
  }
  if (input.policy_version !== config.policy_version) {
    throw new PolicyInputError(`input policy_version ${input.policy_version} differs from engine ${config.policy_version}`);
  }
  if (input.history.window_days !== config.split.window_days) {
    throw new PolicyInputError("history window must be 14 days");
  }
  const monies = [
    input.amount,
    input.previously_approved_amount,
    input.history.aggregated_amount,
    input.budget.remaining,
    input.price_reference?.unit_amount,
    input.price_reference?.band_low,
    input.price_reference?.band_high,
    input.open_mandate?.per_order_max,
    input.open_mandate?.period_max,
    input.open_mandate?.period_spent
  ];
  for (const money of monies) {
    if (money === undefined) {
      continue;
    }
    if (money.currency !== config.currency) {
      throw new PolicyInputError(`amount in ${money.currency}; this policy evaluates ${config.currency} only`);
    }
    if (!Number.isSafeInteger(money.amount_minor) || money.amount_minor < 0) {
      throw new PolicyInputError("amounts must be non-negative integer minor units");
    }
  }
  if (!Number.isSafeInteger(input.amount.amount_minor + input.history.aggregated_amount.amount_minor)) {
    throw new PolicyInputError("aggregate overflow");
  }
  if (input.open_mandate && !Number.isSafeInteger(input.open_mandate.period_spent.amount_minor + input.amount.amount_minor)) {
    throw new PolicyInputError("open-mandate period overflow");
  }
}

export function createPolicyEngine(options: PolicyEngineOptions): PolicyEngine {
  const config = options.config ?? JUNIPER_BAKERY_POLICY;
  assertValidConfig(config);
  const { authorizer, runtimeVersion } = options;

  return {
    policyVersion: config.policy_version,
    async evaluate(input: PolicyInput): Promise<PolicyOutcome> {
      checkInput(input, config);

      const cedar = authorizer.authorize(buildCedarRequest(input, config));
      if (cedar.decision === "deny" && cedar.reasons.length === 0) {
        throw new Error("policy-guard: Cedar denied with no determining policy (no tier permit applied)");
      }
      const cedarCodes: ReasonCode[] = [];
      for (const id of cedar.reasons) {
        const code = CEDAR_POLICY_CODES[id];
        if (code !== null) {
          cedarCodes.push(code);
        }
      }
      const rules = evaluateRules(input, config);
      const codes = [...cedarCodes, ...rules.codes];
      const levels = (list: ReasonCode[]): OutcomeLevel[] => list.map(levelOf).filter((level): level is OutcomeLevel => level !== null);
      let outcome = strictest(levels(codes));
      if (cedar.decision === "deny") {
        outcome = "BLOCK";
      }

      // Passkey step-up once an approval is actually sought (after precheck) and not blocked.
      const stepUp = rules.step_up_trigger && input.stage !== "precheck" && outcome !== "BLOCK";
      if (stepUp) {
        codes.push("STEP_UP_PASSKEY_REQUIRED");
        outcome = strictest([outcome, "NEEDS_OWNER"]);
      }

      const ordered = orderCodes(codes);
      const result: Omit<PolicyOutcome, "decision_digest"> = {
        decision_id: `dec_${(await sha256b64u(`${input.request_id}|${input.stage}|${input.evaluated_at}|${config.policy_version}`)).slice(0, 24)}`,
        request_id: input.request_id,
        requisition_id: input.requisition_id,
        stage: input.stage,
        outcome,
        rules_outcome: outcome,
        reason_codes: ordered as PolicyOutcome["reason_codes"],
        required_approver_role: APPROVER_FOR[outcome],
        step_up_required: stepUp,
        quotes_required: rules.quotes_required,
        versions: { policy_version: config.policy_version, model_version: "none", runtime_version: runtimeVersion, contract_version: CONTRACT_VERSION },
        evaluated_at: input.evaluated_at
      };
      if (rules.linked_request_ids) {
        result.linked_request_ids = rules.linked_request_ids;
      }
      return { ...result, decision_digest: await sha256b64u(jcs(result)) };
    }
  };
}
