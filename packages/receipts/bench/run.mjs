/* global process, console, performance */
/**
 * WS3 receipts benchmark: ES256 sign and verify CPU per receipt, in Node and in local workerd
 * (Miniflare), against the Workers Free 10 ms CPU limit. Nothing is deployed.
 * Usage (from the repo root): node packages/receipts/bench/run.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(tmpdir(), "spendwrit-receipts-bench");
mkdirSync(out, { recursive: true });
const require = createRequire(import.meta.url);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

await build({ entryPoints: [join(here, "node-entry.ts")], outfile: join(out, "node.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "warning" });
const node = JSON.parse(execFileSync(process.execPath, [join(out, "node.mjs")], { encoding: "utf8" }));

await build({ entryPoints: [join(here, "worker-entry.ts")], outfile: join(out, "worker.mjs"), bundle: true, platform: "neutral", format: "esm", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], logLevel: "warning" });
const mf = new Miniflare({ workers: [{ config: { name: "bench", compatibilityDate: "2026-12-01", manifest: { mainModule: "worker.mjs", modules: { "worker.mjs": { type: "esm", contents: readFileSync(join(out, "worker.mjs"), "utf8") } } } } }] });
const run = async (op, n) => {
  const t0 = performance.now();
  const body = await (await mf.dispatchFetch(`http://localhost/run?op=${op}&n=${n}`)).json();
  return { ms: performance.now() - t0, inWorker: body.in_worker_elapsed_ms };
};
await run("none", 1); // setup (key generation, 50-receipt chain) happens on the first request
const workerd = {};
for (const [op, n, perUnit] of [["none", 1, 1], ["seal", 500, 1], ["verify-50", 20, 50], ["verify-1-cold", 500, 1], ["seal", 1, 1], ["verify-1-cold", 1, 1]]) {
  for (let i = 0; i < 2; i += 1) await run(op, n);
  const batches = [];
  for (let i = 0; i < 9; i += 1) batches.push((await run(op, n)).inWorker);
  workerd[`${op} x${n}`] = { in_worker_ms_median: median(batches), ms_per_unit: median(batches) / n / perUnit, runs: batches };
}
await mf.dispose();
console.log(JSON.stringify({ node, workerd: { miniflare: require("miniflare/package.json").version, results: workerd } }, null, 2));
