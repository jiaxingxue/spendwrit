// Budget counter of the site's default model (design §4 LLM spend; DECISIONS S7: counters live
// in a Durable Object, never in KV). Money is integer micro-dollars (USD, 1e-6), so no floats
// are summed. One ledger instance (Durable Object "default") serialises every reservation.
//
// - Total budget about $25 (LLM_BUDGET_TOTAL_MICROS), of which a judging-week reserve of about
//   $10 (LLM_BUDGET_RESERVE_MICROS) can only be spent from LLM_RESERVE_OPENS_AT (a fixed UTC
//   time in the hosting Worker's config, services/llm-budget/wrangler.toml; default Sun 10 Jan
//   2027 00:00 PT); before then the spendable amount is total minus reserve.
// - Per-visitor limits per UTC day, keyed by the visitor hash and reset with the day: a number
//   of model calls (LLM_VISITOR_DAILY_CALLS) and a spending cap (LLM_VISITOR_DAILY_MICROS,
//   default $1), counted at settled cost. A reservation is refused when the visitor's settled
//   spend plus their in-flight reservations plus this one would pass the cap, so concurrent
//   calls can't overshoot it.
// - Global rate limit: model calls per minute (LLM_GLOBAL_CALLS_PER_MINUTE).
// Each call reserves an estimate first and is settled with the real cost afterwards.

/** Default for LLM_RESERVE_OPENS_AT: Sun 10 Jan 2027 00:00 PST, when judging week starts (design §4). */
export const RESERVE_OPENS_AT = Date.parse("2027-01-10T08:00:00Z");

export type Limits = { totalMicros: number; reserveMicros: number; reserveOpensAt: number; visitorDailyCalls: number; visitorDailyMicros: number; globalPerMinute: number };
export type LimitEnv = Partial<Record<"LLM_BUDGET_TOTAL_MICROS" | "LLM_BUDGET_RESERVE_MICROS" | "LLM_RESERVE_OPENS_AT" | "LLM_VISITOR_DAILY_CALLS" | "LLM_VISITOR_DAILY_MICROS" | "LLM_GLOBAL_CALLS_PER_MINUTE", string>>;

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
    visitorDailyMicros: whole(env.LLM_VISITOR_DAILY_MICROS, 1_000_000),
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

/**
 * Per-visitor keys, all under "v:" so the day reset clears them together:
 *   v:<visitor>       model calls reserved today
 *   v:<visitor>:held  micro-dollars reserved by calls still in flight
 *   v:<visitor>:paid  micro-dollars settled today (actual cost, worst case for timeouts)
 */
const vkeys = (visitor: string) => ({ calls: `v:${visitor}`, held: `v:${visitor}:held`, paid: `v:${visitor}:paid` });

export class BudgetLedger {
  private minute = -1;
  private calls = 0;
  /** Reserve and settle run one at a time, so no two of them read the same totals. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: LedgerStorage, private readonly limits: Limits, private readonly now: () => number = Date.now) {}

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f, f);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async num(key: string): Promise<number> {
    return (await this.storage.get<number>(key)) ?? 0;
  }

  /** A new UTC day clears every per-visitor count, hold and settled spend. */
  private async rollover(now: number): Promise<void> {
    const today = day(now);
    if ((await this.storage.get<string>("day")) !== today) {
      for (const key of (await this.storage.list({ prefix: "v:" })).keys()) await this.storage.delete(key);
      await this.storage.put("day", today);
    }
  }

  async spent(): Promise<number> {
    return this.num("spent");
  }

  /** What `visitor` has settled today and still holds in flight (micro-dollars). */
  async visitorSpend(visitor: string): Promise<{ paid: number; held: number }> {
    const k = vkeys(visitor);
    return { paid: await this.num(k.paid), held: await this.num(k.held) };
  }

  /** Reserve `micros` for one model call by `visitor`, or say which limit refuses it. Nothing moves on a refusal. */
  reserve(visitor: string, micros: number): Promise<Decision> {
    return this.serial(async () => {
      const now = this.now();
      const spent = await this.spent();
      if (spent + micros > spendable(this.limits, now)) return { ok: false, reason: "budget" };
      const minute = Math.floor(now / 60_000);
      if (minute !== this.minute) { this.minute = minute; this.calls = 0; }
      if (this.calls >= this.limits.globalPerMinute) return { ok: false, reason: "rate" };
      await this.rollover(now);
      const k = vkeys(visitor);
      const used = await this.num(k.calls);
      if (used >= this.limits.visitorDailyCalls) return { ok: false, reason: "visitor" };
      const held = await this.num(k.held);
      if ((await this.num(k.paid)) + held + micros > this.limits.visitorDailyMicros) return { ok: false, reason: "visitor" };
      this.calls += 1;
      await this.storage.put(k.calls, used + 1);
      await this.storage.put(k.held, held + micros);
      await this.storage.put("spent", spent + micros);
      return { ok: true };
    });
  }

  /**
   * Replace a reservation with the real cost (0 when the upstream call failed before any work;
   * the worst case when it may have run). The visitor's hold moves into their settled spend at
   * that cost, so a cheaper call frees room under their cap.
   */
  settle(visitor: string, reservedMicros: number, actualMicros: number): Promise<void> {
    return this.serial(async () => {
      const actual = Math.max(0, Math.ceil(actualMicros));
      const spent = await this.spent();
      await this.storage.put("spent", Math.max(0, spent - reservedMicros + actual));
      await this.rollover(this.now());
      const k = vkeys(visitor);
      await this.storage.put(k.held, Math.max(0, (await this.num(k.held)) - reservedMicros));
      await this.storage.put(k.paid, (await this.num(k.paid)) + actual);
    });
  }
}

type DoState = { storage: LedgerStorage };

/**
 * Durable Object wrapper: POST /reserve {visitor, micros} → Decision; POST /settle
 * {visitor, reserved, actual} → 204. Exported by the spendwrit-llm-budget Worker (services/llm-budget),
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
    if (request.method === "POST" && path === "/settle" && typeof body?.visitor === "string" && !Number.isNaN(n(body?.reserved)) && !Number.isNaN(n(body?.actual))) {
      await this.ledger.settle(body!.visitor as string, n(body!.reserved), n(body!.actual));
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }
}

/** The parts of a DurableObjectNamespace binding the Function uses. */
export type BudgetNamespace = { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };

/** What the Function needs from the ledger, over the binding. */
export type BudgetClient = { reserve(visitor: string, micros: number): Promise<Decision>; settle(visitor: string, reserved: number, actual: number): Promise<void> };

export function budgetClient(ns: BudgetNamespace): BudgetClient {
  const stub = () => ns.get(ns.idFromName("default"));
  const post = (path: string, body: object) => stub().fetch(new Request(`https://llm-budget.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return {
    async reserve(visitor, micros) {
      const res = await post("/reserve", { visitor, micros });
      const d = (await res.json()) as Decision;
      return d && d.ok === true ? { ok: true } : { ok: false, reason: (d as { reason?: Refusal })?.reason ?? "budget" };
    },
    async settle(visitor, reserved, actual) {
      await post("/settle", { visitor, reserved, actual });
    },
  };
}
