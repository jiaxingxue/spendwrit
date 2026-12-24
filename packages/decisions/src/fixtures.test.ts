/**
 * Fixture tests per decision type (build plan §2 WS9 acceptance). Every recorded decision for J1, J2,
 * J3 and J5 is replayed through the mock client and must give a schema-valid response with the
 * expected label, floor and reason code, and the expected combined outcome. All data is synthetic.
 */
import { describe, expect, it } from "vitest";
import { OUTCOME_LATTICE, REQUIRED_DECISION_KINDS, type DecisionRequest, type DecisionResponse, type OutcomeLevel } from "@spendwrit/contracts";
import goldenJ2Request from "@spendwrit/contracts/fixtures/valid/decision-request/j2-split.json" with { type: "json" };
import goldenJ3Request from "@spendwrit/contracts/fixtures/valid/decision-request/j3.json" with { type: "json" };
import goldenJ5Request from "@spendwrit/contracts/fixtures/valid/decision-request/j5.json" with { type: "json" };
import goldenJ1Request from "@spendwrit/contracts/fixtures/valid/decision-request/j1.json" with { type: "json" };
import goldenJ2Response from "@spendwrit/contracts/fixtures/valid/decision-response/j2-split-intent.json" with { type: "json" };
import goldenJ3Response from "@spendwrit/contracts/fixtures/valid/decision-response/j3-match.json" with { type: "json" };
import { combine } from "../combiner/index.js";
import { RECORDED_DECISIONS } from "../fixtures/recorded/index.js";
import { OPTION_SETS } from "./option-sets.js";
import { createReplayClient } from "./replay-client.js";
import { requestFor, schemaErrors } from "./test-support.js";

const client = createReplayClient({ recordings: RECORDED_DECISIONS });
const strictClient = createReplayClient({ recordings: RECORDED_DECISIONS, strictOwner: true });

interface Expected {
  status: "ok" | "unavailable";
  label?: string;
  outcome_floor?: OutcomeLevel;
  reason_code: string;
  category?: string;
  ledger_account?: string;
  linked_request_ids?: string[];
  low_confidence?: boolean;
  quarantine?: boolean;
}

const rank = (level: OutcomeLevel) => OUTCOME_LATTICE.indexOf(level);

describe("recordings", () => {
  it("are all synthetic, uniquely named and labelled as hand-written (no live Jev yet)", () => {
    const ids = RECORDED_DECISIONS.map((r) => r.recording_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of RECORDED_DECISIONS) {
      expect(r.synthetic).toBe(true);
      expect(r.source).toMatch(/synthetic/i);
      expect(r.expected).toBeDefined();
    }
    expect(client.size).toBe(RECORDED_DECISIONS.length);
  });

  it.each([...REQUIRED_DECISION_KINDS])("cover every %s label in the option set", (kind) => {
    const labels = new Set(RECORDED_DECISIONS.filter((r) => r.request.kind === kind && r.answer !== null).map((r) => r.answer?.label));
    for (const option of OPTION_SETS[kind]) {
      expect(labels).toContain(option.label);
    }
  });
});

describe.each([...REQUIRED_DECISION_KINDS])("%s fixtures", (kind) => {
  const recordings = RECORDED_DECISIONS.filter((r) => r.request.kind === kind);

  it("has at least three recordings, including one that must go to a human", () => {
    expect(recordings.length).toBeGreaterThanOrEqual(3);
    expect(recordings.some((r) => (r.expected as unknown as Expected).status === "unavailable" || (r.expected as unknown as Expected).low_confidence === true)).toBe(true);
  });

  it.each(recordings.map((r) => [r.recording_id, r] as const))("%s replays as expected", async (_id, recording) => {
    const expected = recording.expected as unknown as Expected;
    const request = requestFor(recording);
    expect(schemaErrors("request", request)).toBeNull();

    const response = await client.decide(request);
    expect(schemaErrors("response", response)).toBeNull();
    expect(response.decision_id).toBe(request.decision_id);
    expect(response.kind).toBe(kind);
    expect(response.status).toBe(expected.status);
    expect(response.reason_code).toBe(expected.reason_code);
    expect(response.synthetic).toBe(true);

    if (response.status === "ok") {
      expect(response.replayed).toBe(true);
      expect(response.label).toBe(expected.label);
      expect(response.outcome_floor).toBe(expected.outcome_floor);
      expect(response.confidence).toBe(recording.answer?.confidence);
      expect(response.category).toBe(expected.category);
      expect(response.ledger_account).toBe(expected.ledger_account);
      expect(response.linked_request_ids).toEqual(expected.linked_request_ids);
      // J1 is not a safety decision: low confidence there does not escalate.
      expect(response.confidence < response.threshold && kind !== "J1").toBe(expected.low_confidence === true);
    }

    // Combined with every rules outcome: never lower than either side; strict-owner never weaker.
    for (const rules of OUTCOME_LATTICE) {
      const combined = combine({ rules, decisions: [response], strictOwner: false });
      expect(rank(combined.outcome)).toBeGreaterThanOrEqual(rank(rules));
      if (expected.status === "unavailable") {
        expect(rank(combined.outcome)).toBeGreaterThanOrEqual(rank("NEEDS_MANAGER"));
        expect(combined.reason_codes).toContain("JEV_UNAVAILABLE");
      } else {
        expect(rank(combined.outcome)).toBeGreaterThanOrEqual(rank(expected.outcome_floor as OutcomeLevel));
      }
      if (expected.low_confidence === true) {
        expect(combined.reason_codes).toContain("JEV_LOW_CONFIDENCE");
        expect(rank(combined.outcome)).toBeGreaterThanOrEqual(rank("ESCALATE_REVIEW"));
      }
      if (kind === "J5") {
        expect(combined.quarantine_free_text).toBe(expected.quarantine === true);
      }
    }

    // Rules would auto-approve: the outcome a human sees.
    const fromApprove = combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [response], strictOwner: false }).outcome;
    expect(fromApprove).toBe(expected.status === "unavailable" ? "NEEDS_MANAGER" : expected.outcome_floor);

    const strict = await strictClient.decide(request);
    expect(schemaErrors("response", strict)).toBeNull();
    if (expected.status === "unavailable") {
      expect(strict.reason_code).toBe("JEV_UNAVAILABLE_STRICT_OWNER");
      expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [strict], strictOwner: true }).outcome).toBe("BLOCK");
    }
  });
});

describe("contract golden fixtures replay consistently", () => {
  it.each([
    ["J1", goldenJ1Request],
    ["J2", goldenJ2Request],
    ["J3", goldenJ3Request],
    ["J5", goldenJ5Request]
  ])("the golden %s request has a recording", async (_kind, golden) => {
    const response = await client.decide(golden as DecisionRequest);
    expect(response.status).toBe("ok");
    expect(response.decision_id).toBe(golden.decision_id);
  });

  it.each([
    [goldenJ2Request, goldenJ2Response],
    [goldenJ3Request, goldenJ3Response]
  ])("agrees with the golden response for %#", async (request, golden) => {
    const response = (await client.decide(request as DecisionRequest)) as DecisionResponse & Record<string, unknown>;
    for (const key of ["decision_id", "kind", "status", "label", "confidence", "threshold", "outcome_floor", "reason_code", "linked_request_ids"] as const) {
      expect(response[key], key).toEqual((golden as Record<string, unknown>)[key]);
    }
  });
});
