// spendwrit-llm-budget Worker: it exports the one LlmBudget class, answers nothing itself, and
// its limits plus the buyer's per-call numbers hold the budget for anthropic/claude-haiku-5.5.
// Mocks only: no model call is made.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import worker, { LlmBudget } from "../src/index";
import {
  BudgetLedger,
  LlmBudget as SiteLlmBudget,
  limitsFrom,
  spendable,
  type LedgerStorage,
} from "../../../sites/buyer/functions/llm/lib/budget";
import {
  MAX_BODY_BYTES,
  configFrom,
  worstCaseMicros,
  type LlmEnv,
} from "../../../sites/buyer/functions/llm/lib/handler";

const ROOT = resolve(import.meta.dirname, "../../..");

/** The [vars] (or [env.preview.vars]) table of a wrangler.toml, as written: KEY = "value" lines only. */
function varsOf(
  file: string,
  table: "vars" | "env.preview.vars",
): Record<string, string> {
  const out: Record<string, string> = {};
  let inside = false;
  for (const line of readFileSync(resolve(ROOT, file), "utf8").split("\n")) {
    const header = /^\s*\[+([^\]]+)\]+\s*$/.exec(line);
    if (header) {
      inside = header[1]!.trim() === table;
      continue;
    }
    const kv = /^([A-Z][A-Z0-9_]*)\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (inside && kv) out[kv[1]!] = kv[2]!;
  }
  return out;
}

class MemStorage implements LedgerStorage {
  m = new Map<string, unknown>();
  async get<T>(k: string) {
    return this.m.get(k) as T | undefined;
  }
  async put<T>(k: string, v: T) {
    this.m.set(k, v);
  }
  async delete(k: string) {
    return this.m.delete(k);
  }
  async list<T>({ prefix }: { prefix: string }) {
    return new Map([...this.m].filter(([k]) => k.startsWith(prefix))) as Map<
      string,
      T
    >;
  }
}

// OpenRouter, GET /api/v1/models, checked 25 Dec 2026 for anthropic/claude-haiku-5.5 (USD per token):
// prompt 0.0000001, completion 0.0000005; from 100,000 prompt tokens 0.0000005 and 0.0000025;
// input_cache_write 0.000000125 (below the long-context input price, so covered by it).
const LONG_IN_MICROS_PER_MTOK = 500_000;
const LONG_OUT_MICROS_PER_MTOK = 2_500_000;
/** Allowance for the provider's tool-use system prompt, on top of one input token per request byte. */
const TOOL_OVERHEAD_TOKENS = 1_024;

const PROD = varsOf("services/llm-budget/wrangler.toml", "vars");
const PREVIEW = varsOf("services/llm-budget/wrangler.toml", "env.preview.vars");
const BUYER = varsOf("sites/buyer/wrangler.toml", "vars");
const SITE: LlmEnv = {
  ...BUYER,
  LLM_DEFAULT_BASE_URL: "https://router.example.test/v1",
  LLM_DEFAULT_KEY: "synthetic-site-key",
  LLM_DEFAULT_MODEL: "mock/small-model",
};

describe("spendwrit-llm-budget Worker", () => {
  it("exports the buyer's LlmBudget class itself (one definition of the ledger)", () => {
    expect(LlmBudget).toBe(SiteLlmBudget);
  });

  it("answers 404 to anything reaching its own fetch handler", async () => {
    const res = worker.fetch();
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("the Durable Object built the way the runtime builds it (state, env) reads its limits from the Worker vars", async () => {
    const storage = new MemStorage();
    const obj = new LlmBudget({ storage }, PROD);
    const call = (micros: number, visitor = "v") =>
      obj
        .fetch(
          new Request("https://llm-budget.internal/reserve", {
            method: "POST",
            body: JSON.stringify({ visitor, micros }),
          }),
        )
        .then((r) => r.json());
    expect(await call(1_000)).toEqual({ ok: true });
    expect(storage.m.get("spent")).toBe(1_000);
  });
});

describe("production limits: $25 total, $10 judging-week reserve from Sun 10 Jan 2027 00:00 PST", () => {
  const limits = limitsFrom(PROD);

  it("are set explicitly, not left to defaults", () => {
    expect(limits).toEqual({
      totalMicros: 25_000_000,
      reserveMicros: 10_000_000,
      reserveOpensAt: Date.parse("2027-01-10T08:00:00Z"),
      visitorDailyCalls: 200,
      visitorDailyMicros: 1_000_000,
      globalPerMinute: 60,
    });
    expect(
      new Date(limits.reserveOpensAt).toLocaleString("en-US", {
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("1/10/2027, 12:00:00 AM");
  });

  it("$15 is spendable before 10 Jan, the full $25 from 10 Jan", () => {
    expect(spendable(limits, Date.parse("2026-12-26T00:00:00Z"))).toBe(
      15_000_000,
    );
    expect(spendable(limits, Date.parse("2027-01-10T07:59:59Z"))).toBe(
      15_000_000,
    );
    expect(spendable(limits, Date.parse("2027-01-10T08:00:00Z"))).toBe(
      25_000_000,
    );
    expect(spendable(limits, Date.parse("2027-01-18T23:59:59Z"))).toBe(
      25_000_000,
    );
  });

  it("spending before 10 Jan never touches the last $10, even at the worst case per call", async () => {
    const config = configFrom(SITE)!;
    let now = Date.parse("2027-01-09T12:00:00Z");
    const ledger = new BudgetLedger(
      new MemStorage(),
      { ...limits, visitorDailyCalls: 1_000_000, globalPerMinute: 1_000_000 },
      () => now,
    );
    let calls = 0;
    while ((await ledger.reserve(`v${calls}`, config.reserve)).ok) calls += 1; // every call charged its full reservation
    expect(await ledger.spent()).toBeLessThanOrEqual(15_000_000);
    expect(25_000_000 - (await ledger.spent())).toBeGreaterThanOrEqual(
      10_000_000,
    );
    expect(calls).toBe(Math.floor(15_000_000 / config.reserve)); // 111 worst-case calls
    now = Date.parse("2027-01-10T08:00:00Z");
    expect((await ledger.reserve("judge", config.reserve)).ok).toBe(true);
  });

  it("all visitors together: 60 calls a minute, the 61st refused, a new minute opens again", async () => {
    let now = Date.parse("2027-01-12T15:00:00Z");
    const ledger = new BudgetLedger(new MemStorage(), limits, () => now);
    for (let i = 0; i < 60; i += 1)
      expect(await ledger.reserve(`judge${i % 6}`, 1)).toEqual({ ok: true }); // six judges, 10 calls each
    expect(await ledger.reserve("judge6", 1)).toEqual({
      ok: false,
      reason: "rate",
    });
    now += 60_000;
    expect(await ledger.reserve("judge6", 1)).toEqual({ ok: true });
  });

  it("previews: a $0 counter that refuses everything (and previews have no key)", async () => {
    const ledger = new BudgetLedger(new MemStorage(), limitsFrom(PREVIEW), () =>
      Date.parse("2027-01-12T00:00:00Z"),
    );
    expect(await ledger.reserve("v", 1)).toEqual({
      ok: false,
      reason: "budget",
    });
    expect(limitsFrom(PREVIEW)).toMatchObject({
      totalMicros: 0,
      visitorDailyCalls: 0,
      visitorDailyMicros: 0,
      globalPerMinute: 0,
    });
  });
});

describe("per-call numbers for anthropic/claude-haiku-5.5 (sites/buyer/wrangler.toml [vars])", () => {
  const config = configFrom(SITE)!;

  it("are read as configured", () => {
    expect(config.maxTokens).toBe(1_024);
    expect(config.reserve).toBe(135_000);
    expect(config.priceIn).toBe(LONG_IN_MICROS_PER_MTOK);
    expect(config.priceOut).toBe(LONG_OUT_MICROS_PER_MTOK);
    // The model is set here and only for production; previews get the limits but no model.
    expect(BUYER.LLM_DEFAULT_MODEL).toBe("anthropic/claude-haiku-5.5");
    const limits = Object.fromEntries(
      Object.entries(BUYER).filter(([k]) => k !== "LLM_DEFAULT_MODEL"),
    );
    expect(varsOf("sites/buyer/wrangler.toml", "env.preview.vars")).toEqual(
      limits,
    );
  });

  it("the reservation covers the worst call: the request size cap as input plus max_tokens as output, at the 100k+ prices", () => {
    const inputTokens = MAX_BODY_BYTES + TOOL_OVERHEAD_TOKENS; // 262,144 + 1,024
    const worst = Math.ceil(
      (inputTokens * LONG_IN_MICROS_PER_MTOK +
        config.maxTokens * LONG_OUT_MICROS_PER_MTOK) /
        1_000_000,
    );
    expect(worst).toBe(134_144);
    // At the base prices ($0.10/M in, $0.50/M out) the same call would be 26,829; an input that
    // large is always billed at the 100k+ tier, so the reservation uses that tier.
    expect(
      Math.ceil(
        (inputTokens * 100_000 + config.maxTokens * 500_000) / 1_000_000,
      ),
    ).toBe(26_829);
    expect(config.reserve).toBeGreaterThanOrEqual(worst);
    // The handler's own worst case (aborted streams) never exceeds the reservation either.
    expect(worstCaseMicros(MAX_BODY_BYTES, config)).toBe(config.reserve);
  });

  it("per visitor: 200 calls and $1 a UTC day; 15 visitors at the cap drain the $15 before 10 Jan", async () => {
    const typical = Math.ceil((12_000 * 100_000 + 400 * 500_000) / 1_000_000); // 12k in, 400 out at the base prices
    expect(typical).toBe(1_400);
    expect(200 * typical).toBe(280_000); // 200 typical calls: about $0.28, under the $1 cap
    expect(200 * config.reserve).toBe(27_000_000); // 200 worst-case calls would be $27: the $1 cap stops that
    const limits = limitsFrom(PROD);
    expect(Math.floor(limits.visitorDailyMicros / config.reserve)).toBe(7); // at most 7 worst-case calls in flight
    expect(
      (limits.totalMicros - limits.reserveMicros) / limits.visitorDailyMicros,
    ).toBe(15);
    // Worst case: every call settled at the full reservation. One visitor stops under $1.
    const ledger = new BudgetLedger(
      new MemStorage(),
      { ...limits, globalPerMinute: 1_000_000 },
      () => Date.parse("2027-01-09T12:00:00Z"),
    );
    let calls = 0;
    while ((await ledger.reserve("v", config.reserve)).ok) {
      await ledger.settle("v", config.reserve, config.reserve);
      calls += 1;
    }
    expect(calls).toBe(7);
    expect(await ledger.spent()).toBe(945_000);
  });
});
