/**
 * Split aggregation (design §4): spend per organisation, payee and category across sessions,
 * agents and requesters over 14 days. Requester, agent and session are deliberately NOT part of
 * the key, so spreading a purchase across them cannot hide it.
 *
 * WS4 calls `aggregateHistory` with the earlier requests it holds to fill `history` in the policy
 * input; the engine's split rule (`splitCrossesLimit`) then compares the single request with the
 * aggregate.
 */
import type { ActorId, Category, Money, MerchantId, PolicyInput, RequestId, Timestamp } from "@spendwrit/contracts";
import type { PolicyConfig } from "./config.js";
import { parseRfc3339Utc } from "./rfc3339.js";

/** One earlier request as WS4 stores it (schema fields only). */
export interface SpendRecord {
  request_id: RequestId;
  org_id: string;
  category: Category;
  /** Absent while the payee is unknown (before award). */
  merchant_id?: MerchantId;
  amount: Money;
  created_at: Timestamp;
  /** Not part of the aggregation key; carried so callers can show who asked. */
  requester_id?: ActorId;
  agent_id?: string;
  session_id?: string;
}

export interface AggregationSubject {
  request_id: RequestId;
  org_id: string;
  category: Category;
  merchant_id?: MerchantId;
  evaluated_at: Timestamp;
}

export const DAY_MS = 86_400_000;
/** policy-input.json caps related_request_ids at 50. */
export const MAX_RELATED_IDS = 50;

/**
 * Whether a record falls in the window. The window is closed: a record exactly `window_days`
 * old counts (stricter), a record one millisecond older does not. A record dated after the
 * evaluation time (clock skew, or a future-dated record) also counts: dropping it would hide
 * spend from the aggregate. Both timestamps must be strict RFC 3339 UTC; anything else throws.
 */
export function inWindow(createdAt: Timestamp, evaluatedAt: Timestamp, windowDays: number): boolean {
  let created: number;
  let at: number;
  try {
    created = parseRfc3339Utc(createdAt);
    at = parseRfc3339Utc(evaluatedAt);
  } catch (error) {
    throw new Error(`split: invalid timestamp (${(error as Error).message})`, { cause: error });
  }
  return at - created <= windowDays * DAY_MS;
}

/**
 * Same payee: equal merchant IDs (byte-for-byte). When either side has no payee yet (precheck),
 * the record counts, so the aggregate is per organisation and category only: stricter, never looser.
 */
function samePayee(a: MerchantId | undefined, b: MerchantId | undefined): boolean {
  return a === undefined || b === undefined || a === b;
}

/** Fills `history` for the policy input. Order of `records` does not matter. */
export function aggregateHistory(records: readonly SpendRecord[], subject: AggregationSubject, config: Pick<PolicyConfig, "currency" | "split">): PolicyInput["history"] {
  // One amount per request ID (the largest, so the result is order-independent).
  const byId = new Map<RequestId, number>();
  for (const record of records) {
    if (record.request_id === subject.request_id) {
      continue;
    }
    if (record.org_id !== subject.org_id || record.category !== subject.category || !samePayee(record.merchant_id, subject.merchant_id)) {
      continue;
    }
    if (!inWindow(record.created_at, subject.evaluated_at, config.split.window_days)) {
      continue;
    }
    if (record.amount.currency !== config.currency || !Number.isSafeInteger(record.amount.amount_minor) || record.amount.amount_minor < 0) {
      throw new Error(`split: record ${record.request_id} is not a non-negative integer amount in ${config.currency}`);
    }
    byId.set(record.request_id, Math.max(byId.get(record.request_id) ?? 0, record.amount.amount_minor));
  }
  let total = 0;
  for (const amount of byId.values()) {
    total += amount;
  }
  if (!Number.isSafeInteger(total)) {
    throw new Error("split: aggregate overflow");
  }
  const ids = [...byId.keys()].sort();
  return {
    window_days: config.split.window_days,
    aggregated_amount: { amount_minor: total, currency: config.currency },
    related_request_ids: ids.slice(0, MAX_RELATED_IDS)
  };
}

/** DoA tier index by arithmetic (0 staff, 1 manager, 2 owner); used for split and step-up. */
export function tierIndex(amountMinor: number, config: Pick<PolicyConfig, "doa">): 0 | 1 | 2 {
  if (amountMinor <= config.doa.staff_max_minor) {
    return 0;
  }
  return amountMinor <= config.doa.manager_max_minor ? 1 : 2;
}

/** Quotes the rule asks for at this total (0 at or below the threshold). */
export function quotesForTotal(amountMinor: number, config: Pick<PolicyConfig, "quotes">): number {
  return amountMinor > config.quotes.threshold_minor ? config.quotes.count : 0;
}

/**
 * The split rule: the aggregate (this request plus the window's history) crosses a DoA tier or
 * the three-quote threshold that the single request does not.
 */
export function splitCrossesLimit(amountMinor: number, aggregatedMinor: number, config: Pick<PolicyConfig, "doa" | "quotes">): boolean {
  if (aggregatedMinor <= 0) {
    return false;
  }
  const total = amountMinor + aggregatedMinor;
  return tierIndex(total, config) > tierIndex(amountMinor, config) || quotesForTotal(total, config) > quotesForTotal(amountMinor, config);
}
