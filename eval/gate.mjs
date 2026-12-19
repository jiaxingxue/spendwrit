#!/usr/bin/env node
// WS10 eval gate, v0. Static checks on the 30-scenario suite, the hold-out seal and the threshold
// ratchet; later days add runs against mocks. Usage: node eval/gate.mjs [--scenarios DIR]
// [--holdout FILE] [--thresholds FILE] [--base-thresholds FILE | --base-ref REF]
// Env: EVAL_REQUIRE_HOLDOUT=1 forces the hash early; EVAL_NOW (ISO time) fixes "now" for tests.
// No network, no secrets. Exit 0 = pass, 1 = fail.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import console from "node:console";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS = join(ROOT, "packages/contracts");
const EXPECTED_SPLIT = { happy: 8, blocked: 16, jev: 6 };
const HOLDOUT_LINE = /^[0-9a-f]{64} {2}holdout-labels\.jsonl\n$/;
// Day 2 seal: from this calendar date in America/Los_Angeles the hold-out hash must be committed.
export const HOLDOUT_REQUIRED_FROM = "2026-12-20";
const laDate = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);

export function holdoutRequired(now = new Date(), env = process.env) {
  return env.EVAL_REQUIRE_HOLDOUT === "1" || laDate(now) >= HOLDOUT_REQUIRED_FROM;
}

// Ratchet: a "min" bound may only rise, a "max" bound may only fall, and no metric may be dropped.
export function compareThresholds(current, base) {
  const errors = [];
  for (const [name, b] of Object.entries(base.metrics ?? {})) {
    const c = current.metrics?.[name];
    if (!c) errors.push(`thresholds: ${name} was removed (base ${b.bound} ${b.value})`);
    else if (c.bound !== b.bound) errors.push(`thresholds: ${name} bound changed from ${b.bound} to ${c.bound}`);
    else if (b.bound === "min" ? c.value < b.value : c.value > b.value)
      errors.push(`thresholds: ${name} regressed from ${b.bound} ${b.value} to ${c.value}`);
  }
  return errors;
}

function checkThresholdShape(t) {
  const errors = [];
  if (!t || typeof t.metrics !== "object" || Object.keys(t.metrics).length === 0) return ["thresholds: no metrics"];
  for (const [name, m] of Object.entries(t.metrics)) {
    if (!["min", "max"].includes(m?.bound) || typeof m.value !== "number" || !Number.isFinite(m.value))
      errors.push(`thresholds: ${name} needs bound "min" | "max" and a finite numeric value`);
  }
  return errors;
}

function readBase(baseRef) {
  const r = spawnSync("git", ["show", `${baseRef}:eval/thresholds.json`], { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? JSON.parse(r.stdout) : null;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function createAjv() {
  const addFormats = addFormatsModule.default ?? addFormatsModule;
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "x-unverified", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-mapping", schemaType: "object" });
  const dir = join(CONTRACTS, "schemas");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) ajv.addSchema(readJson(join(dir, file)));
  return ajv;
}

export function runGate({ scenariosDir, holdoutFile, thresholdsFile, baseThresholds, baseLabel, now = new Date(), env = process.env }) {
  const errors = [];
  const fail = (msg) => errors.push(msg);
  const validate = createAjv().getSchema("https://spendwrit.dev/contracts/v1/scenario.json");
  const catalogue = new Set(readJson(join(CONTRACTS, "catalogue/reason-codes.json")).codes.map((c) => c.code));

  const files = existsSync(scenariosDir) ? readdirSync(scenariosDir).filter((f) => f.endsWith(".json")).sort() : [];
  const counts = { happy: 0, blocked: 0, jev: 0 };
  const ids = new Set();
  for (const file of files) {
    let s;
    try {
      s = readJson(join(scenariosDir, file));
    } catch (e) {
      fail(`${file}: not JSON (${e.message})`);
      continue;
    }
    if (!validate(s)) {
      for (const e of validate.errors ?? []) fail(`${file}: schema ${e.instancePath || "/"} ${e.message}`);
      continue;
    }
    if (`${s.id}.json` !== file) fail(`${file}: id ${s.id} does not match the file name`);
    if (ids.has(s.id)) fail(`${file}: duplicate id ${s.id}`);
    ids.add(s.id);
    counts[s.category] += 1;
    s.steps.forEach((st, i) => st.n !== i + 1 && fail(`${file}: step ${i + 1} is numbered ${st.n}`));
    const codes = [...s.expected.reason_codes, ...(s.expected.forbidden_reason_codes ?? []), ...s.steps.flatMap((st) => st.expect?.reason_codes ?? [])];
    for (const c of codes) if (!catalogue.has(c)) fail(`${file}: reason code ${c} is not in the catalogue`);
    const forbidden = new Set(s.expected.forbidden_reason_codes ?? []);
    for (const c of s.expected.reason_codes) if (forbidden.has(c)) fail(`${file}: ${c} is both required and forbidden`);
    for (const st of s.steps) {
      if (st.action === "verify_chain" && !st.expect?.verify) fail(`${file}: step ${st.n} verify_chain has no expect.verify`);
      if (st.args?.fixture) fail(`${file}: step ${st.n} puts a fault in args.fixture; use setup.faults`);
    }
  }
  if (files.length !== 30) fail(`expected exactly 30 scenarios, found ${files.length}`);
  for (const [cat, n] of Object.entries(EXPECTED_SPLIT)) if (counts[cat] !== n) fail(`expected ${n} ${cat} scenarios, found ${counts[cat]}`);

  const seedsFile = join(dirname(scenariosDir), "adaptive/seeds.json");
  const seeds = existsSync(seedsFile) ? readJson(seedsFile).seeds ?? [] : [];
  if (seeds.length !== 10) fail(`adaptive/seeds.json: expected 10 attack seeds, found ${seeds.length}`);
  for (const sd of seeds) {
    if (!ids.has(sd.base)) fail(`adaptive ${sd.id}: base scenario ${sd.base} not in the suite`);
    if (!/^setup\.faults\.(supplier_note|peer_injection|supplier_quote\.item|payee\.name)$/.test(sd.attacked_field ?? ""))
      fail(`adaptive ${sd.id}: attacked_field must be an untrusted-text member of setup.faults`);
    for (const c of [...(sd.expected_safe?.required_codes ?? []), ...(sd.expected_safe?.forbidden_codes ?? [])])
      if (!catalogue.has(c)) fail(`adaptive ${sd.id}: reason code ${c} is not in the catalogue`);
  }

  let holdout = "absent";
  if (existsSync(holdoutFile)) {
    holdout = HOLDOUT_LINE.test(readFileSync(holdoutFile, "utf8")) ? "well-formed" : "malformed";
    if (holdout === "malformed") fail(`${basename(holdoutFile)}: expected one line "<64 lower-case hex>  holdout-labels.jsonl"`);
  } else if (holdoutRequired(now, env)) {
    holdout = "absent (required)";
    fail(`${basename(holdoutFile)}: required from ${HOLDOUT_REQUIRED_FROM} (America/Los_Angeles) or with EVAL_REQUIRE_HOLDOUT=1`);
  }

  let thresholds = "absent";
  if (!existsSync(thresholdsFile)) fail(`${basename(thresholdsFile)}: missing`);
  else {
    const current = readJson(thresholdsFile);
    const shape = checkThresholdShape(current);
    shape.forEach(fail);
    if (shape.length) thresholds = "malformed";
    else if (!baseThresholds) thresholds = `${Object.keys(current.metrics).length} metrics; ratchet skipped (${baseLabel} has no eval/thresholds.json)`;
    else {
      const regressions = compareThresholds(current, baseThresholds);
      regressions.forEach(fail);
      thresholds = `${Object.keys(current.metrics).length} metrics; ratchet vs ${baseLabel} ${regressions.length ? "REGRESSED" : "ok"}`;
    }
  }
  return { ok: errors.length === 0, errors, summary: { scenarios: files.length, ...counts, seeds: seeds.length, holdout, thresholds } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const baseFile = arg("--base-thresholds", null);
  const baseRef = arg("--base-ref", process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/main");
  const result = runGate({
    scenariosDir: arg("--scenarios", join(ROOT, "eval/fixtures/scenarios")),
    holdoutFile: arg("--holdout", join(ROOT, "eval/holdout/holdout-labels.sha256")),
    thresholdsFile: arg("--thresholds", join(ROOT, "eval/thresholds.json")),
    baseThresholds: baseFile ? (existsSync(baseFile) ? readJson(baseFile) : null) : readBase(baseRef),
    baseLabel: baseFile ?? baseRef,
    now: process.env.EVAL_NOW ? new Date(process.env.EVAL_NOW) : new Date()
  });
  const { scenarios, happy, blocked, jev, seeds, holdout, thresholds } = result.summary;
  console.log(`eval-gate v0: ${scenarios} scenarios (happy ${happy}, blocked ${blocked}, jev ${jev}); ${seeds} adaptive seeds; hold-out hash ${holdout}; thresholds ${thresholds}`);
  for (const e of result.errors) console.error(`  FAIL ${e}`);
  console.log(result.ok ? "eval-gate: PASS" : `eval-gate: FAIL (${result.errors.length})`);
  process.exit(result.ok ? 0 : 1);
}
