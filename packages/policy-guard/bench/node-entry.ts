/**
 * Node benchmark (child process per run, so the first init is cold). Reports CPU time
 * (process.cpuUsage) and wall time. Mode "init" measures compile + initSync + preparse once;
 * mode "calls" measures per-call cost after warm-up.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as cedar from "@cedar-policy/cedar-wasm/web";
import { JUNIPER_BAKERY_POLICY } from "../src/config.js";
import { createPolicyEngine } from "../src/engine.js";
import { CEDAR_POLICIES } from "../src/cedar/policies.js";
import { buildCedarRequest } from "../src/cedar/request.js";
import { tsCedarAuthorizer } from "../src/cedar/ts-evaluator.js";
import { createWasmAuthorizer } from "../src/cedar/wasm-core.js";
import { BENCH_INPUT } from "./scenario.js";

const cpuMs = (start: NodeJS.CpuUsage) => {
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
};
const wallMs = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

const mode = process.argv[2] ?? "calls";
const bytes = readFileSync(process.env.CEDAR_WASM_PATH ?? createRequire(import.meta.url).resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm"));

if (mode === "init") {
  const c0 = process.cpuUsage();
  const w0 = process.hrtime.bigint();
  const module = new WebAssembly.Module(bytes);
  const compileCpu = cpuMs(c0);
  const compileWall = wallMs(w0);
  const c1 = process.cpuUsage();
  const w1 = process.hrtime.bigint();
  cedar.initSync({ module });
  const authorizer = createWasmAuthorizer(cedar);
  const instCpu = cpuMs(c1);
  const instWall = wallMs(w1);
  const c2 = process.cpuUsage();
  const w2 = process.hrtime.bigint();
  authorizer.authorize(buildCedarRequest(BENCH_INPUT, JUNIPER_BAKERY_POLICY));
  console.log(JSON.stringify({ mode, compile_cpu_ms: compileCpu, compile_wall_ms: compileWall, instantiate_and_preparse_cpu_ms: instCpu, instantiate_and_preparse_wall_ms: instWall, first_call_cpu_ms: cpuMs(c2), first_call_wall_ms: wallMs(w2) }));
} else {
  cedar.initSync({ module: new WebAssembly.Module(bytes) });
  const wasm = createWasmAuthorizer(cedar);
  const request = buildCedarRequest(BENCH_INPUT, JUNIPER_BAKERY_POLICY);
  const policies = { staticPolicies: { ...CEDAR_POLICIES } };
  const stateless = () => cedar.isAuthorized({ ...request, context: request.context as never, entities: request.entities as never, policies });
  const engineCedar = createPolicyEngine({ authorizer: wasm, runtimeVersion: "bench" });
  const engineTs = createPolicyEngine({ authorizer: tsCedarAuthorizer, runtimeVersion: "bench" });
  const N = Number(process.argv[3] ?? "20000");

  const measure = async (name: string, fn: () => unknown, n = N) => {
    for (let i = 0; i < Math.min(2000, n); i += 1) await fn();
    const samples: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const s = process.hrtime.bigint();
      await fn();
      samples.push(wallMs(s));
    }
    samples.sort((a, b) => a - b);
    const c0 = process.cpuUsage();
    const w0 = process.hrtime.bigint();
    for (let i = 0; i < n; i += 1) await fn();
    return { name, calls: n, cpu_us_per_call: (cpuMs(c0) * 1000) / n, wall_us_per_call: (wallMs(w0) * 1000) / n, p99_wall_us: (samples[Math.floor(samples.length * 0.99)] ?? 0) * 1000 };
  };

  const results = [
    await measure("cedar statefulIsAuthorized (preparsed)", () => wasm.authorize(request)),
    await measure("cedar isAuthorized (policy text each call)", stateless, Math.floor(N / 4)),
    await measure("ts fallback", () => tsCedarAuthorizer.authorize(request)),
    await measure("engine.evaluate with cedar-wasm", () => engineCedar.evaluate(BENCH_INPUT)),
    await measure("engine.evaluate with ts fallback", () => engineTs.evaluate(BENCH_INPUT))
  ];
  console.log(JSON.stringify({ mode, node: process.version, results }));
}
