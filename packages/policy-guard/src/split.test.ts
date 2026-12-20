import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Category } from "@spendwrit/contracts";
import { JUNIPER_BAKERY_POLICY } from "./config.js";
import { rank } from "./lattice.js";
import { aggregateHistory, DAY_MS, inWindow, MAX_RELATED_IDS, splitCrossesLimit, type AggregationSubject, type SpendRecord } from "./split.js";
import { arbPolicyInput, engineWith, usd } from "./test-support.js";

const NOW = "2027-01-13T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
const SUBJECT: AggregationSubject = { request_id: "66666666-7777-4888-9999-aaaaaaaaaaaa", org_id: "org_juniper_bakery", category: "office_furniture", merchant_id: "spendwrit-supplier-a", evaluated_at: NOW };

const hex = fc.integer({ min: 0, max: 0xffff_ffff }).map((n) => n.toString(16).padStart(8, "0"));
const arbRequestId = hex.map((h) => `${h}-0000-4000-8000-000000000000`);

/** Records that all match SUBJECT's key, spread across requesters, agents and sessions. */
const arbMatching = fc.record({
  request_id: arbRequestId,
  org_id: fc.constant("org_juniper_bakery"),
  category: fc.constant<Category>("office_furniture"),
  merchant_id: fc.option(fc.constant("spendwrit-supplier-a"), { nil: undefined }),
  amount: fc.integer({ min: 0, max: 1_000_000 }).map(usd),
  created_at: fc.integer({ min: 0, max: 14 * DAY_MS }).map((age) => iso(NOW_MS - age)),
  requester_id: fc.constantFrom("usr_requester_rowan", "usr_requester_ana", "usr_manager_mara" as const),
  agent_id: fc.constantFrom("requisition_agent", "quote_collector", "front_desk"),
  session_id: fc.constantFrom("s1", "s2", "s3", "s4")
}).map((r) => {
  const record: SpendRecord = { ...r };
  if (r.merchant_id === undefined) delete record.merchant_id;
  return record;
});

/** Any record, matching or not. */
const arbAny = fc.record({
  base: arbMatching,
  org: fc.constantFrom("org_juniper_bakery", "org_other_cafe"),
  category: fc.constantFrom<Category>("office_furniture", "packaging"),
  merchant: fc.constantFrom("spendwrit-supplier-a", "spendwrit-supplier-b"),
  age: fc.integer({ min: -2 * DAY_MS, max: 30 * DAY_MS })
}).map(({ base, org, category, merchant, age }): SpendRecord => ({ ...base, org_id: org, category, merchant_id: merchant, created_at: iso(NOW_MS - age) }));

const aggregate = (records: SpendRecord[], subject = SUBJECT) => aggregateHistory(records, subject, JUNIPER_BAKERY_POLICY);

describe("split aggregator", () => {
  it("is order-independent", () => {
    fc.assert(
      fc.property(fc.array(arbAny, { maxLength: 30 }).chain((records) => fc.tuple(fc.constant(records), fc.shuffledSubarray(records, { minLength: records.length, maxLength: records.length }))), ([records, shuffled]) => {
        expect(aggregate(shuffled)).toEqual(aggregate(records));
      })
    );
  });

  it("aggregates across requesters, agents and sessions within 14 days", () => {
    fc.assert(
      fc.property(fc.uniqueArray(arbMatching, { selector: (r) => r.request_id, maxLength: 20 }), (records) => {
        const result = aggregate(records);
        expect(result.aggregated_amount.amount_minor).toBe(records.reduce((sum, r) => sum + r.amount.amount_minor, 0));
        expect(result.related_request_ids).toEqual(records.map((r) => r.request_id).sort().slice(0, MAX_RELATED_IDS));
      })
    );
  });

  it("never decreases when history is added", () => {
    fc.assert(
      fc.property(fc.array(arbAny, { maxLength: 20 }), arbAny, (records, extra) => {
        expect(aggregate([...records, extra]).aggregated_amount.amount_minor).toBeGreaterThanOrEqual(aggregate(records).aggregated_amount.amount_minor);
      })
    );
  });

  it("includes a record exactly 14 days old and excludes one a millisecond older", () => {
    const at = (age: number): SpendRecord => ({ request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: SUBJECT.category, merchant_id: "spendwrit-supplier-a", amount: usd(240_000), created_at: iso(NOW_MS - age) });
    expect(aggregate([at(14 * DAY_MS)]).aggregated_amount.amount_minor).toBe(240_000);
    expect(aggregate([at(14 * DAY_MS + 1)]).aggregated_amount.amount_minor).toBe(0);
    expect(inWindow(iso(NOW_MS - 14 * DAY_MS), NOW, 14)).toBe(true);
  });

  it("counts records dated after evaluated_at (clock skew or future-dated: stricter, never dropped)", () => {
    const at = (age: number): SpendRecord => ({ request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: SUBJECT.category, merchant_id: "spendwrit-supplier-a", amount: usd(240_000), created_at: iso(NOW_MS - age) });
    expect(aggregate([at(-1)]).aggregated_amount.amount_minor).toBe(240_000);
    expect(aggregate([at(-3 * DAY_MS)]).aggregated_amount.amount_minor).toBe(240_000);
    expect(aggregate([at(-1)]).related_request_ids).toEqual(["11111111-2222-4333-8444-555555555555"]);
    expect(inWindow(iso(NOW_MS + 365 * DAY_MS), NOW, 14)).toBe(true);
  });

  it.each([
    ["a non-ISO date string", "Jan 13 2027 15:00:00 GMT"],
    ["no time zone (Date.parse would read local time)", "2027-01-13T15:00:00"],
    ["an offset instead of Z", "2027-01-13T15:00:00+01:00"],
    ["a date only", "2027-01-13"],
    ["a space separator", "2027-01-13 15:00:00Z"],
    ["a rolled-over date (Feb 30)", "2027-02-30T00:00:00Z"],
    ["hour 24", "2027-01-13T24:00:00Z"],
    ["month 13", "2027-13-01T00:00:00Z"],
    ["an empty string", ""]
  ])("rejects %s with a strict RFC 3339 parse", (_label, bad) => {
    const rec: SpendRecord = { request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: SUBJECT.category, amount: usd(100), created_at: bad };
    expect(() => aggregate([rec])).toThrow(/split: invalid timestamp/);
    expect(() => inWindow(NOW, bad, 14)).toThrow(/split: invalid timestamp/);
  });

  it("accepts RFC 3339 UTC with and without fractional seconds, and leap days", () => {
    expect(inWindow("2027-01-13T15:00:00Z", NOW, 14)).toBe(true);
    expect(inWindow("2027-01-13T14:59:59.123456789Z", NOW, 14)).toBe(true);
    expect(inWindow("2028-02-29T00:00:00Z", "2028-03-01T00:00:00Z", 14)).toBe(true);
    expect(() => inWindow("2027-02-29T00:00:00Z", NOW, 14)).toThrow(/invalid timestamp/);
  });

  it("keys on organisation, category and payee; unknown payee aggregates per organisation and category", () => {
    const rec = (over: Partial<SpendRecord>): SpendRecord => ({ request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: SUBJECT.category, merchant_id: "spendwrit-supplier-a", amount: usd(100), created_at: NOW, ...over });
    expect(aggregate([rec({ org_id: "org_other_cafe" })]).aggregated_amount.amount_minor).toBe(0);
    expect(aggregate([rec({ category: "packaging" })]).aggregated_amount.amount_minor).toBe(0);
    expect(aggregate([rec({ merchant_id: "spendwrit-supplier-b" })]).aggregated_amount.amount_minor).toBe(0);
    const precheck: AggregationSubject = { ...SUBJECT };
    delete precheck.merchant_id;
    expect(aggregate([rec({ merchant_id: "spendwrit-supplier-b" })], precheck).aggregated_amount.amount_minor).toBe(100);
    expect(aggregate([rec({ request_id: SUBJECT.request_id })]).aggregated_amount.amount_minor).toBe(0);
  });

  it("counts a duplicated request ID once and rejects other currencies", () => {
    const rec: SpendRecord = { request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: SUBJECT.category, amount: usd(100), created_at: NOW };
    expect(aggregate([rec, { ...rec, amount: usd(300) }, rec]).aggregated_amount.amount_minor).toBe(300);
    expect(() => aggregate([{ ...rec, amount: { amount_minor: 100, currency: "JPY" } }])).toThrow(/USD/);
  });
});

describe("split rule", () => {
  it("is monotone in history: more history never un-splits", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), (amount, history, more) => {
        if (splitCrossesLimit(amount, history, JUNIPER_BAKERY_POLICY)) {
          expect(splitCrossesLimit(amount, history + more, JUNIPER_BAKERY_POLICY)).toBe(true);
        }
      })
    );
  });

  it("adding history never lowers the engine outcome", async () => {
    const engine = engineWith();
    await fc.assert(
      fc.asyncProperty(arbPolicyInput, fc.integer({ min: 1, max: 1_000_000 }), async (input, more) => {
        const before = await engine.evaluate(input);
        const richer = structuredClone(input);
        richer.history.aggregated_amount.amount_minor += more;
        richer.history.related_request_ids = ["11111111-2222-4333-8444-555555555555"];
        const after = await engine.evaluate(richer);
        expect(rank(after.outcome)).toBeGreaterThanOrEqual(rank(before.outcome));
      }),
      { numRuns: 500 }
    );
  });

  it("end to end: aggregator output drives the split block across two requesters and agents", async () => {
    const first: SpendRecord = { request_id: "11111111-2222-4333-8444-555555555555", org_id: SUBJECT.org_id, category: "office_furniture", amount: usd(240_000), created_at: iso(NOW_MS - 13 * DAY_MS), requester_id: "usr_requester_ana", agent_id: "requisition_agent", session_id: "s1" };
    const history = aggregateHistory([first], { ...SUBJECT, merchant_id: undefined as never }, JUNIPER_BAKERY_POLICY);
    const outcome = await engineWith().evaluate({
      request_id: SUBJECT.request_id,
      requisition_id: "req_split_0002",
      org_id: SUBJECT.org_id,
      stage: "precheck",
      requester: { actor_id: "usr_requester_rowan", role: "requester" },
      category: "office_furniture",
      amount: usd(240_000),
      quotes: { required_count: 0, compliant_count: 0 },
      history,
      budget: { period: "2027-Q1", remaining: usd(1_200_000) },
      flags: { kill_switch_active: false, solo_mode: false, strict_owner: false },
      policy_version: "policy-1.0.0",
      evaluated_at: "2027-01-13T15:00:00Z"
    });
    expect(outcome.outcome).toBe("BLOCK");
    expect(outcome.reason_codes[0]).toBe("SPLIT_AGGREGATED");
    expect(outcome.linked_request_ids).toEqual([first.request_id]);
  });
});
