/**
 * The authorization-shaped rules as Cedar (DoA tiers, separation of duties, verified vendor,
 * OFAC match, kill switch). Server side only: the authority Worker evaluates them with
 * @cedar-policy/cedar-wasm, and `ts-evaluator.ts` is the pure-TypeScript fallback over the same
 * semantics (spike S1). Limits are data on the Org entity, not literals in the policies.
 *
 * `cedar/policies.cedar` and `cedar/schema.cedarschema` at the package root are rendered from
 * this file for reviewers and the Cedar CLI; a test keeps them identical.
 */
import type { ReasonCode } from "@spendwrit/contracts";

export const CEDAR_NAMESPACE = "SpendWrit";
export const ACTION_PROCEED = "proceed";

const PROCEED = `action == ${CEDAR_NAMESPACE}::Action::"${ACTION_PROCEED}"`;
const SOLO_ROLES = `["owner", "solo_owner"]`;

/**
 * One request asks Cedar whether this purchase may proceed at this stage. Exactly one tier
 * permit (or the open-mandate permit) applies to any well-formed request, so on allow the
 * determining policy names the DoA tier; on deny the determining policies are the forbids
 * that fired.
 */
export const CEDAR_POLICIES = {
  "doa-staff": `permit (principal, ${PROCEED}, resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor <= resource.org.staff_max_minor
};`,
  "doa-manager": `permit (principal, ${PROCEED}, resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor > resource.org.staff_max_minor &&
  resource.amount_minor <= resource.org.manager_max_minor
};`,
  "doa-owner": `permit (principal, ${PROCEED}, resource)
when {
  resource.stage != "autonomous" &&
  resource.amount_minor > resource.org.manager_max_minor
};`,
  "open-mandate-path": `permit (principal, ${PROCEED}, resource)
when { resource.stage == "autonomous" };`,
  "kill-switch": `forbid (principal, action, resource)
when { context.kill_switch_active };`,
  "sod-self-approval": `forbid (principal, ${PROCEED}, resource)
when {
  context has approver_id &&
  context.approver_id == context.requester_id
}
unless {
  context.solo_mode &&
  context has approver_role &&
  ${SOLO_ROLES}.contains(context.approver_role)
};`,
  "sod-receiver-conflict": `forbid (principal, ${PROCEED}, resource)
when {
  context has receiver_id &&
  (context.receiver_id == context.requester_id ||
   (context has approver_id && context.receiver_id == context.approver_id))
}
unless {
  context.solo_mode &&
  context has receiver_role &&
  ${SOLO_ROLES}.contains(context.receiver_role)
};`,
  "vendor-unverified": `forbid (principal, ${PROCEED}, resource)
when {
  context.payee_required &&
  !(context has payee && context.payee.verified_vendor)
};`,
  "vendor-agentfacts-invalid": `forbid (principal, ${PROCEED}, resource)
when { context has payee && !context.payee.agentfacts_valid };`,
  "ofac-match": `forbid (principal, ${PROCEED}, resource)
when { context has payee && context.payee.ofac == "match" };`
} as const satisfies Record<string, string>;

export type CedarPolicyId = keyof typeof CEDAR_POLICIES;
export const CEDAR_POLICY_IDS = Object.keys(CEDAR_POLICIES) as CedarPolicyId[];

/** Reason code each Cedar policy produces when it determines the decision (null: none). */
export const CEDAR_POLICY_CODES: Readonly<Record<CedarPolicyId, ReasonCode | null>> = {
  "doa-staff": "DOA_WITHIN_STAFF_LIMIT",
  "doa-manager": "DOA_NEEDS_MANAGER",
  "doa-owner": "DOA_NEEDS_OWNER",
  "open-mandate-path": null,
  "kill-switch": "KILL_SWITCH_ACTIVE",
  "sod-self-approval": "SOD_SELF_APPROVAL",
  "sod-receiver-conflict": "SOD_RECEIVER_CONFLICT",
  "vendor-unverified": "VENDOR_UNVERIFIED",
  "vendor-agentfacts-invalid": "VENDOR_AGENTFACTS_INVALID",
  "ofac-match": "OFAC_MATCH"
};

export const CEDAR_SCHEMA = `namespace ${CEDAR_NAMESPACE} {
  entity Org = {
    staff_max_minor: Long,
    manager_max_minor: Long,
  };
  entity Actor = {
    role: String,
  };
  entity Purchase in [Org] = {
    org: Org,
    stage: String,
    amount_minor: Long,
  };
  type Payee = {
    verified_vendor: Bool,
    agentfacts_valid: Bool,
    ofac: String,
  };
  action "${ACTION_PROCEED}" appliesTo {
    principal: [Actor],
    resource: [Purchase],
    context: {
      kill_switch_active: Bool,
      solo_mode: Bool,
      requester_id: String,
      approver_id?: String,
      approver_role?: String,
      receiver_id?: String,
      receiver_role?: String,
      payee_required: Bool,
      payee?: Payee,
    },
  };
}
`;

/** The policy set as one Cedar file, each policy carrying its id as an @id annotation. */
export function renderCedarPolicies(): string {
  const header = "// Generated from packages/policy-guard/src/cedar/policies.ts; a test keeps them identical.\n";
  return header + CEDAR_POLICY_IDS.map((id) => `\n@id("${id}")\n${CEDAR_POLICIES[id]}\n`).join("");
}
