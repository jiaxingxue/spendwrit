/**
 * Benchmark Worker (local workerd via Miniflare only; never deployed). Module scope imports the
 * Worker path, so Cedar's WASM is instantiated once at startup. Deployed Workers freeze timers during
 * computation, so the runner also times requests from outside: GET /run?impl=<name>&n=<calls>.
 */
import "./t0.js";
import { JUNIPER_BAKERY_POLICY } from "../src/config.js";
import { createPolicyEngine } from "../src/engine.js";
import { buildCedarRequest } from "../src/cedar/request.js";
import { tsCedarAuthorizer } from "../src/cedar/ts-evaluator.js";
import { cedarWasmAuthorizer } from "../src/cedar/wasm-worker.js";
import { BENCH_INPUT } from "./scenario.js";

/** Module-scope cost of the policy modules, cedar glue, initSync and preparse (local workerd timers advance). */
const INIT_MS = Date.now() - ((globalThis as { __benchT0?: number }).__benchT0 ?? Date.now());
const request = buildCedarRequest(BENCH_INPUT, JUNIPER_BAKERY_POLICY);
const engines = {
  "engine-cedar": createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion: "bench" }),
  "engine-ts": createPolicyEngine({ authorizer: tsCedarAuthorizer, runtimeVersion: "bench" })
};

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const impl = url.searchParams.get("impl") ?? "none";
    const n = Number(url.searchParams.get("n") ?? "1");
    const t0 = Date.now();
    let sink = 0;
    for (let i = 0; i < n; i += 1) {
      if (impl === "cedar") {
        sink += cedarWasmAuthorizer.authorize(request).reasons.length;
      } else if (impl === "ts") {
        sink += tsCedarAuthorizer.authorize(request).reasons.length;
      } else if (impl === "engine-cedar" || impl === "engine-ts") {
        sink += (await engines[impl].evaluate(BENCH_INPUT)).reason_codes.length;
      } else {
        sink += i & 1;
      }
    }
    return Response.json({ impl, n, sink, in_worker_elapsed_ms: Date.now() - t0, module_init_ms: INIT_MS });
  }
};
