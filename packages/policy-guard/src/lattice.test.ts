import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OUTCOME_LATTICE, REASON_CODE_CATALOGUE, type OutcomeLevel, type PolicyInput } from "@spendwrit/contracts";
import { outcomeOf, rank, strictest } from "./lattice.js";
import { arbPolicyInput, assertValidOutcome, engineWith } from "./test-support.js";

const arbLevel = fc.constantFrom<OutcomeLevel>(...OUTCOME_LATTICE);
const arbCode = fc.constantFrom(...REASON_CODE_CATALOGUE.map((e) => e.code));

describe("strictest-wins", () => {
  it("returns the highest level and never lowers when a level is added", () => {
    fc.assert(
      fc.property(fc.array(arbLevel), arbLevel, (levels, extra) => {
        const before = strictest(levels);
        const after = strictest([...levels, extra]);
        expect(rank(after)).toBeGreaterThanOrEqual(rank(before));
        expect(rank(after)).toBeGreaterThanOrEqual(rank(extra));
        expect([...levels, extra]).toContain(after);
      })
    );
  });

  it("is order-independent and idempotent", () => {
    fc.assert(
      fc.property(fc.array(arbLevel, { minLength: 1 }), (levels) => {
        expect(strictest([...levels].reverse())).toBe(strictest(levels));
        expect(strictest([...levels, ...levels])).toBe(strictest(levels));
      })
    );
  });

  it("adding any reason code never lowers the outcome of a code set", () => {
    fc.assert(
      fc.property(fc.array(arbCode), arbCode, (codes, extra) => {
        expect(rank(outcomeOf([...codes, extra]))).toBeGreaterThanOrEqual(rank(outcomeOf(codes)));
      })
    );
  });

  it("an empty list is APPROVE_WITHIN_LIMIT", () => {
    expect(strictest([])).toBe("APPROVE_WITHIN_LIMIT");
  });
});

/** Changes that only make an input riskier. */
const STRICTER: Array<[string, (input: PolicyInput) => void]> = [
  ["kill switch on", (i) => void (i.flags.kill_switch_active = true)],
  ["payee unverified", (i) => i.payee && (i.payee.verified_vendor = false)],
  ["AgentFacts invalid", (i) => i.payee && (i.payee.agentfacts_valid = false)],
  ["OFAC match", (i) => i.payee && (i.payee.ofac = "match")],
  ["payout details changed", (i) => i.payee && !i.payee.payout_change_confirmed_out_of_band && (i.payee.payout_details_changed = true)],
  ["approver is the requester", (i) => void (i.approver = { ...i.requester, role: "manager" })],
  ["receiver is the requester", (i) => void (i.receiver = { ...i.requester, role: "receiver" })],
  ["budget halved", (i) => void (i.budget.remaining.amount_minor = Math.floor(i.budget.remaining.amount_minor / 2))],
  ["one fewer compliant quote", (i) => void (i.quotes.compliant_count = Math.max(0, i.quotes.compliant_count - 1))]
];

describe("engine never lowers the outcome when an input becomes riskier", () => {
  const engine = engineWith();
  it.each(STRICTER)("%s", async (_label, change) => {
    await fc.assert(
      fc.asyncProperty(arbPolicyInput, async (input) => {
        const before = await engine.evaluate(input);
        const riskier = structuredClone(input);
        change(riskier);
        const after = await engine.evaluate(riskier);
        assertValidOutcome(after);
        expect(rank(after.outcome)).toBeGreaterThanOrEqual(rank(before.outcome));
      }),
      { numRuns: 300 }
    );
  });

  it("every generated outcome is schema-valid and is the strictest of its codes", async () => {
    await fc.assert(
      fc.asyncProperty(arbPolicyInput, async (input) => {
        const outcome = await engine.evaluate(input);
        assertValidOutcome(outcome);
        expect(outcome.outcome).toBe(outcomeOf(outcome.reason_codes));
      }),
      { numRuns: 1000 }
    );
  });
});
