/**
 * Cedar via @cedar-policy/cedar-wasm, independent of how the WASM was loaded. The policy set is
 * preparsed once per isolate; each call is one `statefulIsAuthorized`. Any Cedar error fails
 * closed (throws): Cedar skips a policy whose evaluation errors, which for a forbid would be
 * fail-open, so an error is never treated as an answer.
 */
import type { AuthorizationAnswer, CheckParseAnswer, PolicySet, StatefulAuthorizationCall } from "@cedar-policy/cedar-wasm/web";
import { CEDAR_POLICIES, CEDAR_POLICY_IDS, type CedarPolicyId } from "./policies.js";
import { T_ACTION, T_ACTOR, T_ORG, T_PURCHASE, type CedarAuthorizer, type CedarRequest, type CedarResult } from "./request.js";

/** The slice of the cedar-wasm module this package uses. */
export interface CedarWasmApi {
  preparsePolicySet(id: string, policies: PolicySet): CheckParseAnswer;
  statefulIsAuthorized(call: StatefulAuthorizationCall): AuthorizationAnswer;
  getCedarVersion?(): string;
}

export const POLICY_SET_ID = "spendwrit-policy-guard";
const KNOWN_IDS: ReadonlySet<string> = new Set(CEDAR_POLICY_IDS);

/**
 * A synthetic request that makes every policy evaluate. Running it once at module scope moves
 * the first-call cost (lazy WASM function compilation, about 20 ms in local workerd) into
 * isolate startup instead of the first request's CPU budget.
 */
export const WARM_UP_REQUEST: CedarRequest = {
  principal: { type: T_ACTOR, id: "usr_warm_up" },
  action: { type: T_ACTION, id: "proceed" },
  resource: { type: T_PURCHASE, id: "warm-up" },
  context: { kill_switch_active: false, solo_mode: false, requester_id: "usr_warm_up", approver_id: "usr_warm_up_b", approver_role: "manager", receiver_id: "usr_warm_up_c", receiver_role: "receiver", payee_required: true, payee: { verified_vendor: true, agentfacts_valid: true, ofac: "clear" } },
  entities: [
    { uid: { type: T_ORG, id: "org_warm_up" }, attrs: { staff_max_minor: 1, manager_max_minor: 2 }, parents: [] },
    { uid: { type: T_PURCHASE, id: "warm-up" }, attrs: { org: { __entity: { type: T_ORG, id: "org_warm_up" } }, stage: "award", amount_minor: 1 }, parents: [{ type: T_ORG, id: "org_warm_up" }] },
    { uid: { type: T_ACTOR, id: "usr_warm_up" }, attrs: { role: "requester" }, parents: [] }
  ]
};

export function createWasmAuthorizer(api: CedarWasmApi, options: { warmUp?: boolean } = {}): CedarAuthorizer {
  const parsed = api.preparsePolicySet(POLICY_SET_ID, { staticPolicies: { ...CEDAR_POLICIES } });
  if (parsed.type !== "success") {
    throw new Error(`cedar: policy set did not parse: ${JSON.stringify(parsed.errors)}`);
  }
  const authorizer: CedarAuthorizer = {
    name: "cedar-wasm",
    authorize(request: CedarRequest): CedarResult {
      const answer = api.statefulIsAuthorized({
        principal: request.principal,
        action: request.action,
        resource: request.resource,
        context: request.context as unknown as StatefulAuthorizationCall["context"],
        entities: request.entities as unknown as StatefulAuthorizationCall["entities"],
        preparsedPolicySetId: POLICY_SET_ID
      });
      if (answer.type !== "success") {
        throw new Error(`cedar: authorization failed: ${JSON.stringify(answer.errors)}`);
      }
      const { decision, diagnostics } = answer.response;
      if (diagnostics.errors.length > 0) {
        throw new Error(`cedar: policy evaluation errors: ${JSON.stringify(diagnostics.errors)}`);
      }
      const reasons = diagnostics.reason.map((id) => {
        if (!KNOWN_IDS.has(id)) {
          throw new Error(`cedar: unknown determining policy ${id}`);
        }
        return id as CedarPolicyId;
      });
      return { decision, reasons: reasons.sort() };
    }
  };
  if (options.warmUp === true) {
    authorizer.authorize(WARM_UP_REQUEST);
  }
  return authorizer;
}
