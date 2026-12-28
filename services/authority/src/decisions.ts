/**
 * Asks the outside decision check (Jev) and applies its answers (design §4 decision lattice). What an
 * answer means, and "strictest wins", live in @spendwrit/decisions combine(); nothing here re-derives
 * them. Rules here:
 *   - Jev can only raise: its floor joins the rules outcome through combine(), never replaces it.
 *   - Unavailable (health check false, timeout, error, or a malformed answer) → at least
 *     NEEDS_MANAGER (JEV_UNAVAILABLE); with strict_owner → BLOCK (JEV_UNAVAILABLE_STRICT_OWNER).
 *   - Jev never sees keys, never approves, and its free-text inputs never reach the policy input.
 */
import {
  CONTRACT_VERSION,
  type Category,
  type DecisionClient,
  type DecisionKind,
  type DecisionRequest,
  type DecisionResponse,
  type OutcomeLevel,
  type PolicyOutcome,
  type ReasonCode,
  type ReceiptCheck
} from "@spendwrit/contracts";
import { combine, jevVerdict, type EarlierJev } from "@spendwrit/decisions";
import { jcs, orderCodes, sha256b64u, strictest } from "@spendwrit/policy-guard";

/** model_version the stub reports; a response carrying it is "no opinion" and changes nothing. */
export const NO_OPINION_MODEL_VERSION = "no-opinion-stub";

const BENIGN: Partial<Record<DecisionKind, { label: string; reason_code: ReasonCode }>> = {
  J1: { label: "categorized", reason_code: "J1_CATEGORY_ASSIGNED" },
  J2: { label: "no_split_intent", reason_code: "J2_NO_SPLIT_INTENT" },
  J3: { label: "match", reason_code: "J3_MATCH" },
  J5: { label: "clean", reason_code: "J5_CLEAN" }
};

/**
 * The client for checks that are off or not connected. It answers the required kinds (J1, J2, J3, J5)
 * with the lowest floor (APPROVE_WITHIN_LIMIT), no category and model_version "no-opinion-stub". The
 * authority records such answers as "skipped" checks and adds no Jev codes or jev_outcome, so the
 * stub can never change a decision, in either direction.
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

/** One answered question. */
export interface JevAnswer {
  kind: DecisionKind;
  /** Null when the check is off or not connected: nothing from it enters the decision. */
  response: DecisionResponse | null;
  /** Absent when skipped or unavailable. */
  label?: string;
  category?: Category;
  codes: ReasonCode[];
  check: ReceiptCheck;
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("jev: deadline")), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

async function ask(client: DecisionClient, request: DecisionRequest): Promise<DecisionResponse> {
  try {
    if (await withDeadline(client.isAvailable(), request.deadline_ms)) {
      const response = await withDeadline(client.decide(request), request.deadline_ms);
      if (response?.decision_id === request.decision_id && response.kind === request.kind && typeof response.model_version === "string") return response;
    }
  } catch {
    // An error or a missed deadline is "unavailable" below.
  }
  return { decision_id: request.decision_id, kind: request.kind, status: "unavailable", reason_code: "JEV_UNAVAILABLE", model_version: "none", latency_ms: 0, replayed: false, synthetic: true };
}

/** Ask one question. Never throws: every failure is "unavailable", which can only raise. */
export async function askJev(client: DecisionClient, request: DecisionRequest, strictOwner: boolean): Promise<JevAnswer> {
  const { kind } = request;
  const check = `jev.${kind.toLowerCase()}`;
  const response = await ask(client, request);
  if (response.status === "ok" && response.model_version === NO_OPINION_MODEL_VERSION) {
    return { kind, response: null, codes: [], check: { check, result: "skipped" } };
  }
  const verdict = jevVerdict(response, { strictOwner });
  const answer: JevAnswer = { kind, response, codes: verdict.reason_codes, check: { check, result: verdict.floor === "APPROVE_WITHIN_LIMIT" && !verdict.reason_codes.includes("J5_INJECTION_QUARANTINED") ? "pass" : "fail", reason_code: verdict.reason_codes[0]! } };
  if (!verdict.unavailable && response.status === "ok") {
    answer.label = response.label;
    if (response.category !== undefined) answer.category = response.category;
  }
  return answer;
}

const APPROVER_FOR: Record<OutcomeLevel, PolicyOutcome["required_approver_role"]> = {
  APPROVE_WITHIN_LIMIT: "none",
  NEEDS_MANAGER: "manager",
  NEEDS_OWNER: "owner",
  ESCALATE_REVIEW: "reviewer",
  BLOCK: "none"
};

async function digested(outcome: Omit<PolicyOutcome, "decision_digest">): Promise<PolicyOutcome> {
  return { ...outcome, decision_digest: await sha256b64u(jcs(outcome)) };
}

/** One rules outcome for a purchase checked under several categories: the strictest, with every reason. */
export async function mergeRules(outcomes: readonly [PolicyOutcome, ...PolicyOutcome[]]): Promise<PolicyOutcome> {
  if (outcomes.length === 1) return outcomes[0];
  const level = strictest(outcomes.map((o) => o.outcome));
  const top: Partial<PolicyOutcome> & Omit<PolicyOutcome, "decision_digest"> = { ...outcomes.find((o) => o.outcome === level)! };
  delete top.decision_digest;
  const linked = [...new Set(outcomes.flatMap((o) => o.linked_request_ids ?? []))].sort();
  return digested({
    ...top,
    rules_outcome: level,
    reason_codes: orderCodes(outcomes.flatMap((o) => o.reason_codes)) as PolicyOutcome["reason_codes"],
    step_up_required: level !== "BLOCK" && outcomes.some((o) => o.step_up_required),
    quotes_required: Math.max(...outcomes.map((o) => o.quotes_required)),
    ...(linked.length > 0 ? { linked_request_ids: linked } : {})
  });
}

/** What Jev said at the pre-check, for the award. Undefined when it was off or not connected. */
function earlierJev(precheck: PolicyOutcome | undefined): EarlierJev | undefined {
  if (precheck?.jev_outcome === undefined) return undefined;
  // The rules' own split links are worked out afresh at the award, now that the supplier is known.
  const links = precheck.reason_codes.includes("SPLIT_DISGUISED_J2") ? (precheck.linked_request_ids ?? []) : [];
  return { outcome: precheck.jev_outcome, reason_codes: precheck.reason_codes, linked_request_ids: links };
}

export interface ApplyOptions {
  strictOwner: boolean;
  /** Informational codes from the award step. */
  extraCodes?: readonly ReasonCode[];
  /** The pre-check's decision. Its Jev result still counts when a supplier is chosen. */
  precheck?: PolicyOutcome;
  /** Jev left out a quote without being sure: at least a review. */
  unsureExclusion?: boolean;
}

/**
 * The rules outcome with Jev's answers applied. Returns a new PolicyOutcome with jev_outcome, merged
 * codes and links, versions.model_version and a recomputed decision_digest. The result is never
 * below the rules outcome.
 */
export async function applyJev(rules: PolicyOutcome, answers: readonly JevAnswer[], options: ApplyOptions): Promise<PolicyOutcome> {
  const { strictOwner, extraCodes = [], precheck, unsureExclusion = false } = options;
  const responses = answers.flatMap((a) => (a.response ? [a.response] : []));
  const earlier = earlierJev(precheck);
  const known: EarlierJev | undefined = unsureExclusion
    ? { outcome: strictest([earlier?.outcome ?? "APPROVE_WITHIN_LIMIT", "ESCALATE_REVIEW"]), reason_codes: [...(earlier?.reason_codes ?? []), "JEV_LOW_CONFIDENCE"], linked_request_ids: earlier?.linked_request_ids ?? [] }
    : earlier;
  const combined = combine({ rules: strictest([rules.rules_outcome, rules.outcome]), decisions: responses, strictOwner, ...(known ? { earlier: known } : {}) });
  const { outcome } = combined;
  const codes: ReasonCode[] = [...rules.reason_codes];
  let stepUp = rules.step_up_required;
  // Jev raised the tier to the owner after pre-check: an owner approval always steps up (design §2.3 step 6).
  // What Jev gave to the owner, such as a split, stays the owner's when a further doubt sends it to review.
  const owners = outcome === "ESCALATE_REVIEW" && combined.reason_codes.some((c) => c === "SPLIT_DISGUISED_J2" || c === "J6_TIER_RAISED");
  if ((outcome === "NEEDS_OWNER" || owners) && rules.stage !== "precheck" && !stepUp) {
    stepUp = true;
    codes.push("STEP_UP_PASSKEY_REQUIRED");
  }
  codes.push(...combined.reason_codes, ...extraCodes);
  const linked = [...new Set([...(rules.linked_request_ids ?? []), ...combined.linked_request_ids])].sort();
  const models = [...new Set([...(earlier ? [precheck!.versions.model_version] : []), ...responses.filter((r) => r.status === "ok").map((r) => r.model_version)])].filter((m) => m !== "none");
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
  if (combined.jev_outcome !== undefined) result.jev_outcome = combined.jev_outcome;
  if (linked.length > 0) result.linked_request_ids = linked;
  return digested(result);
}
