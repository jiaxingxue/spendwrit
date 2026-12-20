/**
 * Pure-TypeScript evaluator of the SpendWrit Cedar policy set (spike S1 fallback). It follows
 * Cedar's semantics for this set: deny unless some permit applies; any applicable forbid wins;
 * the determining policies are the applicable forbids on deny and the applicable permits on
 * allow. A test runs Cedar itself as the oracle over every test input.
 *
 * Any change to policies.ts must be mirrored here; the agreement test fails otherwise.
 */
import { ACTION_PROCEED, CEDAR_POLICY_IDS, type CedarPolicyId } from "./policies.js";
import { T_ACTION, T_ORG, T_PURCHASE, type CedarAuthorizer, type CedarContext, type CedarEntity, type CedarRequest, type CedarResult, type CedarUid, type OrgAttrs, type PurchaseAttrs } from "./request.js";

type Rule = { effect: "permit" | "forbid"; applies: (facts: Facts) => boolean };

interface Facts {
  proceed: boolean;
  purchase: PurchaseAttrs;
  org: OrgAttrs;
  context: CedarContext;
}

const SOLO_ROLES: readonly string[] = ["owner", "solo_owner"];

const RULES: Record<CedarPolicyId, Rule> = {
  "doa-staff": { effect: "permit", applies: (f) => f.proceed && f.purchase.stage !== "autonomous" && f.purchase.amount_minor <= f.org.staff_max_minor },
  "doa-manager": {
    effect: "permit",
    applies: (f) => f.proceed && f.purchase.stage !== "autonomous" && f.purchase.amount_minor > f.org.staff_max_minor && f.purchase.amount_minor <= f.org.manager_max_minor
  },
  "doa-owner": { effect: "permit", applies: (f) => f.proceed && f.purchase.stage !== "autonomous" && f.purchase.amount_minor > f.org.manager_max_minor },
  "open-mandate-path": { effect: "permit", applies: (f) => f.proceed && f.purchase.stage === "autonomous" },
  "kill-switch": { effect: "forbid", applies: (f) => f.context.kill_switch_active },
  "sod-self-approval": {
    effect: "forbid",
    applies: (f) => f.proceed && f.context.approver_id !== undefined && f.context.approver_id === f.context.requester_id && !(f.context.solo_mode && f.context.approver_role !== undefined && SOLO_ROLES.includes(f.context.approver_role))
  },
  "sod-receiver-conflict": {
    effect: "forbid",
    applies: (f) =>
      f.proceed &&
      f.context.receiver_id !== undefined &&
      (f.context.receiver_id === f.context.requester_id || (f.context.approver_id !== undefined && f.context.receiver_id === f.context.approver_id)) &&
      !(f.context.solo_mode && f.context.receiver_role !== undefined && SOLO_ROLES.includes(f.context.receiver_role))
  },
  "vendor-unverified": { effect: "forbid", applies: (f) => f.proceed && f.context.payee_required && !(f.context.payee !== undefined && f.context.payee.verified_vendor) },
  "vendor-agentfacts-invalid": { effect: "forbid", applies: (f) => f.proceed && f.context.payee !== undefined && !f.context.payee.agentfacts_valid },
  "ofac-match": { effect: "forbid", applies: (f) => f.proceed && f.context.payee !== undefined && f.context.payee.ofac === "match" }
};

function sameUid(a: CedarUid, b: CedarUid): boolean {
  return a.type === b.type && a.id === b.id;
}

function entity(entities: readonly CedarEntity[], uid: CedarUid): CedarEntity {
  const found = entities.find((candidate) => sameUid(candidate.uid, uid));
  if (!found) {
    throw new Error(`cedar-ts: entity ${uid.type}::"${uid.id}" not supplied`);
  }
  return found;
}

/** Cedar (strict) errors on a missing or non-boolean context flag; so does the fallback. */
const CONTEXT_BOOLEANS = ["kill_switch_active", "solo_mode", "payee_required"] as const;

export function evaluateCedarTs(request: CedarRequest): CedarResult {
  for (const key of CONTEXT_BOOLEANS) {
    if (typeof (request.context as unknown as Record<string, unknown>)[key] !== "boolean") {
      throw new Error(`cedar-ts: context.${key} must be a boolean`);
    }
  }
  if (request.resource.type !== T_PURCHASE) {
    throw new Error("cedar-ts: resource must be a Purchase");
  }
  const purchase = entity(request.entities, request.resource).attrs as PurchaseAttrs;
  const orgUid = purchase.org.__entity;
  if (orgUid.type !== T_ORG) {
    throw new Error("cedar-ts: purchase.org must be an Org");
  }
  const facts: Facts = {
    proceed: request.action.type === T_ACTION && request.action.id === ACTION_PROCEED,
    purchase,
    org: entity(request.entities, orgUid).attrs as OrgAttrs,
    context: request.context
  };
  const forbids: CedarPolicyId[] = [];
  const permits: CedarPolicyId[] = [];
  for (const id of CEDAR_POLICY_IDS) {
    const rule = RULES[id];
    if (rule.applies(facts)) {
      (rule.effect === "forbid" ? forbids : permits).push(id);
    }
  }
  if (forbids.length > 0) {
    return { decision: "deny", reasons: forbids.sort() };
  }
  return permits.length > 0 ? { decision: "allow", reasons: permits.sort() } : { decision: "deny", reasons: [] };
}

export const tsCedarAuthorizer: CedarAuthorizer = { name: "ts-fallback", authorize: evaluateCedarTs };
