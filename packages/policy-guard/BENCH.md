# policy-guard S1 benchmark: Cedar WASM in the Worker vs the TypeScript fallback

Run on 20 Dec 2026 in a cloud dev container (shared vCPU) with `node packages/policy-guard/bench/run.mjs`. Nothing was deployed: the Worker numbers come from local workerd through Miniflare 5.20261216.0 (the version wrangler 4.176.0 ships). `@cedar-policy/cedar-wasm` 4.16.0, `web` build, `initSync({ module })`, policy set preparsed once (`preparsePolicySet` + `statefulIsAuthorized`).

Request under test (`bench/scenario.ts`): the chairs order at the approval stage, $4,780.80, verified Supplier A, three quotes, a manager approving and a separate receiver. Every policy in the set gets evaluated.

## Results

### (a) Initialisation

| Where | What | Time |
|---|---|---|
| Node 22.23 (median of 7 fresh processes) | `new WebAssembly.Module` (4.4 MB) | 10 ms wall, 29 ms CPU (V8 compiles on background threads) |
| Node | `initSync` + preparse of the policy set | 20 ms wall, 26 ms CPU |
| Node | first `isAuthorized` call with no warm-up | 20 ms wall, 60 ms CPU (lazy WASM function compilation) |
| workerd (median of 7 fresh Miniflare instances) | time to first response: empty Worker vs policy Worker with Cedar and a module-scope warm-up | 133 ms vs 226 ms, so **≈ 94 ms of startup** |
| workerd, fresh isolate, **without** the warm-up | first request's in-Worker time for one Cedar call | 22 ms (21–35 ms) |
| workerd, fresh isolate, **with** the warm-up (what ships) | first request: one Cedar call / one full `engine.evaluate` | **1 ms / 2 ms** |

Local workerd freezes `Date.now()` at module scope, so the startup cost can only be measured from outside, as the difference in time to first response (this includes the compile, the instantiation, preparsing, the warm-up evaluation and parsing the larger bundle). Timers do advance inside a request in local workerd, which is how the per-request numbers were taken. Deployed Workers also freeze timers during requests, so these numbers can't be reproduced in production from inside the Worker.

### (b) Per call (warm)

| Implementation | Node: CPU µs per call (p99 wall µs) | workerd: µs per call (batch of 2,000, median of 15) |
|---|---|---|
| Cedar `statefulIsAuthorized`, preparsed | 205 (672) | **157** |
| Cedar `isAuthorized`, policy text parsed every call | 1,368 (1,936) | not measured |
| TypeScript fallback evaluator | 1.3 (3.7) | 0.1 |
| full `engine.evaluate` with Cedar | 373 (3,030) | **203** |
| full `engine.evaluate` with the TS fallback | 95 (293) | 21 |

A second full run gave the same picture: Cedar 162 µs and the engine 263 µs per call in workerd, and about 95 ms added to startup.

In workerd a single request doing one full evaluation took 3.1 ms end to end, against 2.2 ms for an empty request. The remaining engine cost (about 20 µs in workerd) is mostly the two SHA-256 digests.

## Recommendation

**Run Cedar in the Worker, with the module-scope warm-up as shipped (`src/cedar/wasm-worker.ts`). Keep the TypeScript fallback, checked against Cedar in CI.**

- A warm decision costs about 0.2 ms of CPU, 2% of the free plan's 10 ms per request. A preparsed policy set is required: parsing the policy text on every call costs 1.4 ms.
- The real risk is the first request in a new isolate. With no warm-up, lazy WASM compilation costs about 22 ms on the first Cedar call, which is over 10 ms on its own. The warm-up moves that cost into startup, and the first evaluation drops to 1–2 ms.
- Startup grows by about 94 ms (measured locally). Cloudflare's limits page lists "Startup time: 1 second" for parsing and running global scope, as a check separate from the per-request "CPU time per HTTP request: 10 ms" on Workers Free. The page does not say outright whether startup CPU is ever charged to the first request. **Open question for the Day 9 live check:** after the first preview deploy, read the CPU time of cold requests in Workers Logs or the dashboard, and confirm that no cold request goes over 10 ms.
- Fallback trigger: if cold requests do go over the limit in production, or the bundle hits a deploy limit, switch the authority Worker to `tsCedarAuthorizer` (a one-line change in WS4's wiring). Its decisions are identical: `src/cedar/cedar.test.ts` runs Cedar as the oracle on the golden fixtures, every rule case and 2,000 generated inputs. That keeps Cedar as the policy language and as the CI oracle.

## Reproduce

```
npm ci
node packages/policy-guard/bench/run.mjs   # prints JSON; build output goes to the OS temp directory
```
