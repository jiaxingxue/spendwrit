/**
 * Which DecisionClient this deployment runs. One switch, JEV_MODE, with no default but off:
 *
 *   off (or unset)  nothing is asked; every check is recorded as skipped
 *   recorded        recorded decisions, no network; refused in production
 *   live            the outside decision service, with the Worker secret JEV_API_KEY
 *
 * Any other value, a missing key or the spending cap makes connected checks "unavailable", so a
 * person must approve. A check that isn't in CONNECTED is skipped in every mode.
 */
import type { DecisionClient, DecisionKind } from "@spendwrit/contracts";
import { createJevClient, createProviderTransport, createReplayClient, NANOS_PER_USD, RECORDED_DECISIONS, type SpendGuard } from "@spendwrit/decisions";
import type { D1DatabaseLike } from "./d1.js";
import { NoOpinionDecisionClient } from "./decisions.js";

export const CONNECTED: readonly DecisionKind[] = ["J1", "J2", "J3", "J5"];

/** $19 of the $20 total. The other $1 is for the hand-started live tests, which count separately. */
export const SPEND_CAP_NANOS = 19 * NANOS_PER_USD;

export interface DecisionServiceEnv {
  JEV_MODE?: string;
  /** Worker secret (never in wrangler config). */
  JEV_API_KEY?: string;
}

export class D1SpendGuard implements SpendGuard {
  constructor(
    private readonly db: D1DatabaseLike,
    private readonly cap = SPEND_CAP_NANOS
  ) {}

  /** One conditional write, so calls at the same moment can't pass the cap together. */
  async reserve(nanos: number): Promise<boolean> {
    const result = await this.db.prepare("UPDATE decision_service_spend SET spent_nanos = spent_nanos + ? WHERE id = 1 AND spent_nanos + ? <= ?").bind(nanos, nanos, this.cap).run();
    return result.meta.changes === 1;
  }

  async settle(reserved: number, actual: number): Promise<void> {
    await this.db.prepare("UPDATE decision_service_spend SET spent_nanos = MAX(0, spent_nanos - ? + ?) WHERE id = 1").bind(reserved, actual).run();
  }

  async spent(): Promise<number> {
    return (await this.db.prepare("SELECT spent_nanos FROM decision_service_spend WHERE id = 1").first<{ spent_nanos: number }>())!.spent_nanos;
  }
}

/** Sends the connected kinds to `client` and answers the rest as skipped. */
export function onlyConnected(client: DecisionClient, connected: readonly DecisionKind[] = CONNECTED): DecisionClient {
  const skipped = new NoOpinionDecisionClient();
  return {
    isAvailable: async () => true,
    decide: (request) => (connected.includes(request.kind) ? client : skipped).decide(request)
  };
}

export function decisionClientFor(env: DecisionServiceEnv, deployment: string, db: D1DatabaseLike, send: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init)): DecisionClient {
  const mode = env.JEV_MODE || "off";
  if (mode === "off") return new NoOpinionDecisionClient();
  if (mode === "recorded" && deployment !== "production") return onlyConnected(createReplayClient({ recordings: RECORDED_DECISIONS }));
  if (mode === "live" && env.JEV_API_KEY) return onlyConnected(createJevClient({ transport: createProviderTransport({ apiKey: env.JEV_API_KEY, fetch: send, spend: new D1SpendGuard(db) }) }));
  return onlyConnected(createJevClient());
}
