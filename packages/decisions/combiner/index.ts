/**
 * The stricter-only decision combiner (design §4 decision lattice; build plan §2 WS9).
 *
 *   APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK
 *   final = strictest(rules, Jev)
 *
 * Rules (WS1 policy-guard) decide; Jev can only make an outcome stricter. This module is a
 * protected path (`packages/decisions/combiner*`): any change is Tier B and waits for Chris.
 *
 * What it guarantees, proved by the property tests next to it:
 * - never lowers: the result is at least the rules outcome and at least every Jev floor;
 * - order-independent: shuffling the decisions changes nothing in the result;
 * - idempotent: repeating a decision changes nothing.
 *
 * It is pure: no network, no clock, no model call, no I/O. It is never called from the payment
 * authorization path (the 2-second webhook re-checks the mandate only; no Jev there).
 */
import {
  OUTCOME_LATTICE,
  REASON_CODE_CATALOGUE,
  type DecisionKind,
  type DecisionResponse,
  type OutcomeLevel,
  type ReasonCode,
  type RequestId,
  type Strictest
} from "@spendwrit/contracts";
import { DEFAULT_THETA, SAFETY_KINDS, validateTheta, type ThetaConfig } from "../src/theta.js";

export { SAFETY_KINDS };
const KINDS: readonly DecisionKind[] = ["J1", ...SAFETY_KINDS];

/** Position on the lattice, weakest 0. Throws on anything that is not a lattice level: callers treat a throw as "not approved". */
export function rank(level: OutcomeLevel): number {
  const index = OUTCOME_LATTICE.indexOf(level);
  if (index < 0) {
    throw new TypeError(`not an outcome level: ${String(level)}`);
  }
  return index;
}

function max(a: OutcomeLevel, b: OutcomeLevel): OutcomeLevel {
  return rank(b) > rank(a) ? b : a;
}

/** The contracts' `Strictest`: the highest level among the inputs. */
export const strictest: Strictest = (outcomes) => {
  let best: OutcomeLevel = outcomes[0];
  rank(best);
  for (const level of outcomes) {
    best = max(best, level);
  }
  return best;
};

const CODE_LEVEL: ReadonlyMap<string, OutcomeLevel | null> = new Map(REASON_CODE_CATALOGUE.map((entry) => [entry.code, entry.outcome as OutcomeLevel | null]));
/** Reason codes a Jev answer may carry (catalogue kind "jev"). Any other code makes the answer unusable. */
const JEV_CODES: ReadonlySet<string> = new Set(REASON_CODE_CATALOGUE.filter((entry) => entry.kind === "jev").map((entry) => entry.code));

/** Catalogue level a reason code raises to; null when informational or unknown. */
function catalogueLevel(code: string): OutcomeLevel | null {
  return CODE_LEVEL.get(code) ?? null;
}

export interface CombineOptions {
  /** PolicyInput.flags.strict_owner: Jev unavailable → BLOCK instead of NEEDS_MANAGER. */
  strictOwner: boolean;
  /**
   * θ per kind. The only source of θ: the `threshold` a decision carries is never trusted, so a
   * hand-built or tampered decision can't lower its own bar. Defaults to DEFAULT_THETA.
   */
  theta?: ThetaConfig;
}

export interface JevVerdict {
  floor: OutcomeLevel;
  reason_codes: ReasonCode[];
  unavailable: boolean;
}

function isUsableOk(d: DecisionResponse): d is Extract<DecisionResponse, { status: "ok" }> {
  if (d === null || typeof d !== "object") {
    return false;
  }
  const r = d as unknown as Partial<Record<string, unknown>>;
  return (
    r.status === "ok" &&
    typeof r.confidence === "number" &&
    Number.isFinite(r.confidence) &&
    r.confidence >= 0 &&
    r.confidence <= 1 &&
    typeof r.threshold === "number" &&
    Number.isFinite(r.threshold) &&
    r.threshold >= 0 &&
    r.threshold <= 1 &&
    typeof r.outcome_floor === "string" &&
    (OUTCOME_LATTICE as readonly string[]).includes(r.outcome_floor) &&
    typeof r.reason_code === "string" &&
    JEV_CODES.has(r.reason_code) &&
    typeof r.kind === "string" &&
    (KINDS as readonly string[]).includes(r.kind)
  );
}

function unavailableVerdict(options: CombineOptions, reported?: unknown): JevVerdict {
  const strict = options.strictOwner || reported === "JEV_UNAVAILABLE_STRICT_OWNER";
  return strict
    ? { floor: "BLOCK", reason_codes: ["JEV_UNAVAILABLE_STRICT_OWNER"], unavailable: true }
    : { floor: "NEEDS_MANAGER", reason_codes: ["JEV_UNAVAILABLE"], unavailable: true };
}

/**
 * The floor one Jev answer asks for. Defensive: it re-derives what it can rather than trusting the
 * client. An unusable answer (malformed, unknown kind, a code that isn't a Jev code, bad confidence)
 * counts as unavailable, which sends the request to a human, and any valid level it still names only
 * raises that. A floor is never below its reason code's catalogue level, and a safety decision
 * under θ (from the config, never from the decision) is at least ESCALATE_REVIEW.
 */
export function jevVerdict(decision: DecisionResponse, options: CombineOptions): JevVerdict {
  if (!isUsableOk(decision)) {
    const raw = decision as { reason_code?: unknown; outcome_floor?: unknown } | null;
    const verdict = unavailableVerdict(options, raw?.reason_code);
    // Unusable, but whatever level it claimed or its code stands for still counts as a raise.
    if (typeof raw?.outcome_floor === "string" && (OUTCOME_LATTICE as readonly string[]).includes(raw.outcome_floor)) {
      verdict.floor = max(verdict.floor, raw.outcome_floor as OutcomeLevel);
    }
    const claimed = typeof raw?.reason_code === "string" ? catalogueLevel(raw.reason_code) : null;
    if (claimed !== null) {
      verdict.floor = max(verdict.floor, claimed);
    }
    return verdict;
  }
  let floor: OutcomeLevel = decision.outcome_floor;
  const codes: ReasonCode[] = [decision.reason_code];
  const codeLevel = catalogueLevel(decision.reason_code);
  if (codeLevel !== null) {
    floor = max(floor, codeLevel);
  }
  const theta = (options.theta ?? DEFAULT_THETA).kinds[decision.kind].theta;
  if (SAFETY_KINDS.includes(decision.kind) && decision.confidence < theta) {
    floor = max(floor, "ESCALATE_REVIEW");
    if (decision.reason_code !== "JEV_LOW_CONFIDENCE") {
      codes.push("JEV_LOW_CONFIDENCE");
    }
  }
  return { floor, reason_codes: codes, unavailable: false };
}

/** What Jev already said about this purchase at an earlier stage. It can only raise, like any answer. */
export interface EarlierJev {
  outcome: OutcomeLevel;
  reason_codes: readonly ReasonCode[];
  linked_request_ids?: readonly RequestId[];
}

export interface CombineInput {
  /** The rules outcome from policy-guard (PolicyOutcome.rules_outcome). */
  rules: OutcomeLevel;
  /** Jev answers for this stage, in any order. */
  decisions: readonly DecisionResponse[];
  /** Kinds that had to be decided at this stage. A kind with no answer counts as Jev unavailable. */
  expectedKinds?: readonly DecisionKind[];
  /** The pre-check's Jev result, so that choosing a supplier can't drop a warning or an outage. */
  earlier?: EarlierJev;
  strictOwner: boolean;
  /** θ config (validated here); the decisions' own `threshold` fields are ignored. Defaults to DEFAULT_THETA. */
  theta?: ThetaConfig;
}

export interface CombinedOutcome {
  /** strictest(rules, Jev). */
  outcome: OutcomeLevel;
  rules_outcome: OutcomeLevel;
  /** Strictest Jev floor; absent when no Jev decision was expected or given. */
  jev_outcome?: OutcomeLevel;
  /** Jev reason codes only (the rules' codes stay with the PolicyOutcome), strictest first, then by code. */
  reason_codes: ReasonCode[];
  linked_request_ids: RequestId[];
  /** True when supplier free text must stay quarantined: J5 said suspicious, was unsure, or did not answer. */
  quarantine_free_text: boolean;
  jev_unavailable: boolean;
}

/** final = strictest(rules, Jev). Jev can only raise. */
export function combine(input: CombineInput): CombinedOutcome {
  const options: CombineOptions = { strictOwner: input.strictOwner, theta: validateTheta(input.theta ?? DEFAULT_THETA) };
  const rules = input.rules;
  rank(rules);

  const verdicts: Array<{ kind: DecisionKind | undefined; verdict: JevVerdict; decision: DecisionResponse | undefined }> = [];
  const answered = new Set<string>();
  for (const decision of input.decisions) {
    const kind = (decision as { kind?: DecisionKind } | null)?.kind;
    if (kind !== undefined) {
      answered.add(kind);
    }
    verdicts.push({ kind, verdict: jevVerdict(decision, options), decision });
  }
  for (const kind of input.expectedKinds ?? []) {
    if (!answered.has(kind)) {
      verdicts.push({ kind, verdict: unavailableVerdict(options), decision: undefined });
    }
  }

  if (input.earlier !== undefined) {
    rank(input.earlier.outcome);
  }
  let outcome = rules;
  let jev: OutcomeLevel | undefined;
  const codes = new Set<ReasonCode>();
  const linked = new Set<RequestId>();
  let quarantine = false;
  let unavailable = false;
  for (const { kind, verdict, decision } of verdicts) {
    outcome = max(outcome, verdict.floor);
    jev = jev === undefined ? verdict.floor : max(jev, verdict.floor);
    for (const code of verdict.reason_codes) {
      codes.add(code);
    }
    unavailable ||= verdict.unavailable;
    if (decision !== undefined && isUsableOk(decision)) {
      for (const id of decision.linked_request_ids ?? []) {
        linked.add(id);
      }
    }
    if (kind === "J5") {
      const clean = decision !== undefined && isUsableOk(decision) && decision.label === "clean" && !verdict.reason_codes.includes("JEV_LOW_CONFIDENCE");
      quarantine ||= !clean;
    }
  }

  if (input.earlier !== undefined) {
    outcome = max(outcome, input.earlier.outcome);
    jev = jev === undefined ? input.earlier.outcome : max(input.earlier.outcome, jev);
    for (const code of input.earlier.reason_codes) {
      if (JEV_CODES.has(code)) {
        codes.add(code);
      }
    }
    for (const id of input.earlier.linked_request_ids ?? []) {
      linked.add(id);
    }
  }

  const levelRank = (code: ReasonCode): number => {
    const level = catalogueLevel(code);
    return level === null ? -1 : rank(level);
  };
  const reason_codes = [...codes].sort((a, b) => levelRank(b) - levelRank(a) || (a < b ? -1 : a > b ? 1 : 0));

  const result: CombinedOutcome = {
    outcome,
    rules_outcome: rules,
    reason_codes,
    linked_request_ids: [...linked].sort(),
    quarantine_free_text: quarantine,
    jev_unavailable: unavailable
  };
  if (jev !== undefined) {
    result.jev_outcome = jev;
  }
  return result;
}
