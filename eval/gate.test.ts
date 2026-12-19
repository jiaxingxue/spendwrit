import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const EVAL = dirname(fileURLToPath(import.meta.url));
const SCENARIOS = join(EVAL, "fixtures/scenarios");
const temps: string[] = [];

function gate(scenarios = SCENARIOS, holdout = join(EVAL, "holdout/holdout-labels.sha256")) {
  const r = spawnSync(process.execPath, [join(EVAL, "gate.mjs"), "--scenarios", scenarios, "--holdout", holdout], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "ws10-gate-"));
  temps.push(dir);
  cpSync(SCENARIOS, join(dir, "s"), { recursive: true });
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
});
