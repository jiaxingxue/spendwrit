/**
 * Turns a raw Jev answer into a contract DecisionResponse. Shared by the live client shell and the
 * replay client, so a recorded decision is treated exactly as a live one would be.
 *
 * Jev only ever contributes a label from the kind's option set and a confidence. SpendWrit maps the
 * label to a reason code and floor (option-sets.ts) and applies θ. Anything Jev sends that doesn't fit
 * (unknown label, bad confidence, unknown category, a linked request it wasn't shown) makes the answer
 * "unavailable", which sends the purchase to a human.
 */
import {
  OUTCOME_LATTICE,
  type Category,
  type DecisionRequest,
  type DecisionResponse,
  type OutcomeLevel,
  type RequestId
} from "@spendwrit/contracts";
import { isSupportedKind, optionFor } from "./option-sets.js";
import { SAFETY_KINDS, type ThetaConfig } from "./theta.js";

/** What a Jev call (or a recording of one) gives back, before SpendWrit interprets it. */
export interface JevRawAnswer {
  label: string;
  /** Calibrated probability of the label, 0 to 1. */
  confidence: number;
  /** J1 only. */
  category?: string;
  /** J1 only: QuickBooks account name. */
  ledger_account?: string;
  /** J2 only: which of the request's `recent` requests it links to. */
  linked_request_ids?: string[];
}

export interface InterpretContext {
  theta: ThetaConfig;
  strictOwner: boolean;
  model_version: string;
  latency_ms: number;
  replayed: boolean;
}

const CATEGORIES: readonly Category[] = ["office_furniture", "it_equipment", "general_supplies", "baking_ingredients", "packaging", "services", "other"];

export function unavailable(request: Pick<DecisionRequest, "decision_id" | "kind">, ctx: Omit<InterpretContext, "theta">): DecisionResponse {
  return {
    decision_id: request.decision_id,
    kind: request.kind,
    status: "unavailable",
    reason_code: ctx.strictOwner ? "JEV_UNAVAILABLE_STRICT_OWNER" : "JEV_UNAVAILABLE",
    model_version: ctx.model_version,
    latency_ms: Math.max(0, Math.round(ctx.latency_ms)),
    replayed: ctx.replayed,
    synthetic: true
  };
}

function raise(a: OutcomeLevel, b: OutcomeLevel): OutcomeLevel {
  return OUTCOME_LATTICE.indexOf(b) > OUTCOME_LATTICE.indexOf(a) ? b : a;
}

export function interpret(request: DecisionRequest, raw: unknown, ctx: InterpretContext): DecisionResponse {
  const down = () => unavailable(request, ctx);
  if (!isSupportedKind(request.kind) || raw === null || typeof raw !== "object") {
    return down();
  }
  const answer = raw as Partial<JevRawAnswer>;
  if (typeof answer.label !== "string" || typeof answer.confidence !== "number" || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
    return down();
  }
  const option = optionFor(request.kind, answer.label);
  if (option === undefined) {
    return down();
  }
  const theta = ctx.theta.kinds[request.kind];
  let floor = option.outcome_floor;
  // Safety comes from the code's own SAFETY_KINDS, never from the config's `safety` flag.
  if (SAFETY_KINDS.includes(request.kind) && answer.confidence < theta.theta) {
    floor = raise(floor, "ESCALATE_REVIEW");
  }

  const base = {
    decision_id: request.decision_id,
    kind: request.kind,
    status: "ok" as const,
    label: option.label,
    confidence: answer.confidence,
    threshold: theta.theta,
    outcome_floor: floor,
    reason_code: option.reason_code,
    model_version: ctx.model_version,
    latency_ms: Math.max(0, Math.round(ctx.latency_ms)),
    replayed: ctx.replayed,
    synthetic: true as const
  };

  if (request.kind === "J1") {
    const category = answer.category as Category | undefined;
    const account = answer.ledger_account;
    if (category === undefined || !CATEGORIES.includes(category) || typeof account !== "string" || account.length < 1 || account.length > 100) {
      return down();
    }
    // An unsure category is no answer: a person approves, and the category isn't used.
    if (answer.confidence < theta.theta) {
      return down();
    }
    return { ...base, category, ledger_account: account } as DecisionResponse;
  }

  if (request.kind === "J2") {
    const shown = new Set<string>(request.input.recent.map((r) => r.request_id));
    const ids = answer.linked_request_ids ?? [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !shown.has(id))) {
      return down();
    }
    const linked = [...new Set(ids)] as RequestId[];
    return (linked.length > 0 ? { ...base, linked_request_ids: linked } : base) as DecisionResponse;
  }

  return base as DecisionResponse;
}
