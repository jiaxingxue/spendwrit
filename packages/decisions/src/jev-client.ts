/**
 * The live DecisionClient. The call itself is an injected transport (transport.ts); without one, every
 * decision is "unavailable", which routes the purchase to a human (at least NEEDS_MANAGER;
 * strict-owner: BLOCK).
 *
 * The client never approves and never lowers an outcome; its outcome_floor only feeds the combiner.
 * It is called from the authority's pre-check and quote checks, never from the payment
 * authorization webhook (the 2-second path has no Jev).
 */
import type { DecisionClient, DecisionRequest, DecisionResponse } from "@spendwrit/contracts";
import { interpret, unavailable, type JevRawAnswer } from "./interpret.js";
import { MODEL_VERSION } from "./provider.js";
import { isSupportedKind } from "./option-sets.js";
import { DEFAULT_THETA, validateTheta, type ThetaConfig } from "./theta.js";

/** One Jev call. Resolves to the raw answer; rejects or times out → unavailable. */
export type JevTransport = (request: DecisionRequest, signal: AbortSignal) => Promise<JevRawAnswer | unknown>;

export interface JevClientOptions {
  /** Absent: every decision is unavailable. */
  transport?: JevTransport;
  theta?: ThetaConfig;
  /** PolicyInput.flags.strict_owner. */
  strictOwner?: boolean;
  /** Model and question version, recorded on every response and receipt. */
  modelVersion?: string;
  /** Injected for tests; defaults to Date.now. */
  now?: () => number;
}

const TIMED_OUT: unique symbol = Symbol("timed out");

export function createJevClient(options: JevClientOptions = {}): DecisionClient {
  const theta = validateTheta(options.theta ?? DEFAULT_THETA);
  const strictOwner = options.strictOwner ?? false;
  const model_version = options.modelVersion ?? MODEL_VERSION;
  const now = options.now ?? Date.now;
  const transport = options.transport;

  return {
    async isAvailable(): Promise<boolean> {
      return transport !== undefined;
    },

    async decide(request: DecisionRequest): Promise<DecisionResponse> {
      const started = now();
      const ctx = { theta, strictOwner, model_version, replayed: false };
      if (transport === undefined || !isSupportedKind(request.kind)) {
        return unavailable(request, { ...ctx, latency_ms: 0 });
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), request.deadline_ms);
      });
      try {
        const raw = await Promise.race([transport(request, controller.signal), deadline]);
        if (raw === TIMED_OUT) {
          controller.abort();
          return unavailable(request, { ...ctx, latency_ms: now() - started });
        }
        return interpret(request, raw, { ...ctx, latency_ms: now() - started });
      } catch {
        return unavailable(request, { ...ctx, latency_ms: now() - started });
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
