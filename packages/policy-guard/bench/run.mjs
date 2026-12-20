/* global process, console, performance */
/**
 * S1 benchmark runner: bundles the entries with esbuild, runs the Node bench in fresh child
 * processes and the Worker bench in local workerd through Miniflare. Prints JSON results.
 * Usage (from the repo root): node packages/policy-guard/bench/run.mjs
 * Nothing is deployed; Miniflare runs workerd on localhost only.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(tmpdir(), "spendwrit-policy-guard-bench");
mkdirSync(out, { recursive: true });
const require = createRequire(import.meta.url);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// --- Node
await build({ entryPoints: [join(here, "node-entry.ts")], outfile: join(out, "node.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "warning" });
const initRuns = [];
for (let i = 0; i < 7; i += 1) {
  initRuns.push(JSON.parse(execFileSync(process.execPath, [join(out, "node.mjs"), "init"], { encoding: "utf8", env: { ...process.env, CEDAR_WASM_PATH: require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm") } })));
}
const nodeInit = Object.fromEntries(Object.keys(initRuns[0]).filter((k) => k !== "mode").map((k) => [k, median(initRuns.map((r) => r[k]))]));
const nodeCalls = JSON.parse(execFileSync(process.execPath, [join(out, "node.mjs"), "calls", "20000"], { encoding: "utf8", env: { ...process.env, CEDAR_WASM_PATH: require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm") } }));

// --- workerd (Miniflare)
const wasmAlias = { name: "wasm-alias", setup(b) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
await build({ entryPoints: [join(here, "worker-entry.ts")], outfile: join(out, "worker.mjs"), bundle: true, platform: "neutral", format: "esm", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasmAlias], logLevel: "warning" });
copyFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm"), join(out, "cedar_wasm_bg.wasm"));
await build({ stdin: { contents: "export default { fetch() { return new Response('ok'); } };", loader: "js" }, outfile: join(out, "empty.mjs"), format: "esm", logLevel: "warning" });

const wasmBytes = new Uint8Array(readFileSync(join(out, "cedar_wasm_bg.wasm")));
const workerOptions = (script) => {
  const modules = { [script]: { type: "esm", contents: readFileSync(join(out, script), "utf8") } };
  if (script === "worker.mjs") {
    modules["cedar_wasm_bg.wasm"] = { type: "wasm", contents: wasmBytes };
  }
  return { workers: [{ config: { name: "bench", compatibilityDate: "2026-12-01", manifest: { mainModule: script, modules } } }] };
};

async function coldStart(script, impl = "none") {
  const t0 = performance.now();
  const mf = new Miniflare(workerOptions(script));
  const res = await mf.dispatchFetch(`http://localhost/run?impl=${impl}&n=1`);
  const body = await res.text();
  const ms = performance.now() - t0;
  await mf.dispose();
  return { ms, body: script === "worker.mjs" ? JSON.parse(body) : null };
}
const coldCedar = [];
const coldEmpty = [];
const moduleInit = [];
const firstCedarCall = [];
const firstEngineCall = [];
for (let i = 0; i < 7; i += 1) {
  coldEmpty.push((await coldStart("empty.mjs")).ms);
  const cold = await coldStart("worker.mjs", "cedar");
  coldCedar.push(cold.ms);
  moduleInit.push(cold.body.module_init_ms);
  firstCedarCall.push(cold.body.in_worker_elapsed_ms);
  firstEngineCall.push((await coldStart("worker.mjs", "engine-cedar")).body.in_worker_elapsed_ms);
}

const mf = new Miniflare(workerOptions("worker.mjs"));
const timeRun = async (impl, n) => {
  const t0 = performance.now();
  const res = await mf.dispatchFetch(`http://localhost/run?impl=${impl}&n=${n}`);
  const body = await res.json();
  return { ms: performance.now() - t0, body };
};
const workerd = {};
const N = 2000;
for (const impl of ["none", "cedar", "ts", "engine-cedar", "engine-ts"]) {
  for (let i = 0; i < 3; i += 1) await timeRun(impl, N); // warm-up
  const runs = [];
  const singles = [];
  for (let i = 0; i < 15; i += 1) {
    runs.push((await timeRun(impl, N)).ms);
    singles.push((await timeRun(impl, 1)).ms);
  }
  workerd[impl] = { batch_ms_median: median(runs), single_request_ms_median: median(singles), in_worker_batch_ms: (await timeRun(impl, N)).body.in_worker_elapsed_ms };
}
await mf.dispose();
for (const impl of ["cedar", "ts", "engine-cedar", "engine-ts"]) {
  workerd[impl].us_per_call = ((workerd[impl].batch_ms_median - workerd.none.batch_ms_median) * 1000) / N;
}

console.log(JSON.stringify({ node: { init_median_of_7: nodeInit, calls: nodeCalls }, workerd: { miniflare: require("miniflare/package.json").version, cold_start_ms: { empty_median: median(coldEmpty), cedar_median: median(coldCedar), cedar_runs: coldCedar, empty_runs: coldEmpty }, in_worker_ms: { module_init_median: median(moduleInit), module_init_runs: moduleInit, first_cedar_call_median: median(firstCedarCall), first_cedar_call_runs: firstCedarCall, first_engine_call_median: median(firstEngineCall), first_engine_call_runs: firstEngineCall }, per_impl: workerd } }, null, 2));
