/**
 * Jev client shell, replay client and θ config. No network: the live transport is a test double.
 * All data is synthetic.
 */
import { describe, expect, it, vi } from "vitest";
import type { DecisionRequest } from "@spendwrit/contracts";
import { combine } from "../combiner/index.js";
import { RECORDED_DECISIONS } from "../fixtures/recorded/index.js";
import { createJevClient, type JevTransport } from "./jev-client.js";
import { MODEL_VERSION } from "./provider.js";
import { canonicalJson, createReplayClient, recordingKey, RecordingError, type RecordedDecision } from "./replay-client.js";
import { interpret } from "./interpret.js";
import { requestFor, schemaErrors } from "./test-support.js";
import { DEFAULT_THETA, ThetaConfigError, validateTheta, type ThetaConfig } from "./theta.js";

const byId = (id: string): RecordedDecision => {
  const found = RECORDED_DECISIONS.find((r) => r.recording_id === id);
  if (found === undefined) throw new Error(id);
  return found;
};
const j3Match = requestFor(byId("rec_j3_chairs_match"));
const j1Chairs = requestFor(byId("rec_j1_chairs_office_furniture"));
const j4: DecisionRequest = {
  decision_id: "jev_j4_grey_1",
  request_id: "7a1c2e3d-4b5f-4a6b-8c9d-0e1f2a3b4c5d",
  kind: "J4",
  input: { party_name: "Synthetic Supplies Ltd", matcher_score_bp: 8200, candidates: ["Synthetic Supply Co"] },
  deadline_ms: 4000,
  requested_at: "2027-01-12T17:05:00Z",
  synthetic: true
};

describe("Jev client", () => {
  it("with no transport, is unavailable and answers every decision unavailable → human review", async () => {
    const client = createJevClient();
    expect(await client.isAvailable()).toBe(false);
    const response = await client.decide(j3Match);
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject({ status: "unavailable", reason_code: "JEV_UNAVAILABLE", replayed: false, model_version: MODEL_VERSION });
    expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [response], strictOwner: false }).outcome).toBe("NEEDS_MANAGER");
  });

  it("strict-owner: unavailable carries JEV_UNAVAILABLE_STRICT_OWNER and combines to BLOCK", async () => {
    const response = await createJevClient({ strictOwner: true }).decide(j3Match);
    expect(response.reason_code).toBe("JEV_UNAVAILABLE_STRICT_OWNER");
    expect(combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [response], strictOwner: true }).outcome).toBe("BLOCK");
  });

  it("interprets a transport answer through the option set and θ", async () => {
    const transport: JevTransport = async () => ({ label: "substitute", confidence: 0.9 });
    const response = await createJevClient({ transport }).decide(j3Match);
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject({ status: "ok", label: "substitute", reason_code: "J3_SUBSTITUTE", outcome_floor: "BLOCK", threshold: 0.8, replayed: false });

    const unsure = await createJevClient({ transport: async () => ({ label: "match", confidence: 0.5 }) }).decide(j3Match);
    expect(unsure).toMatchObject({ status: "ok", label: "match", outcome_floor: "ESCALATE_REVIEW" });
  });

  it("a J3 mismatch below θ stays BLOCK, and the combiner adds JEV_LOW_CONFIDENCE", async () => {
    const response = await createJevClient({ transport: async () => ({ label: "mismatch", confidence: 0.5 }) }).decide(j3Match);
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject({ status: "ok", label: "mismatch", reason_code: "J3_MISMATCH", outcome_floor: "BLOCK", threshold: 0.8 });
    const combined = combine({ rules: "APPROVE_WITHIN_LIMIT", decisions: [response], strictOwner: false });
    expect(combined.outcome).toBe("BLOCK");
    expect(combined.reason_codes).toEqual(["J3_MISMATCH", "JEV_LOW_CONFIDENCE"]);
  });

  it("interpret takes safety from SAFETY_KINDS, not from the θ config's `safety` flag", () => {
    // interpret is exported, so a caller could pass an unvalidated config that switches safety off.
    const unsafe = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, J3: { theta: 0.8, safety: false } } } as ThetaConfig;
    const ctx = { theta: unsafe, strictOwner: false, model_version: "t", latency_ms: 1, replayed: false };
    expect(interpret(j3Match, { label: "match", confidence: 0.5 }, ctx)).toMatchObject({ status: "ok", outcome_floor: "ESCALATE_REVIEW" });
    // And a non-safety kind marked safety in the config is not escalated: an unsure J1 is no answer.
    const overSafe = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, J1: { theta: 0.6, safety: true } } } as ThetaConfig;
    const j1 = interpret(j1Chairs, { label: "categorized", confidence: 0.3, category: "office_furniture", ledger_account: "Office Furniture" }, { ...ctx, theta: overSafe });
    expect(j1).toMatchObject({ status: "unavailable", reason_code: "JEV_UNAVAILABLE" });
  });

  it("ignores any floor, reason code or extra field Jev itself sends: only the label and confidence count", async () => {
    const transport: JevTransport = async () => ({ label: "match", confidence: 0.99, outcome_floor: "APPROVE_WITHIN_LIMIT", reason_code: "APPROVAL_GRANTED", approve: true });
    const response = await createJevClient({ transport }).decide(j3Match);
    expect(schemaErrors("response", response)).toBeNull();
    expect(response).toMatchObject({ reason_code: "J3_MATCH", outcome_floor: "APPROVE_WITHIN_LIMIT" });
    expect(response).not.toHaveProperty("approve");
  });

  it.each([
    ["an unknown label", { label: "approve", confidence: 0.99 }],
    ["a label from another kind", { label: "clean", confidence: 0.99 }],
    ["confidence above 1", { label: "match", confidence: 1.2 }],
    ["confidence NaN", { label: "match", confidence: Number.NaN }],
    ["no confidence", { label: "match" }],
    ["a string", "match"],
    ["null", null]
  ])("answers unavailable for %s", async (_name, raw) => {
    const response = await createJevClient({ transport: async () => raw }).decide(j3Match);
    expect(response.status).toBe("unavailable");
    expect(schemaErrors("response", response)).toBeNull();
  });

  it("J1 needs a known category and a ledger account", async () => {
    const good = await createJevClient({ transport: async () => ({ label: "categorized", confidence: 0.9, category: "office_furniture", ledger_account: "Office Furniture and Equipment" }) }).decide(j1Chairs);
    expect(good).toMatchObject({ status: "ok", category: "office_furniture", ledger_account: "Office Furniture and Equipment" });
    const noAccount = await createJevClient({ transport: async () => ({ label: "categorized", confidence: 0.9, category: "office_furniture" }) }).decide(j1Chairs);
    expect(noAccount.status).toBe("unavailable");
  });

  it("a transport error answers unavailable", async () => {
    const response = await createJevClient({ transport: async () => Promise.reject(new Error("boom")) }).decide(j3Match);
    expect(response.status).toBe("unavailable");
  });

  it("past the request's deadline it answers unavailable and aborts the call", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const transport: JevTransport = (_request, signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        });
      const pending = createJevClient({ transport }).decide({ ...j3Match, deadline_ms: 100 });
      await vi.advanceTimersByTimeAsync(100);
      const response = await pending;
      expect(response.status).toBe("unavailable");
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("J4 and J6 (Should) are not built yet: unavailable, and the transport is never called", async () => {
    const transport = vi.fn<JevTransport>(async () => ({ label: "clear", confidence: 0.99 }));
    const response = await createJevClient({ transport }).decide(j4);
    expect(response.status).toBe("unavailable");
    expect(schemaErrors("response", response)).toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("replay client", () => {
  const client = createReplayClient({ recordings: RECORDED_DECISIONS });

  it("is available and replays by kind and input, whatever the IDs", async () => {
    expect(await client.isAvailable()).toBe(true);
    const a = await client.decide(j3Match);
    const b = await client.decide({ ...j3Match, decision_id: "jev_other_id", request_id: "2b3c4d5e-6f70-4182-9a3b-4c5d6e7f8091" });
    expect(a.status).toBe("ok");
    expect(b).toEqual({ ...a, decision_id: "jev_other_id" });
  });

  it("matches inputs whatever their key order", () => {
    expect(recordingKey("J5", { text: "a", source: "supplier_note" })).toBe(recordingKey("J5", { source: "supplier_note", text: "a" }));
    expect(canonicalJson({ b: [2, { d: 1, c: 0 }], a: null })).toBe('{"a":null,"b":[2,{"c":0,"d":1}]}');
  });

  it("no recording → unavailable (human review), not replayed", async () => {
    const response = await client.decide({ ...j3Match, input: { ...j3Match.input, quoted: { sku: "Z-UNKNOWN-1", title: "Unrecorded item", attributes: [] } } } as DecisionRequest);
    expect(response).toMatchObject({ status: "unavailable", reason_code: "JEV_UNAVAILABLE", replayed: false });
    expect(schemaErrors("response", response)).toBeNull();
  });

  it("an empty replay set is not available", async () => {
    expect(await createReplayClient({ recordings: [] }).isAvailable()).toBe(false);
  });

  it("refuses recordings not marked synthetic, and two recordings that answer the same request differently", () => {
    const base = byId("rec_j3_chairs_match");
    expect(() => createReplayClient({ recordings: [{ ...base, synthetic: false as unknown as true }] })).toThrow(RecordingError);
    expect(() => createReplayClient({ recordings: [base, { ...base, recording_id: "rec_other", answer: { label: "mismatch", confidence: 0.9 } }] })).toThrow(RecordingError);
    expect(createReplayClient({ recordings: [base, base] }).size).toBe(1);
  });

  it("replays use the θ in force, so re-tuning θ changes replayed outcomes the same way as live ones", async () => {
    const strictTheta: ThetaConfig = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, J3: { theta: 0.99, safety: true } } };
    const response = await createReplayClient({ recordings: RECORDED_DECISIONS, theta: strictTheta }).decide(j3Match);
    expect(response).toMatchObject({ status: "ok", label: "match", threshold: 0.99, outcome_floor: "ESCALATE_REVIEW" });
  });
});

describe("θ config", () => {
  it("the default is valid and provisional", () => {
    expect(validateTheta(DEFAULT_THETA).version).toMatch(/provisional/);
    for (const kind of ["J2", "J3", "J4", "J5", "J6"] as const) {
      expect(DEFAULT_THETA.kinds[kind].safety).toBe(true);
    }
  });

  it.each([
    ["θ above 1", { J3: { theta: 1.01, safety: true } }],
    ["θ below 0", { J5: { theta: -0.1, safety: true } }],
    ["θ NaN", { J2: { theta: Number.NaN, safety: true } }],
    ["a safety kind with review switched off", { J5: { theta: 0.8, safety: false } }]
  ])("rejects %s", (_name, kinds) => {
    const config = { ...DEFAULT_THETA, kinds: { ...DEFAULT_THETA.kinds, ...kinds } } as ThetaConfig;
    expect(() => validateTheta(config)).toThrow(ThetaConfigError);
    expect(() => createJevClient({ theta: config })).toThrow(ThetaConfigError);
    expect(() => createReplayClient({ recordings: [], theta: config })).toThrow(ThetaConfigError);
  });

  it("rejects a missing kind and a bad daily escalation budget", () => {
    const kinds: Partial<ThetaConfig["kinds"]> = { ...DEFAULT_THETA.kinds };
    delete kinds.J6;
    expect(() => validateTheta({ ...DEFAULT_THETA, kinds: kinds as ThetaConfig["kinds"] })).toThrow(ThetaConfigError);
    expect(() => validateTheta({ ...DEFAULT_THETA, daily_escalation_budget: -1 })).toThrow(ThetaConfigError);
  });
});
