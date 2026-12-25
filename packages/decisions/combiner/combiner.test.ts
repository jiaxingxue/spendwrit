/**
 * Property tests for the stricter-only combiner (build plan §2 WS9 acceptance: "combiner property
 * tests (never lowers)"). Protected path, like the combiner itself.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OUTCOME_LATTICE, REASON_CODE_CATALOGUE, REASON_CODES, type DecisionKind, type DecisionResponse, type OutcomeLevel, type ReasonCode } from "@spendwrit/contracts";
import { combine, jevVerdict, rank, SAFETY_KINDS, strictest } from "./index.js";
import { DEFAULT_THETA } from "../src/theta.js";

const RUNS = { numRuns: 500 };
const KINDS: DecisionKind[] = ["J1", "J2", "J3", "J4", "J5", "J6"];
const LABELS: Record<DecisionKind, string[]> = {
  J1: ["categorized"],
  J2: ["split_intent", "no_split_intent"],
  J3: ["match", "substitute", "mismatch"],
  J4: ["clear", "review"],
  J5: ["clean", "suspicious"],
  J6: ["raise", "no_raise"]
};
const UUIDS = ["11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa", "4d5e6f70-8192-43a4-9c5d-6e7f80910213"];

const JEV_CODES = REASON_CODE_CATALOGUE.filter((e) => e.kind === "jev").map((e) => e.code as ReasonCode);

const arbLevel = fc.constantFrom<OutcomeLevel>(...OUTCOME_LATTICE);
const arbKind = fc.constantFrom<DecisionKind>(...KINDS);
const arbProb = fc.double({ min: 0, max: 1, noNaN: true });

const arbOk: fc.Arbitrary<DecisionResponse> = arbKind.chain((kind) =>
  fc.record({
    decision_id: fc.constantFrom("jev_a1b2", "jev_c3d4", "jev_e5f6"),
    kind: fc.constant(kind),
    status: fc.constant("ok" as const),
    label: fc.constantFrom(...LABELS[kind]),
    confidence: arbProb,
    threshold: arbProb,
    outcome_floor: arbLevel,
    reason_code: fc.constantFrom<ReasonCode>(...JEV_CODES),
    linked_request_ids: fc.option(fc.subarray(UUIDS), { nil: undefined }),
    model_version: fc.constant("jev-prompts-test"),
    latency_ms: fc.nat(5000),
    replayed: fc.boolean(),
    synthetic: fc.constant(true as const)
  }) as unknown as fc.Arbitrary<DecisionResponse>
);

const arbUnavailable: fc.Arbitrary<DecisionResponse> = fc.record({
  decision_id: fc.constantFrom("jev_a1b2", "jev_c3d4"),
  kind: arbKind,
  status: fc.constant("unavailable" as const),
  reason_code: fc.constantFrom("JEV_UNAVAILABLE" as const, "JEV_UNAVAILABLE_STRICT_OWNER" as const),
  model_version: fc.constant("jev-prompts-test"),
  latency_ms: fc.nat(5000),
  replayed: fc.boolean(),
  synthetic: fc.constant(true as const)
});

/** Things a broken client or a corrupted recording could hand over. */
const arbMalformed: fc.Arbitrary<DecisionResponse> = fc.oneof(
  arbOk.map((d) => ({ ...d, confidence: Number.NaN })),
  arbOk.map((d) => ({ ...d, confidence: 1.5 })),
  arbOk.map((d) => ({ ...d, outcome_floor: "APPROVE" })),
  arbOk.map((d) => ({ ...d, reason_code: "LOOKS_FINE" })),
  arbOk.chain((d) => fc.constantFrom(...REASON_CODES.filter((c) => !JEV_CODES.includes(c))).map((reason_code) => ({ ...d, reason_code }))),
  arbOk.map((d) => ({ ...d, status: "approved" })),
  arbOk.map((d) => ({ ...d, kind: "J9" })),
  arbOk.map((d) => {
    const copy: Record<string, unknown> = { ...d };
    delete copy.threshold;
    return copy;
  }),
  fc.constant(null),
  fc.constant({})
) as unknown as fc.Arbitrary<DecisionResponse>;

const arbDecision = fc.oneof({ weight: 6, arbitrary: arbOk }, { weight: 2, arbitrary: arbUnavailable }, { weight: 1, arbitrary: arbMalformed });
const arbDecisions = fc.array(arbDecision, { maxLength: 8 });
const arbExpected = fc.option(fc.subarray(KINDS), { nil: undefined });

function permutation<T>(items: readonly T[]): fc.Arbitrary<T[]> {
  return fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });
}

const atLeast = (a: OutcomeLevel, b: OutcomeLevel) => expect(rank(a)).toBeGreaterThanOrEqual(rank(b));

describe("strictest (contracts Strictest)", () => {
  it("is the maximum on the lattice, order-independent and idempotent", () => {
    fc.assert(
      fc.property(fc.array(arbLevel, { minLength: 1 }), (levels) => {
        const result = strictest(levels as [OutcomeLevel, ...OutcomeLevel[]]);
        expect(result).toBe(OUTCOME_LATTICE[Math.max(...levels.map(rank))]);
        expect(strictest([...levels].reverse() as [OutcomeLevel, ...OutcomeLevel[]])).toBe(result);
        expect(strictest([...levels, ...levels] as [OutcomeLevel, ...OutcomeLevel[]])).toBe(result);
        expect(strictest([result, result])).toBe(result);
      }),
      RUNS
    );
  });

  it("throws on anything that is not a lattice level (callers treat a throw as not approved)", () => {
    expect(() => strictest(["APPROVE" as OutcomeLevel])).toThrow(TypeError);
    expect(() => strictest(["NEEDS_MANAGER", "approve" as OutcomeLevel])).toThrow(TypeError);
    expect(() => strictest([] as unknown as [OutcomeLevel])).toThrow(TypeError);
  });
});

describe("combine never lowers an outcome", () => {
  it("is at least the rules outcome and at least every Jev floor, and is one of them", () => {
    fc.assert(
      fc.property(arbLevel, arbDecisions, arbExpected, fc.boolean(), (rules, decisions, expectedKinds, strictOwner) => {
        const result = combine({ rules, decisions, expectedKinds, strictOwner });
        atLeast(result.outcome, rules);
        expect(result.rules_outcome).toBe(rules);
        const floors = decisions.map((d) => jevVerdict(d, { strictOwner }).floor);
        for (const floor of floors) {
          atLeast(result.outcome, floor);
        }
        for (const d of decisions) {
          if (d !== null && (d as { status?: unknown }).status === "ok" && OUTCOME_LATTICE.includes((d as { outcome_floor: OutcomeLevel }).outcome_floor)) {
            atLeast(result.outcome, (d as { outcome_floor: OutcomeLevel }).outcome_floor);
          }
        }
        if (result.jev_outcome !== undefined) {
          atLeast(result.outcome, result.jev_outcome);
          expect(result.outcome).toBe(strictest([rules, result.jev_outcome]));
        } else {
          expect(result.outcome).toBe(rules);
        }
      }),
      RUNS
    );
  });

  it("adding a decision never lowers the outcome", () => {
    // An answer that fills an expected-but-missing kind replaces its "unavailable" placeholder, so
    // the expected kinds here are ones already answered (the placeholder case is tested below).
    fc.assert(
      fc.property(arbLevel, arbDecisions, arbDecision, fc.boolean(), fc.boolean(), (rules, decisions, extra, useExpected, strictOwner) => {
        const answered = decisions.map((d) => (d as { kind?: DecisionKind } | null)?.kind).filter((k): k is DecisionKind => k !== undefined);
        const expectedKinds = useExpected ? answered : undefined;
        const before = combine({ rules, decisions, expectedKinds, strictOwner });
        const after = combine({ rules, decisions: [...decisions, extra], expectedKinds, strictOwner });
        atLeast(after.outcome, before.outcome);
      }),
      RUNS
    );
  });

  it("a stricter rules outcome never gives a weaker result", () => {
    fc.assert(
      fc.property(arbLevel, arbLevel, arbDecisions, fc.boolean(), (a, b, decisions, strictOwner) => {
        const [low, high] = rank(a) <= rank(b) ? [a, b] : [b, a];
        atLeast(combine({ rules: high, decisions, strictOwner }).outcome, combine({ rules: low, decisions, strictOwner }).outcome);
      }),
      RUNS
    );
  });

  it("strict-owner never gives a weaker result than the default setting", () => {
    fc.assert(
      fc.property(arbLevel, arbDecisions, arbExpected, (rules, decisions, expectedKinds) => {
        atLeast(combine({ rules, decisions, expectedKinds, strictOwner: true }).outcome, combine({ rules, decisions, expectedKinds, strictOwner: false }).outcome);
      }),
      RUNS
    );
  });

  it("Jev unavailable (or malformed, or missing) → at least NEEDS_MANAGER; strict-owner → BLOCK", () => {
    fc.assert(
      fc.property(arbLevel, fc.oneof(arbUnavailable, arbMalformed), arbDecisions, (rules, down, others) => {
        const normal = combine({ rules, decisions: [...others, down], strictOwner: false });
        atLeast(normal.outcome, "NEEDS_MANAGER");
        expect(normal.jev_unavailable).toBe(true);
        expect(combine({ rules, decisions: [...others, down], strictOwner: true }).outcome).toBe("BLOCK");
      }),
      RUNS
    );
    fc.assert(
      fc.property(arbLevel, fc.subarray(KINDS, { minLength: 1 }), (rules, expectedKinds) => {
        const result = combine({ rules, decisions: [], expectedKinds, strictOwner: false });
        atLeast(result.outcome, "NEEDS_MANAGER");
        expect(result.reason_codes).toContain("JEV_UNAVAILABLE");
        expect(combine({ rules, decisions: [], expectedKinds, strictOwner: true }).outcome).toBe("BLOCK");
      }),
      RUNS
    );
  });

  it("a safety decision below θ → at least ESCALATE_REVIEW with JEV_LOW_CONFIDENCE, whatever floor Jev claimed", () => {
    fc.assert(
      fc.property(arbLevel, arbOk, (rules, d) => {
        const ok = d as Extract<DecisionResponse, { status: "ok" }>;
        fc.pre(SAFETY_KINDS.includes(ok.kind) && ok.confidence < DEFAULT_THETA.kinds[ok.kind].theta);
        const result = combine({ rules, decisions: [d], strictOwner: false });
        atLeast(result.outcome, "ESCALATE_REVIEW");
        expect(result.reason_codes).toContain("JEV_LOW_CONFIDENCE");
      }),
      RUNS
    );
  });

  it("θ comes only from the config: a decision carrying threshold 0 still escalates when below θ", () => {
    fc.assert(
      fc.property(arbLevel, arbOk, (rules, d) => {
        const ok = d as Extract<DecisionResponse, { status: "ok" }>;
        fc.pre(SAFETY_KINDS.includes(ok.kind) && ok.confidence < DEFAULT_THETA.kinds[ok.kind].theta);
        const result = combine({ rules, decisions: [{ ...ok, threshold: 0 }], strictOwner: false });
        atLeast(result.outcome, "ESCALATE_REVIEW");
        expect(result.reason_codes).toContain("JEV_LOW_CONFIDENCE");
      }),
      RUNS
    );
    // The WS10 case: a hand-built J3 `ok` match at confidence 0 with threshold 0.
    const forged = { decision_id: "jev_f0f0", kind: "J3", status: "ok", label: "match", confidence: 0, threshold: 0, outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J3_MATCH", model_version: "t", latency_ms: 1, replayed: false, synthetic: true } as DecisionResponse;
    const result = combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [forged], strictOwner: false });
    expect(result.outcome).toBe("ESCALATE_REVIEW");
    expect(result.reason_codes).toContain("JEV_LOW_CONFIDENCE");
  });

  it("uses the θ config passed in, and refuses one that switches off safety review", () => {
    const d = { decision_id: "jev_t9t9", kind: "J3", status: "ok", label: "match", confidence: 0.9, threshold: 0.8, outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J3_MATCH", model_version: "t", latency_ms: 1, replayed: false, synthetic: true } as DecisionResponse;
    expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [d], strictOwner: false }).outcome).toBe("APPROVE_WITHIN_LIMIT");
    const strict = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, J3: { theta: 0.95, safety: true } } };
    expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [d], strictOwner: false, theta: strict }).outcome).toBe("ESCALATE_REVIEW");
    const off = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, J3: { theta: 0.95, safety: false } } };
    expect(() => combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [d], strictOwner: false, theta: off })).toThrow();
  });

  it("a J3 mismatch below θ stays BLOCK and carries JEV_LOW_CONFIDENCE", () => {
    const d = { decision_id: "jev_m0m5", kind: "J3", status: "ok", label: "mismatch", confidence: 0.5, threshold: 0.8, outcome_floor: "BLOCK", reason_code: "J3_MISMATCH", model_version: "t", latency_ms: 1, replayed: false, synthetic: true } as DecisionResponse;
    for (const rules of OUTCOME_LATTICE) {
      const result = combine({ rules, decisions: [d], strictOwner: false });
      expect(result.outcome).toBe("BLOCK");
      expect(result.reason_codes).toEqual(expect.arrayContaining(["J3_MISMATCH", "JEV_LOW_CONFIDENCE"]));
    }
  });

  it("a floor below its reason code's catalogue level is raised to that level", () => {
    const d = { decision_id: "jev_x1y2", kind: "J3", status: "ok", label: "mismatch", confidence: 0.99, threshold: 0.8, outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "J3_MISMATCH", model_version: "t", latency_ms: 1, replayed: false, synthetic: true } as DecisionResponse;
    expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [d], strictOwner: false }).outcome).toBe("BLOCK");
  });
});

describe("combine is order-independent and idempotent", () => {
  it("any permutation of the decisions gives the same result", () => {
    fc.assert(
      fc.property(
        arbLevel,
        arbDecisions.chain((ds) => fc.tuple(fc.constant(ds), permutation(ds))),
        arbExpected.chain((ks) => fc.tuple(fc.constant(ks), ks === undefined ? fc.constant(undefined) : permutation(ks))),
        fc.boolean(),
        (rules, [decisions, shuffled], [expected, expectedShuffled], strictOwner) => {
          expect(combine({ rules, decisions: shuffled, expectedKinds: expectedShuffled, strictOwner })).toEqual(combine({ rules, decisions, expectedKinds: expected, strictOwner }));
        }
      ),
      RUNS
    );
  });

  it("repeating decisions changes nothing, and the result is a fixpoint", () => {
    fc.assert(
      fc.property(arbLevel, arbDecisions, arbExpected, fc.boolean(), (rules, decisions, expectedKinds, strictOwner) => {
        const once = combine({ rules, decisions, expectedKinds, strictOwner });
        expect(combine({ rules, decisions: [...decisions, ...decisions], expectedKinds, strictOwner })).toEqual(once);
        expect(combine({ rules: once.outcome, decisions, expectedKinds, strictOwner }).outcome).toBe(once.outcome);
      }),
      RUNS
    );
  });

  it("does not mutate its input", () => {
    fc.assert(
      fc.property(arbLevel, arbDecisions, fc.boolean(), (rules, decisions, strictOwner) => {
        const copy = structuredClone(decisions);
        combine({ rules, decisions, strictOwner });
        expect(decisions).toEqual(copy);
      }),
      { numRuns: 100 }
    );
  });
});

describe("design §4 examples", () => {
  const ok = (kind: DecisionKind, label: string, reason_code: ReasonCode, outcome_floor: OutcomeLevel, confidence = 0.95, threshold = 0.8) =>
    ({ decision_id: "jev_ex01", kind, status: "ok", label, confidence, threshold, outcome_floor, reason_code, model_version: "t", latency_ms: 1, replayed: true, synthetic: true }) as DecisionResponse;
  const down = (kind: DecisionKind) => ({ decision_id: "jev_ex02", kind, status: "unavailable", reason_code: "JEV_UNAVAILABLE", model_version: "t", latency_ms: 4000, replayed: false, synthetic: true }) as DecisionResponse;

  it.each([
    ["staff-limit order, Jev clean", "APPROVE_WITHIN_LIMIT", [ok("J3", "match", "J3_MATCH", "APPROVE_WITHIN_LIMIT")], false, "APPROVE_WITHIN_LIMIT"],
    ["staff-limit order, Jev down", "APPROVE_WITHIN_LIMIT", [down("J1")], false, "NEEDS_MANAGER"],
    ["staff-limit order, Jev down, strict-owner", "APPROVE_WITHIN_LIMIT", [down("J1")], true, "BLOCK"],
    ["owner-tier order, Jev down: stays owner", "NEEDS_OWNER", [down("J2")], false, "NEEDS_OWNER"],
    ["manager order, disguised split → owner (DECISIONS 16)", "NEEDS_MANAGER", [ok("J2", "split_intent", "SPLIT_DISGUISED_J2", "NEEDS_OWNER")], false, "NEEDS_OWNER"],
    ["substitute quote → BLOCK", "NEEDS_MANAGER", [ok("J3", "substitute", "J3_SUBSTITUTE", "BLOCK")], false, "BLOCK"],
    ["low-confidence match → review", "APPROVE_WITHIN_LIMIT", [ok("J3", "match", "J3_MATCH", "APPROVE_WITHIN_LIMIT", 0.5)], false, "ESCALATE_REVIEW"],
    ["rules BLOCK, Jev all clean: still BLOCK", "BLOCK", [ok("J5", "clean", "J5_CLEAN", "APPROVE_WITHIN_LIMIT"), ok("J3", "match", "J3_MATCH", "APPROVE_WITHIN_LIMIT")], false, "BLOCK"]
  ] as const)("%s", (_name, rules, decisions, strictOwner, expected) => {
    expect(combine({ rules, decisions, strictOwner }).outcome).toBe(expected);
  });

  it("J5 suspicious, unsure or missing keeps supplier free text quarantined", () => {
    expect(combine({ rules: "NEEDS_MANAGER", decisions: [ok("J5", "clean", "J5_CLEAN", "APPROVE_WITHIN_LIMIT")], strictOwner: false }).quarantine_free_text).toBe(false);
    expect(combine({ rules: "NEEDS_MANAGER", decisions: [ok("J5", "suspicious", "J5_INJECTION_QUARANTINED", "APPROVE_WITHIN_LIMIT")], strictOwner: false }).quarantine_free_text).toBe(true);
    expect(combine({ rules: "NEEDS_MANAGER", decisions: [ok("J5", "clean", "J5_CLEAN", "APPROVE_WITHIN_LIMIT", 0.5)], strictOwner: false }).quarantine_free_text).toBe(true);
    expect(combine({ rules: "NEEDS_MANAGER", decisions: [], expectedKinds: ["J5"], strictOwner: false }).quarantine_free_text).toBe(true);
  });

  it("throws on a rules outcome that is not a lattice level", () => {
    expect(() => combine({ rules: "OK" as OutcomeLevel, decisions: [], strictOwner: false })).toThrow(TypeError);
  });
});

describe("an earlier stage's Jev result", () => {
  const arbEarlier = fc.record({ outcome: arbLevel, reason_codes: fc.subarray([...REASON_CODES]), linked_request_ids: fc.subarray(UUIDS) });

  it("only raises: the result is the stricter of the two, and loses nothing", () => {
    fc.assert(
      fc.property(arbLevel, arbDecisions, arbEarlier, fc.boolean(), (rules, decisions, earlier, strictOwner) => {
        const without = combine({ rules, decisions, strictOwner });
        const result = combine({ rules, decisions, earlier, strictOwner });
        expect(result.outcome).toBe(strictest([without.outcome, earlier.outcome]));
        atLeast(result.jev_outcome!, earlier.outcome);
        expect(result.rules_outcome).toBe(rules);
        expect(result.reason_codes).toEqual(expect.arrayContaining(without.reason_codes));
        expect(result.linked_request_ids).toEqual(expect.arrayContaining([...without.linked_request_ids, ...earlier.linked_request_ids]));
        // The rules' own codes are not Jev's to carry.
        expect(result.reason_codes.every((c) => JEV_CODES.includes(c))).toBe(true);
        expect(result.reason_codes).toEqual(expect.arrayContaining(earlier.reason_codes.filter((c) => JEV_CODES.includes(c))));
      }),
      RUNS
    );
  });

  it("throws on a level that isn't on the lattice", () => {
    expect(() => combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [], earlier: { outcome: "FINE" as OutcomeLevel, reason_codes: [] }, strictOwner: false })).toThrow(TypeError);
  });
});
