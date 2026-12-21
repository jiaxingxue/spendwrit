/** Node benchmark: CPU time (process.cpuUsage) per op after warm-up. */
import { runOp, setup } from "./core.js";

const cpuMs = (start: NodeJS.CpuUsage): number => {
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
};

const w = await setup();
const results: Record<string, { calls: number; cpu_ms_per_call: number; p99_wall_ms: number }> = {};
for (const [op, n] of [["seal", 2000], ["verify-50", 100], ["verify-1-cold", 1000]] as const) {
  for (let i = 0; i < Math.min(200, n); i += 1) await runOp(w, op);
  const c0 = process.cpuUsage();
  const walls: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = performance.now();
    await runOp(w, op);
    walls.push(performance.now() - t);
  }
  walls.sort((a, b) => a - b);
  results[op] = { calls: n, cpu_ms_per_call: cpuMs(c0) / n, p99_wall_ms: walls[Math.floor(n * 0.99)] as number };
}
console.log(JSON.stringify({ node: process.version, results }));
