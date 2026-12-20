/**
 * Builds the Cedar request for a policy input. Only schema fields go in; numbers are integer
 * minor units. The same request feeds both the WASM evaluator and the TypeScript fallback.
 */
import type { PolicyInput } from "@spendwrit/contracts";
import type { PolicyConfig } from "../config.js";
import { PolicyInputError } from "../errors.js";
import { ACTION_PROCEED, CEDAR_NAMESPACE, type CedarPolicyId } from "./policies.js";

export interface CedarUid {
  type: string;
  id: string;
}

export interface CedarPayee {
  verified_vendor: boolean;
  agentfacts_valid: boolean;
  ofac: string;
}

export interface CedarContext {
  kill_switch_active: boolean;
  solo_mode: boolean;
  requester_id: string;
  approver_id?: string;
  approver_role?: string;
  receiver_id?: string;
  receiver_role?: string;
  payee_required: boolean;
  payee?: CedarPayee;
}

export interface OrgAttrs {
  staff_max_minor: number;
  manager_max_minor: number;
}

export interface PurchaseAttrs {
  org: { __entity: CedarUid };
  stage: string;
  amount_minor: number;
}

export interface ActorAttrs {
  role: string;
}

export type CedarEntity =
  | { uid: CedarUid; attrs: OrgAttrs; parents: CedarUid[] }
  | { uid: CedarUid; attrs: PurchaseAttrs; parents: CedarUid[] }
  | { uid: CedarUid; attrs: ActorAttrs; parents: CedarUid[] };

export interface CedarRequest {
  principal: CedarUid;
  action: CedarUid;
  resource: CedarUid;
  context: CedarContext;
  entities: CedarEntity[];
}

export interface CedarResult {
  decision: "allow" | "deny";
  /** Determining policy ids, sorted. */
  reasons: CedarPolicyId[];
}

/** Evaluates the SpendWrit Cedar policy set; synchronous so it costs no extra event-loop turn. */
export interface CedarAuthorizer {
  readonly name: string;
  authorize(request: CedarRequest): CedarResult;
}

export const T_ORG = `${CEDAR_NAMESPACE}::Org`;
export const T_ACTOR = `${CEDAR_NAMESPACE}::Actor`;
export const T_PURCHASE = `${CEDAR_NAMESPACE}::Purchase`;
export const T_ACTION = `${CEDAR_NAMESPACE}::Action`;

export function buildCedarRequest(input: PolicyInput, config: PolicyConfig): CedarRequest {
  // The approval stage is the approver acting; without one, separation of duties cannot be
  // checked, so refuse (fail closed) instead of silently skipping the SoD forbids.
  if (input.stage === "approval" && input.approver === undefined) {
    throw new PolicyInputError("stage approval requires an approver (separation of duties)");
  }
  const org: CedarUid = { type: T_ORG, id: input.org_id };
  const principal: CedarUid = { type: T_ACTOR, id: input.requester.actor_id };
  const resource: CedarUid = { type: T_PURCHASE, id: input.request_id };
  const context: CedarContext = {
    kill_switch_active: input.flags.kill_switch_active,
    solo_mode: input.flags.solo_mode,
    requester_id: input.requester.actor_id,
    // A payee must be known and verified at every stage after precheck.
    payee_required: input.stage !== "precheck"
  };
  if (input.approver) {
    context.approver_id = input.approver.actor_id;
    context.approver_role = input.approver.role;
  }
  if (input.receiver) {
    context.receiver_id = input.receiver.actor_id;
    context.receiver_role = input.receiver.role;
  }
  if (input.payee) {
    context.payee = { verified_vendor: input.payee.verified_vendor, agentfacts_valid: input.payee.agentfacts_valid, ofac: input.payee.ofac };
  }
  return {
    principal,
    action: { type: T_ACTION, id: ACTION_PROCEED },
    resource,
    context,
    entities: [
      { uid: org, attrs: { staff_max_minor: config.doa.staff_max_minor, manager_max_minor: config.doa.manager_max_minor }, parents: [] },
      { uid: resource, attrs: { org: { __entity: org }, stage: input.stage, amount_minor: input.amount.amount_minor }, parents: [org] },
      { uid: principal, attrs: { role: input.requester.role }, parents: [] }
    ]
  };
}
