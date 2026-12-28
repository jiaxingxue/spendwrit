#!/usr/bin/env node
/* global Buffer */
/**
 * Runs the 30 scenarios on local copies of the real Workers, five times each, with recorded answers from
 * the outside decision service. No network, no key, no cost.
 *
 *   node eval/harness/run.mjs [--runs 5] [--only S01,S02] [--out eval/results/latest.json]
 *
 * It always writes every result, whatever it is. Exit code 0 means the run finished, not that all passed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { down, recorded } from "./jev.mjs";
import { runScenario } from "./scenario.mjs";
import { prepare, ROOT } from "./world.mjs";

const SCENARIOS = join(ROOT, "eval/fixtures/scenarios");
const ANSWERS = join(ROOT, "eval/fixtures/harness/answers.json");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

export function loadSuite() {
  const { scenarios: plans, prior, need_by } = json(join(ROOT, "eval/fixtures/harness/plan.json"));
  return readdirSync(SCENARIOS).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const scenario = json(join(SCENARIOS, f));
    return { scenario, plan: { ...plans[scenario.id], prior }, need_by };
  });
}

/** SpendWrit's final decision: where the purchase ended, the strictest outcome, and what happened to the money. */
const DECISION = /^(final state|strictest outcome|card made|card charge|charges \w+|the run stopped)\b/;
const decided = (run) => !run.wrong.some((d) => DECISION.test(d));

/** One status per scenario. "not built" and "not run" win over any result, so neither can read as passed. */
export function judge(plan, runs) {
  if (plan.not_run) return { status: "not run", reason: plan.not_run };
  const missing = plan.not_built ?? runs.find((r) => r.missing)?.missing;
  if (missing) return { status: "not built", reason: missing };
  if (runs.some((r) => r.unanswered > 0)) return { status: "not run", reason: "There is no recorded answer for a question this scenario asks the outside check." };
  return { status: runs.length > 0 && runs.every((r) => r.wrong.length === 0) ? "passed" : "failed" };
}

export async function runSuite({ runs = 5, only = null, answers, atOnce = 3, log = () => {} }) {
  const suite = loadSuite().filter(({ scenario }) => !only || only.some((id) => scenario.id.startsWith(id)));
  const parts = await prepare();
  const done = new Map(suite.map(({ scenario }) => [scenario.id, []]));
  const jobs = suite.flatMap((entry) => (entry.plan.purchase ? Array.from({ length: runs }, () => entry) : []));
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { scenario, plan, need_by } = job;
      const result = await runScenario(parts, scenario, plan, need_by, scenario.setup?.jev === "unavailable" ? down : recorded(answers));
      done.get(scenario.id).push(result);
      log(`${scenario.id}: ${result.wrong.length ? result.wrong.join("; ") : "as expected"}`);
    }
  }));
  return suite.map(({ scenario, plan }) => {
    const results = done.get(scenario.id);
    const { status, reason } = judge(plan, results);
    return {
      id: scenario.id, title: scenario.title, category: scenario.category, status, ...(reason ? { reason } : {}),
      runs: results.length, passed: status === "passed" || status === "failed" ? results.filter((r) => r.wrong.length === 0).length : 0,
      ...(status === "passed" || status === "failed" ? { decision_right: results.length > 0 && results.every(decided) } : {}),
      // Kept for "not built" too: what happens today instead.
      differences: status === "failed" || status === "not built" ? [...new Set(results.flatMap((r) => r.wrong))] : [],
      observed: results.map((r) => r.observed)
    };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
  const out = arg("--out", join(ROOT, "eval/results/latest.json"));
  const recordings = existsSync(ANSWERS) ? json(ANSWERS) : { answers: {} };
  const scenarios = await runSuite({ runs: Number(arg("--runs", "5")), only: arg("--only", null)?.split(","), answers: recordings.answers, log: (line) => process.stdout.write(`${line}\n`) });
  const files = readdirSync(SCENARIOS).sort().map((f) => readFileSync(join(SCENARIOS, f)));
  const result = {
    scope: "in our harness",
    date: new Date().toISOString().slice(0, 10),
    commit: git("rev-parse", "HEAD"),
    changed_files: git("status", "--porcelain", "--", "packages", "services", "sites", "eval/fixtures", "eval/harness") !== "",
    runs_each: Number(arg("--runs", "5")),
    scenarios_sha256: createHash("sha256").update(Buffer.concat(files)).digest("hex"),
    scenarios_last_changed: git("log", "-1", "--format=%as", "--", "eval/fixtures/scenarios"),
    answers: { recorded: recordings.recorded ?? null },
    totals: Object.fromEntries(["passed", "failed", "not built", "not run"].map((s) => [s, scenarios.filter((x) => x.status === s).length])),
    decisions_right: scenarios.filter((x) => x.decision_right).length,
    scenarios,
    synthetic: true
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  process.stdout.write(`${JSON.stringify(result.totals)} -> ${out}\n`);
  process.exit(0);
}
