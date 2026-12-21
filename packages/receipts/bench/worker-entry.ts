/**
 * Benchmark Worker (local workerd via Miniflare only; never deployed). GET /run?op=<op>&n=<calls>.
 * Local workerd advances Date.now() inside a request, so in-Worker elapsed time is reported too.
 */
import { runOp, setup, type Workload } from "./core.js";

let workload: Promise<Workload> | undefined;

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const op = url.searchParams.get("op") ?? "none";
    const n = Number(url.searchParams.get("n") ?? "1");
    workload ??= setup();
    const w = await workload;
    const t0 = Date.now();
    let sink = 0;
    for (let i = 0; i < n; i += 1) sink += await runOp(w, op);
    return Response.json({ op, n, sink, in_worker_elapsed_ms: Date.now() - t0 });
  }
};
