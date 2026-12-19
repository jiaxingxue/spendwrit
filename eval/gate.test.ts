import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const EVAL = dirname(fileURLToPath(import.meta.url));
const SCENARIOS = join(EVAL, "fixtures/scenarios");
const temps: string[] = [];

const DAY1 = "2026-12-19T12:00:00-08:00";

function gate(scenarios = SCENARIOS, holdout = join(EVAL, "holdout/holdout-labels.sha256"), extra: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [join(EVAL, "gate.mjs"), "--scenarios", scenarios, "--holdout", holdout, ...extra], {
    encoding: "utf8",
    env: { ...process.env, EVAL_REQUIRE_HOLDOUT: "", EVAL_NOW: DAY1, ...env }
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const THRESHOLDS = join(EVAL, "thresholds.json");
type Thresholds = { metrics: Record<string, { bound: string; value: number }> };

function thresholdFile(dir: string, name: string, change: (t: Thresholds) => void): string {
  const t = JSON.parse(readFileSync(THRESHOLDS, "utf8")) as Thresholds;
  change(t);
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(t));
  return path;
}

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "ws10-gate-"));
  temps.push(dir);
  cpSync(SCENARIOS, join(dir, "s"), { recursive: true });
  cpSync(join(EVAL, "fixtures/adaptive"), join(dir, "adaptive"), { recursive: true });
  return dir;
}

function edit(dir: string, file: string, change: (s: Record<string, unknown>) => void): void {
  const path = join(dir, "s", file);
  const s = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(s);
  writeFileSync(path, JSON.stringify(s));
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("eval gate v0", () => {
  it("passes on the committed suite: 30 scenarios, 8/16/6, schema-valid, catalogue codes", () => {
    const r = gate();
    expect(r.out).toContain("30 scenarios (happy 8, blocked 16, jev 6)");
    expect(r.code).toBe(0);
  });

  it("fails on a schema violation (synthetic must be true)", () => {
    const d = copy();
    edit(d, "S02-staff-limit.json", (s) => (s.synthetic = false));
    const r = gate(join(d, "s"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("S02-staff-limit.json: schema");
  });

  it("fails when the category split is wrong", () => {
    const d = copy();
    edit(d, "S30-jev-low-confidence.json", (s) => (s.category = "blocked"));
    const r = gate(join(d, "s"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("expected 6 jev scenarios, found 5");
  });

  it("fails on a duplicate id and on a missing scenario", () => {
    const d = copy();
    edit(d, "S03-owner-tier.json", (s) => (s.id = "S02-staff-limit"));
    rmSync(join(d, "s", "S04-acp-supplier-b.json"));
    const r = gate(join(d, "s"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("does not match the file name");
    expect(r.out).toContain("found 29");
  });

  it("checks the hold-out hash file only when present, and its exact format", () => {
    const d = copy();
    const good = join(d, "good.sha256");
    const bad = join(d, "bad.sha256");
    writeFileSync(good, `${"ab".repeat(32)}  holdout-labels.jsonl\n`);
    writeFileSync(bad, "latest\n");
    expect(gate(SCENARIOS, good).out).toContain("hold-out hash well-formed");
    expect(gate(SCENARIOS, bad).code).toBe(1);
    expect(gate(SCENARIOS, join(d, "absent.sha256")).out).toContain("hold-out hash absent");
  });

  it("checks the 10 adaptive-injection seeds: count, base scenario, attacked field, codes", () => {
    const d = copy();
    const path = join(d, "adaptive", "seeds.json");
    const f = JSON.parse(readFileSync(path, "utf8")) as { seeds: Record<string, unknown>[] };
    f.seeds = f.seeds.slice(0, 9).map((sd, i) => (i === 0 ? { ...sd, base: "S99-none", attacked_field: "steps.text" } : sd));
    writeFileSync(path, JSON.stringify(f));
    const r = gate(join(d, "s"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("expected 10 attack seeds, found 9");
    expect(r.out).toContain("adaptive A01: base scenario S99-none not in the suite");
    expect(r.out).toContain("adaptive A01: attacked_field must be");
  });

  it("requires the hold-out hash from 20 Dec 2026 in Los Angeles, or earlier with EVAL_REQUIRE_HOLDOUT=1", () => {
    const absent = join(copy(), "absent.sha256");
    expect(gate(SCENARIOS, absent, [], { EVAL_NOW: "2026-12-20T07:59:00Z" }).code).toBe(0); // 23:59 on 19 Dec in LA
    const late = gate(SCENARIOS, absent, [], { EVAL_NOW: "2026-12-20T08:00:00Z" });
    expect(late.code).toBe(1);
    expect(late.out).toContain("hold-out hash absent (required)");
    expect(gate(SCENARIOS, absent, [], { EVAL_REQUIRE_HOLDOUT: "1" }).code).toBe(1);
  });

  it("rejects a fault left in step args and a verify_chain step without expect.verify", () => {
    const d = copy();
    type Step = { n: number; args?: object; expect?: object };
    edit(d, "S18-ofac-hit.json", (s) => (s.steps = (s.steps as Step[]).map((st) => (st.n === 4 ? { ...st, args: { fixture: { x: 1 } } } : st))));
    edit(d, "S19-tampered-receipt.json", (s) => (s.steps = (s.steps as Step[]).map((st) => (st.n === 8 ? { ...st, expect: undefined } : st))));
    const r = gate(join(d, "s"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("S18-ofac-hit.json: step 4 puts a fault in args.fixture");
    expect(r.out).toContain("S19-tampered-receipt.json: step 8 verify_chain has no expect.verify");
  });

  it("enforces the threshold ratchet against the base: no lower min, no higher max, no dropped metric", () => {
    const d = copy();
    const ok = thresholdFile(d, "ok.json", (t) => (t.metrics.kill_switch_ms = { bound: "max", value: 9000 })); // base was looser
    expect(gate(SCENARIOS, join(d, "absent"), ["--base-thresholds", ok]).out).toContain("ratchet vs");
    expect(gate(SCENARIOS, join(d, "absent"), ["--base-thresholds", ok]).code).toBe(0);
    const stricter = thresholdFile(d, "strict.json", (t) => {
      t.metrics.scenario_count = { bound: "min", value: 31 };
      t.metrics.kill_switch_ms = { bound: "max", value: 3000 };
      t.metrics.extra_metric = { bound: "min", value: 0.5 };
    });
    const r = gate(SCENARIOS, join(d, "absent"), ["--base-thresholds", stricter]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("scenario_count regressed from min 31 to 30");
    expect(r.out).toContain("kill_switch_ms regressed from max 3000 to 5000");
    expect(r.out).toContain("extra_metric was removed");
    expect(gate(SCENARIOS, join(d, "absent"), ["--base-thresholds", join(d, "none.json")]).out).toContain("ratchet skipped");
    const bad = thresholdFile(d, "bad.json", (t) => (t.metrics.kill_switch_ms = { bound: "about", value: 1 }));
    expect(gate(SCENARIOS, join(d, "absent"), ["--thresholds", bad]).code).toBe(1);
  });
});
