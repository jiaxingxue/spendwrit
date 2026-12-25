// Budget counter of the site's default model (design §4 LLM spend; DECISIONS S7: counters live
// in a Durable Object, never in KV). Money is integer micro-dollars (USD, 1e-6), so no floats
// are summed. One ledger instance (Durable Object "default") serialises every reservation.
//
// - Total budget about $25 (LLM_BUDGET_TOTAL_MICROS), of which a judging-week reserve of about
//   $10 (LLM_BUDGET_RESERVE_MICROS) can only be spent from LLM_RESERVE_OPENS_AT (a fixed UTC
//   time in the hosting Worker's config, services/llm-budget/wrangler.toml; default Sun 10 Jan
//   2027 00:00 PT); before then the spendable amount is total minus reserve.
// - Per-visitor limit: about 40 model calls a UTC day per visitor hash (LLM_VISITOR_DAILY_CALLS).
// - Global rate limit: model calls per minute (LLM_GLOBAL_CALLS_PER_MINUTE).
// Each call reserves an estimate first and is settled with the real cost afterwards.

/** Default for LLM_RESERVE_OPENS_AT: Sun 10 Jan 2027 00:00 PST, when judging week starts (design §4). */
export const RESERVE_OPENS_AT = Date.parse("2027-01-10T08:00:00Z");

export type Limits = { totalMicros: number; reserveMicros: number; reserveOpensAt: number; visitorDailyCalls: number; globalPerMinute: number };
export type LimitEnv = Partial<Record<"LLM_BUDGET_TOTAL_MICROS" | "LLM_BUDGET_RESERVE_MICROS" | "LLM_RESERVE_OPENS_AT" | "LLM_VISITOR_DAILY_CALLS" | "LLM_GLOBAL_CALLS_PER_MINUTE", string>>;

/** A fixed UTC instant, written exactly as YYYY-MM-DDTHH:MM:SSZ (no local time, no offset). */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** LLM_RESERVE_OPENS_AT as epoch ms; anything else (missing, local time, not a real date) keeps the default. */
function instant(v: string | undefined, fallback: number): number {
  if (v === undefined || !UTC_INSTANT.test(v)) return fallback;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v.replace("Z", ".000Z") ? t : fallback;
}

const whole = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};

/** Limits from the environment; anything missing or malformed takes the design default. */
export function limitsFrom(env: LimitEnv): Limits {
  const totalMicros = whole(env.LLM_BUDGET_TOTAL_MICROS, 25_000_000);
  return {
    totalMicros,
    reserveMicros: Math.min(whole(env.LLM_BUDGET_RESERVE_MICROS, 10_000_000), totalMicros),
    reserveOpensAt: instant(env.LLM_RESERVE_OPENS_AT, RESERVE_OPENS_AT),
    visitorDailyCalls: whole(env.LLM_VISITOR_DAILY_CALLS, 40),
    globalPerMinute: whole(env.LLM_GLOBAL_CALLS_PER_MINUTE, 30),
  };
}

/** The amount that may have been spent by `now`: the reserve stays locked until limits.reserveOpensAt. */
export function spendable(limits: Limits, now: number): number {
  return now < limits.reserveOpensAt ? limits.totalMicros - limits.reserveMicros : limits.totalMicros;
}

export type Refusal = "budget" | "visitor" | "rate";
export type Decision = { ok: true } | { ok: false; reason: Refusal };

/** The parts of DurableObjectStorage the ledger uses (a Map stands in for it in tests). */
export interface LedgerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export class BudgetLedger {
  private minute = -1;
  private calls = 0;
  constructor(private readonly storage: LedgerStorage, private readonly limits: Limits, private readonly now: () => number = Date.now) {}

  async spent(): Promise<number> {
    return (await this.storage.get<number>("spent")) ?? 0;
  }

  /** Reserve `micros` for one model call by `visitor`, or say which limit refuses it. Nothing moves on a refusal. */
  async reserve(visitor: string, micros: number): Promise<Decision> {
    const now = this.now();
    const spent = await this.spent();
    if (spent + micros > spendable(this.limits, now)) return { ok: false, reason: "budget" };
    const minute = Math.floor(now / 60_000);
    if (minute !== this.minute) { this.minute = minute; this.calls = 0; }
    if (this.calls >= this.limits.globalPerMinute) return { ok: false, reason: "rate" };
    const today = day(now);
    if ((await this.storage.get<string>("day")) !== today) {
      for (const key of (await this.storage.list({ prefix: "v:" })).keys()) await this.storage.delete(key);
      await this.storage.put("day", today);
    }
    const vkey = `v:${visitor}`;
    const used = (await this.storage.get<number>(vkey)) ?? 0;
    if (used >= this.limits.visitorDailyCalls) return { ok: false, reason: "visitor" };
    this.calls += 1;
    await this.storage.put(vkey, used + 1);
    await this.storage.put("spent", spent + micros);
    return { ok: true };
  }

  /** Replace a reservation with the real cost (0 when the upstream call failed before any work). */
  async settle(reservedMicros: number, actualMicros: number): Promise<void> {
    const spent = await this.spent();
    await this.storage.put("spent", Math.max(0, spent - reservedMicros + Math.max(0, Math.ceil(actualMicros))));
  }
}

type DoState = { storage: LedgerStorage };

/**
 * Durable Object wrapper: POST /reserve {visitor, micros} → Decision; POST /settle
 * {reserved, actual} → 204. Exported by the spendwrit-llm-budget Worker (services/llm-budget),
 * whose [vars] set the limits, and bound to the Pages project as LLM_BUDGET
 * (sites/buyer/wrangler.toml, script_name). Without the binding /llm/default fails closed.
 */
export class LlmBudget {
  private readonly ledger: BudgetLedger;
  constructor(state: DoState, env: LimitEnv, now: () => number = Date.now) {
    this.ledger = new BudgetLedger(state.storage, limitsFrom(env), now);
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : NaN);
    if (request.method === "POST" && path === "/reserve" && typeof body?.visitor === "string" && !Number.isNaN(n(body.micros))) {
      return Response.json(await this.ledger.reserve(body.visitor, n(body.micros)));
    }
    if (request.method === "POST" && path === "/settle" && !Number.isNaN(n(body?.reserved)) && !Number.isNaN(n(body?.actual))) {
      await this.ledger.settle(n(body!.reserved), n(body!.actual));
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }
}

/** The parts of a DurableObjectNamespace binding the Function uses. */
export type BudgetNamespace = { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };

/** What the Function needs from the ledger, over the binding. */
export type BudgetClient = { reserve(visitor: string, micros: number): Promise<Decision>; settle(reserved: number, actual: number): Promise<void> };

export function budgetClient(ns: BudgetNamespace): BudgetClient {
  const stub = () => ns.get(ns.idFromName("default"));
  const post = (path: string, body: object) => stub().fetch(new Request(`https://llm-budget.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return {
    async reserve(visitor, micros) {
      const res = await post("/reserve", { visitor, micros });
      const d = (await res.json()) as Decision;
      return d && d.ok === true ? { ok: true } : { ok: false, reason: (d as { reason?: Refusal })?.reason ?? "budget" };
    },
    async settle(reserved, actual) {
      await post("/settle", { reserved, actual });
    },
  };
}
