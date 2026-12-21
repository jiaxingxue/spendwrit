/**
 * Mock DecisionClient driven by recorded decisions (recorded-decision replay).
 *
 * Used in CI, in previews (no Jev key there), and on the live site in zero-key replay once the
 * $20 Jev cap is reached (design §4 "LLM spend"). A recording is looked up by the request's kind and
 * input (canonical JSON), not by its IDs, so the same purchase text replays the same decision.
 * Every recorded answer goes through the same interpretation and θ as a live answer. No recording →
 * "unavailable" → human review. It makes no network call and no model call.
 */
import type { DecisionClient, DecisionKind, DecisionRequest, DecisionResponse } from "@spendwrit/contracts";
import { interpret, unavailable, type JevRawAnswer } from "./interpret.js";
import { DEFAULT_THETA, validateTheta, type ThetaConfig } from "./theta.js";

export interface RecordedDecision {
  recording_id: string;
  /** Where it came from. Until Batch C every recording is hand-written synthetic data, not a live Jev answer. */
  source: string;
  model_version: string;
  latency_ms: number;
  /** The request it answers: kind and input only (IDs and timestamps don't take part in matching). */
  request: { kind: DecisionKind; input: unknown };
  /** The raw Jev answer, or null for a recorded outage (timeout, error). */
  answer: JevRawAnswer | null;
  /** Test-only: what SpendWrit should make of this answer. Ignored by the client. */
  expected?: Record<string, unknown>;
  synthetic: true;
}

/** Deterministic JSON: object keys sorted at every depth, arrays kept in order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function recordingKey(kind: DecisionKind, input: unknown): string {
  return `${kind}:${canonicalJson(input)}`;
}

export class RecordingError extends Error {
  override name = "RecordingError";
}

export interface ReplayClientOptions {
  recordings: readonly RecordedDecision[];
  theta?: ThetaConfig;
  strictOwner?: boolean;
}

export interface ReplayClient extends DecisionClient {
  /** How many recordings are loaded. */
  readonly size: number;
}

export function createReplayClient(options: ReplayClientOptions): ReplayClient {
  const theta = validateTheta(options.theta ?? DEFAULT_THETA);
  const strictOwner = options.strictOwner ?? false;
  const byKey = new Map<string, RecordedDecision>();
  for (const recording of options.recordings) {
    if (recording.synthetic !== true) {
      throw new RecordingError(`recording ${recording.recording_id} is not marked synthetic`);
    }
    const key = recordingKey(recording.request.kind, recording.request.input);
    const existing = byKey.get(key);
    if (existing !== undefined && canonicalJson(existing) !== canonicalJson(recording)) {
      throw new RecordingError(`recordings ${existing.recording_id} and ${recording.recording_id} answer the same request differently`);
    }
    byKey.set(key, recording);
  }

  return {
    size: byKey.size,

    async isAvailable(): Promise<boolean> {
      return byKey.size > 0;
    },

    async decide(request: DecisionRequest): Promise<DecisionResponse> {
      const recording = byKey.get(recordingKey(request.kind, request.input));
      if (recording === undefined) {
        return unavailable(request, { strictOwner, model_version: "replay-no-recording", latency_ms: 0, replayed: false });
      }
      const ctx = { theta, strictOwner, model_version: recording.model_version, latency_ms: recording.latency_ms, replayed: true };
      if (recording.answer === null) {
        return unavailable(request, ctx);
      }
      return interpret(request, recording.answer, ctx);
    }
  };
}
