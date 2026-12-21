/**
 * θ (theta) config: the confidence threshold per decision kind (design §4, §6).
 *
 * Below θ on a safety decision the outcome is at least ESCALATE_REVIEW. θ is data, never agent
 * instructions. The values here are PROVISIONAL defaults for build and replay; they are re-chosen on
 * WS10's calibration split so escalations stay within the daily approval budget (build plan Day 13,
 * "WS9 θ under approval budget"), and only ever on the calibration split, never the hold-out.
 */
import type { DecisionKind } from "@spendwrit/contracts";

/**
 * Kinds where low confidence must go to a human (design §4: "low confidence on a safety decision →
 * ESCALATE_REVIEW"). Fixed in code: no θ config or decision can switch it off.
 */
export const SAFETY_KINDS: readonly DecisionKind[] = Object.freeze(["J2", "J3", "J4", "J5", "J6"]);

export interface ThetaEntry {
  /** Confidence threshold in [0, 1]. */
  theta: number;
  /** Low confidence on a safety decision → ESCALATE_REVIEW. */
  safety: boolean;
}

export interface ThetaConfig {
  version: string;
  /** Escalations a day the owner and manager are willing to review; θ is tuned to stay within it. */
  daily_escalation_budget: number;
  /** Low-risk escalations are batched into one daily review instead of one card each. */
  batch_low_risk_daily: boolean;
  kinds: Record<DecisionKind, ThetaEntry>;
}

export const DEFAULT_THETA: ThetaConfig = Object.freeze({
  version: "theta-0.1.0-provisional",
  daily_escalation_budget: 5,
  batch_low_risk_daily: true,
  kinds: Object.freeze({
    J1: Object.freeze({ theta: 0.6, safety: false }),
    J2: Object.freeze({ theta: 0.7, safety: true }),
    J3: Object.freeze({ theta: 0.8, safety: true }),
    J4: Object.freeze({ theta: 0.8, safety: true }),
    J5: Object.freeze({ theta: 0.8, safety: true }),
    J6: Object.freeze({ theta: 0.7, safety: true })
  })
}) as ThetaConfig;

export class ThetaConfigError extends Error {
  override name = "ThetaConfigError";
}

const KINDS: readonly DecisionKind[] = ["J1", "J2", "J3", "J4", "J5", "J6"];

/**
 * Checks a θ config and returns it frozen. Throws on a θ outside [0, 1], a missing kind, or a kind
 * the combiner treats as safety marked otherwise (a config can't switch off low-confidence review).
 */
export function validateTheta(config: ThetaConfig): ThetaConfig {
  if (typeof config.version !== "string" || config.version.length === 0) {
    throw new ThetaConfigError("theta config needs a version");
  }
  if (!Number.isInteger(config.daily_escalation_budget) || config.daily_escalation_budget < 0) {
    throw new ThetaConfigError("daily_escalation_budget must be a non-negative integer");
  }
  for (const kind of KINDS) {
    const entry = config.kinds[kind];
    if (entry === undefined) {
      throw new ThetaConfigError(`theta config has no entry for ${kind}`);
    }
    if (typeof entry.theta !== "number" || !Number.isFinite(entry.theta) || entry.theta < 0 || entry.theta > 1) {
      throw new ThetaConfigError(`theta for ${kind} must be a number in [0, 1]`);
    }
    if (SAFETY_KINDS.includes(kind) && entry.safety !== true) {
      throw new ThetaConfigError(`${kind} is a safety decision; its low-confidence review can't be turned off`);
    }
  }
  return Object.freeze({ ...config, kinds: Object.freeze({ ...config.kinds }) });
}
