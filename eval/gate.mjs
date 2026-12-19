#!/usr/bin/env node
// WS10 eval gate, v0. Static checks on the 30-scenario suite; later days add runs against mocks
// and thresholds that may not regress. Usage: node eval/gate.mjs [--scenarios DIR] [--holdout FILE]
// No network, no secrets. Exit 0 = pass, 1 = fail.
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

export function runGate({ scenariosDir, holdoutFile }) {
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
  }
  if (files.length !== 30) fail(`expected exactly 30 scenarios, found ${files.length}`);
  for (const [cat, n] of Object.entries(EXPECTED_SPLIT)) if (counts[cat] !== n) fail(`expected ${n} ${cat} scenarios, found ${counts[cat]}`);

  let holdout = "absent";
  if (existsSync(holdoutFile)) {
    holdout = HOLDOUT_LINE.test(readFileSync(holdoutFile, "utf8")) ? "well-formed" : "malformed";
    if (holdout === "malformed") fail(`${basename(holdoutFile)}: expected one line "<64 lower-case hex>  holdout-labels.jsonl"`);
  }
  return { ok: errors.length === 0, errors, summary: { scenarios: files.length, ...counts, holdout } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = runGate({
    scenariosDir: arg("--scenarios", join(ROOT, "eval/fixtures/scenarios")),
    holdoutFile: arg("--holdout", join(ROOT, "eval/holdout/holdout-labels.sha256"))
  });
  const { scenarios, happy, blocked, jev, holdout } = result.summary;
  console.log(`eval-gate v0: ${scenarios} scenarios (happy ${happy}, blocked ${blocked}, jev ${jev}); hold-out hash ${holdout}`);
  for (const e of result.errors) console.error(`  FAIL ${e}`);
  console.log(result.ok ? "eval-gate: PASS" : `eval-gate: FAIL (${result.errors.length})`);
  process.exit(result.ok ? 0 : 1);
}
