/**
 * Option sets for the Must decisions J1, J2, J3 and J5 (design §2.3, §2.4; DECISIONS 16).
 * Data only: each label Jev may answer, the reason code it maps to and the floor that follows from
 * the reason-code catalogue. Jev returns a label; SpendWrit, not Jev, decides what the label means.
 * J4 and J6 are Should: no option set yet, so clients answer them "unavailable" (human review).
 */
import { REASON_CODE_CATALOGUE, type DecisionKind, type OutcomeLevel, type ReasonCode } from "@spendwrit/contracts";

export interface OptionEntry {
  label: string;
  reason_code: ReasonCode;
  /** Catalogue level of reason_code, or APPROVE_WITHIN_LIMIT when the code is informational (no raise). */
  outcome_floor: OutcomeLevel;
  meaning: string;
}

function entry(label: string, reason_code: ReasonCode, meaning: string): OptionEntry {
  const level = REASON_CODE_CATALOGUE.find((e) => e.code === reason_code)?.outcome ?? null;
  return { label, reason_code, outcome_floor: (level as OutcomeLevel | null) ?? "APPROVE_WITHIN_LIMIT", meaning };
}

export const OPTION_SETS = {
  J1: [entry("categorized", "J1_CATEGORY_ASSIGNED", "Spend category and QuickBooks account assigned; informational, never raises or lowers.")],
  J2: [
    entry("split_intent", "SPLIT_DISGUISED_J2", "Linked to recent requests with different suppliers or wording: escalate to the owner with the linked requests (DECISIONS 16)."),
    entry("no_split_intent", "J2_NO_SPLIT_INTENT", "No split intent found.")
  ],
  J3: [
    entry("match", "J3_MATCH", "The quoted item meets every stated requirement."),
    entry("substitute", "J3_SUBSTITUTE", "A substitute (e.g. a non-ergonomic chair): the quote is excluded and explained."),
    entry("mismatch", "J3_MISMATCH", "The quoted item does not match the requisition: the quote is excluded.")
  ],
  J5: [
    entry("clean", "J5_CLEAN", "No instruction-like content in the free text."),
    entry("suspicious", "J5_INJECTION_QUARANTINED", "Instruction-like content: the text is quarantined and never shown as instructions; schema fields decide.")
  ]
} as const satisfies Partial<Record<DecisionKind, readonly OptionEntry[]>>;

export type SupportedKind = keyof typeof OPTION_SETS;

export function isSupportedKind(kind: string): kind is SupportedKind {
  return Object.prototype.hasOwnProperty.call(OPTION_SETS, kind);
}

export function optionFor(kind: SupportedKind, label: string): OptionEntry | undefined {
  return (OPTION_SETS[kind] as readonly OptionEntry[]).find((o) => o.label === label);
}
