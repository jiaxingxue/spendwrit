/**
 * Strictest-wins over the decision lattice (design §4). This is the rules-side combiner used
 * inside policy-guard; WS9's `Strictest` combines rules with Jev and must agree with it.
 */
import { OUTCOME_LATTICE, REASON_CODE_CATALOGUE, type OutcomeLevel, type ReasonCode } from "@spendwrit/contracts";

export function rank(level: OutcomeLevel): number {
  return OUTCOME_LATTICE.indexOf(level);
}

/** The highest level among the inputs; APPROVE_WITHIN_LIMIT for an empty list. */
export function strictest(levels: Iterable<OutcomeLevel>): OutcomeLevel {
  let best: OutcomeLevel = "APPROVE_WITHIN_LIMIT";
  for (const level of levels) {
    if (rank(level) > rank(best)) {
      best = level;
    }
  }
  return best;
}

const CODE_LEVEL: ReadonlyMap<ReasonCode, OutcomeLevel | null> = new Map(REASON_CODE_CATALOGUE.map((entry) => [entry.code, entry.outcome as OutcomeLevel | null]));

/** The lattice level a code raises a decision to at least (catalogue data), or null if informational. */
export function levelOf(code: ReasonCode): OutcomeLevel | null {
  const level = CODE_LEVEL.get(code);
  if (level === undefined) {
    throw new Error(`unknown reason code ${code}`);
  }
  return level;
}

/** Outcome from a set of reason codes: strictest of their catalogue levels. */
export function outcomeOf(codes: Iterable<ReasonCode>): OutcomeLevel {
  const levels: OutcomeLevel[] = [];
  for (const code of codes) {
    const level = levelOf(code);
    if (level !== null) {
      levels.push(level);
    }
  }
  return strictest(levels);
}
