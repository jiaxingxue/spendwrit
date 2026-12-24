/**
 * Jev decision seam (design §4 decision lattice). The authority calls a `DecisionClient`
 * (contracts src/decisions.ts); WS9 builds the real Jev client, the mock and the stricter-only
 * combiner in parallel. Rules here:
 *   - Jev can only raise: its floor joins the rules outcome through strictest-wins, never replaces it.
 *   - Unavailable (health check false, timeout, error, or a malformed answer) → at least
 *     NEEDS_MANAGER (JEV_UNAVAILABLE); with strict_owner → BLOCK (JEV_UNAVAILABLE_STRICT_OWNER).
 *   - Jev never sees keys, never approves, and its free-text inputs never reach the policy input.
 *
 * TODO(WS9, Day 4–5): swap NoOpinionDecisionClient for WS9's client (mock in preview, Jev in
 * production) and policy-guard's `strictest` for WS9's `Strictest` combiner once
 * packages/decisions merges.
 */
import {
  CONTRACT_VERSION,
  OUTCOME_LATTICE,
  REASON_CODE_CATALOGUE,
  type Category,
  type DecisionClient,
  type DecisionKind,
  type DecisionRequest,
  type DecisionResponse,
  type OutcomeLevel,
  type PolicyOutcome,
  type ReasonCode,
  type ReceiptCheck,
  type RequestId
} from "@spendwrit/contracts";
import { jcs, sha256b64u, strictest } from "@spendwrit/policy-guard";

/** model_version the stub reports; a response carrying it is "no opinion" and changes nothing. */
export const NO_OPINION_MODEL_VERSION = "no-opinion-stub";

const BENIGN: Partial<Record<DecisionKind, { label: string; reason_code: ReasonCode }>> = {
  J1: { label: "categorized", reason_code: "J1_CATEGORY_ASSIGNED" },
  J2: { label: "no_split_intent", reason_code: "J2_NO_SPLIT_INTENT" },
  J3: { label: "match", reason_code: "J3_MATCH" },
  J5: { label: "clean", reason_code: "J5_CLEAN" }
};

/**
 * Stub DecisionClient that has no opinion: it answers the required kinds (J1, J2, J3, J5) with the lowest floor
 * (APPROVE_WITHIN_LIMIT), no category and model_version "no-opinion-stub". The authority records
 * such answers as "skipped" checks and adds no Jev codes or jev_outcome, so the stub can never
 * change a decision, in either direction.
 */
export class NoOpinionDecisionClient implements DecisionClient {
  async isAvailable(): Promise<boolean> {
    return true;
  }

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    const benign = BENIGN[request.kind];
    if (!benign) {
      // J4 and J6 are optional (Should); the authority does not ask them yet.
      return { decision_id: request.decision_id, kind: request.kind, status: "unavailable", reason_code: "JEV_UNAVAILABLE", model_version: NO_OPINION_MODEL_VERSION, latency_ms: 0, replayed: false, synthetic: true };
    }
    return {
      decision_id: request.decision_id,
      kind: request.kind,
      status: "ok",
      label: benign.label,
      confidence: 1,
      threshold: 1,
      outcome_floor: "APPROVE_WITHIN_LIMIT",
      reason_code: benign.reason_code,
      model_version: NO_OPINION_MODEL_VERSION,
      latency_ms: 0,
      replayed: false,
      synthetic: true
    } as DecisionResponse;
  }
}

/** What one Jev call contributes to a decision. */
export interface JevVerdict {
  kind: DecisionKind;
  /** False for the no-opinion stub: nothing from this verdict enters the decision. */
  applied: boolean;
  floor: OutcomeLevel;
  label?: string;
  /** Codes this verdict adds to the decision (raising codes, and informational ones when applied). */
  codes: ReasonCode[];
  model_version: string;
  category?: Category;
  linked_request_ids?: RequestId[];
  check: ReceiptCheck;
}

const LEVELS = new Set<string>(OUTCOME_LATTICE);
const CODES = new Set<string>(REASON_CODE_CATALOGUE.map((e) => e.code));

function unavailable(kind: DecisionKind, strictOwner: boolean): JevVerdict {
  const code: ReasonCode = strictOwner ? "JEV_UNAVAILABLE_STRICT_OWNER" : "JEV_UNAVAILABLE";
  return { kind, applied: true, floor: strictOwner ? "BLOCK" : "NEEDS_MANAGER", codes: [code], model_version: "none", check: { check: `jev.${kind.toLowerCase()}`, result: "fail", reason_code: code } };
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("jev: deadline")), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ask one question. Never throws: every failure is "unavailable", which can only raise. */
export async function askJev(client: DecisionClient, request: DecisionRequest, strictOwner: boolean): Promise<JevVerdict> {
  let response: DecisionResponse;
  try {
    if (!(await withDeadline(client.isAvailable(), request.deadline_ms))) {
      return unavailable(request.kind, strictOwner);
    }
    response = await withDeadline(client.decide(request), request.deadline_ms);
  } catch {
    return unavailable(request.kind, strictOwner);
  }
  if (response === null || typeof response !== "object" || response.decision_id !== request.decision_id || response.kind !== request.kind || response.status !== "ok") {
    return unavailable(request.kind, strictOwner);
  }
  if (!LEVELS.has(response.outcome_floor) || !CODES.has(response.reason_code) || typeof response.model_version !== "string") {
    return unavailable(request.kind, strictOwner);
  }
  const check = `jev.${request.kind.toLowerCase()}`;
  if (response.model_version === NO_OPINION_MODEL_VERSION) {
    return { kind: request.kind, applied: false, floor: "APPROVE_WITHIN_LIMIT", codes: [], model_version: "none", check: { check, result: "skipped" } };
  }
  const verdict: JevVerdict = {
    kind: request.kind,
    applied: true,
    floor: response.outcome_floor,
    label: response.label,
    codes: [response.reason_code],
    model_version: response.model_version,
    check: { check, result: response.outcome_floor === "APPROVE_WITHIN_LIMIT" ? "pass" : "fail", reason_code: response.reason_code }
  };
  if (response.category !== undefined) {
    verdict.category = response.category;
  }
  if (response.linked_request_ids !== undefined) {
    verdict.linked_request_ids = [...response.linked_request_ids];
  }
  return verdict;
}

const APPROVER_FOR: Record<OutcomeLevel, PolicyOutcome["required_approver_role"]> = {
  APPROVE_WITHIN_LIMIT: "none",
  NEEDS_MANAGER: "manager",
  NEEDS_OWNER: "owner",
  ESCALATE_REVIEW: "reviewer",
  BLOCK: "none"
};

/**
 * outcome = strictest(rules_outcome, Jev floors). Returns a new PolicyOutcome with jev_outcome,
 * merged codes and links, versions.model_version and a recomputed decision_digest. The result is
 * never below the rules outcome. `extraCodes` are informational codes from the award step.
 */
export async function combineWithJev(rules: PolicyOutcome, verdicts: readonly JevVerdict[], extraCodes: readonly ReasonCode[] = []): Promise<PolicyOutcome> {
  const applied = verdicts.filter((v) => v.applied);
  const jevOutcome = applied.length > 0 ? strictest(applied.map((v) => v.floor)) : undefined;
  const outcome = strictest([rules.rules_outcome, rules.outcome, ...(jevOutcome ? [jevOutcome] : [])]);
  const codes: ReasonCode[] = [...rules.reason_codes];
  let stepUp = rules.step_up_required;
  // Jev raised the tier to the owner after pre-check: an owner approval always steps up (design §2.3 step 6).
  if (outcome === "NEEDS_OWNER" && rules.stage !== "precheck" && !stepUp) {
    stepUp = true;
    codes.push("STEP_UP_PASSKEY_REQUIRED");
  }
  for (const v of applied) {
    codes.push(...v.codes);
  }
  codes.push(...extraCodes);
  const linked = new Set<RequestId>([...(rules.linked_request_ids ?? []), ...applied.flatMap((v) => v.linked_request_ids ?? [])]);
  const models = [...new Set(applied.map((v) => v.model_version).filter((m) => m !== "none"))];
  const result: Omit<PolicyOutcome, "decision_digest"> = {
    decision_id: rules.decision_id,
    request_id: rules.request_id,
    requisition_id: rules.requisition_id,
    stage: rules.stage,
    outcome,
    rules_outcome: rules.rules_outcome,
    reason_codes: [...new Set(codes)] as PolicyOutcome["reason_codes"],
    required_approver_role: APPROVER_FOR[outcome],
    step_up_required: outcome === "BLOCK" ? false : stepUp,
    quotes_required: rules.quotes_required,
    versions: { ...rules.versions, model_version: models.length > 0 ? models.join("+").slice(0, 80) : "none", contract_version: CONTRACT_VERSION },
    evaluated_at: rules.evaluated_at
  };
  if (jevOutcome !== undefined) {
    result.jev_outcome = jevOutcome;
  }
  if (linked.size > 0) {
    result.linked_request_ids = [...linked].sort();
  }
  return { ...result, decision_digest: await sha256b64u(jcs(result)) };
}
