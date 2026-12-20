/**
 * The decision lattice (design §4), weakest first:
 * APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK.
 * This constant is data (the order), not combiner logic.
 */
export const OUTCOME_LATTICE = ["APPROVE_WITHIN_LIMIT", "NEEDS_MANAGER", "NEEDS_OWNER", "ESCALATE_REVIEW", "BLOCK"] as const;

export type OutcomeLevel = (typeof OUTCOME_LATTICE)[number];

/**
 * Signature only. final = strictest(rules, Jev): returns the highest level in
 * OUTCOME_LATTICE among the inputs. Jev can only raise. Implemented by WS9
 * (`packages/decisions`); WS1 and WS4 call it. No implementation lives in contracts.
 */
export type Strictest = (outcomes: readonly [OutcomeLevel, ...OutcomeLevel[]]) => OutcomeLevel;
