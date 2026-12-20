/**
 * The NonceLedger Durable Object and NonceLedgerClient running inside workerd (Miniflare), with
 * SQLite-backed storage, as the authority Worker hosts them. The unit tests cover the same logic
 * over node:sqlite; this checks the real runtime: ctx.storage.sql, rowsWritten, alarms, input gates.
 */
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const NOW = 1799775720;
const nonce = (n: number) => `c3ludGhldGljLXdvcmtlcmQtbm9uY2UtMDAwMC0${String(n).padStart(4, "0")}`;
const entry = (n: number, over: Record<string, unknown> = {}) => ({ nonce: nonce(n), mandate_id: "mdc_chairs_0001", expires_at: NOW + 1800, now: NOW, ...over });

// The Worker: exports the Durable Object class and routes /client/* through NonceLedgerClient,
// everything else straight to the stub (the DO's own HTTP surface).
const ENTRY = `
import { NonceLedger, NonceLedgerClient } from "./src/nonce-ledger.ts";
export { NonceLedger };
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const stub = env.NONCE_LEDGER.get(env.NONCE_LEDGER.idFromName(url.searchParams.get("ledger") ?? "default"));
    const client = new NonceLedgerClient(stub);
    try {
      if (url.pathname === "/client/consume") return Response.json(await client.consume(await request.json()));
      if (url.pathname === "/client/status") return Response.json({ consumed: await client.isConsumed(url.searchParams.get("nonce") ?? "") });
    } catch (err) {
      return Response.json({ error: String(err) }, { status: 500 });
    }
    return stub.fetch(new Request("https://nonce-ledger" + url.pathname + url.search, request));
  }
};
`;

let mf: Miniflare;

beforeAll(async () => {
  const bundle = await build({ stdin: { contents: ENTRY, resolveDir: `${import.meta.dirname}/..`, loader: "js" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: bundle.outputFiles[0]!.text } } },
          env: { NONCE_LEDGER: { type: "durable-object", worker: "authority", exportName: "NonceLedger" } },
          exports: { NonceLedger: { type: "durable-object", storage: "sqlite" } }
        }
      }
    ]
  });
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
});

async function call(path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await mf.dispatchFetch(`http://localhost${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe("NonceLedger Durable Object on workerd", () => {
  it("consumes once (200) and answers every replay with 409 and the first mandate", async () => {
    expect(await call(`/status?nonce=${nonce(1)}`)).toEqual({ status: 200, json: { consumed: false } });
    expect(await call("/consume", entry(1))).toEqual({ status: 200, json: { consumed: true, consumed_at: NOW } });
    expect(await call("/consume", entry(1, { mandate_id: "mdc_other_0001", now: NOW + 5 }))).toEqual({ status: 409, json: { consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", consumed_at: NOW, mandate_id: "mdc_chairs_0001" } });
    expect(await call(`/status?nonce=${nonce(1)}`)).toEqual({ status: 200, json: { consumed: true } });
  });

  it("lets exactly one of many concurrent consumers win", async () => {
    const results = await Promise.all(Array.from({ length: 32 }, () => call("/consume", entry(2))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.json.reason_code === "MANDATE_NONCE_REPLAYED")).toHaveLength(31);
  });

  it("refuses malformed input with 400 and unknown routes with 404", async () => {
    expect((await call("/consume", entry(3, { nonce: "short" }))).status).toBe(400);
    expect((await call("/consume", entry(3, { mandate_id: "x" }))).status).toBe(400);
    expect((await call("/consume", entry(3, { expires_at: 1.5 }))).status).toBe(400);
    expect((await call("/consume", entry(3, { now: "soon" }))).status).toBe(400);
    expect((await call("/consume", [1]))).toMatchObject({ status: 400 });
    expect((await call("/status?nonce=bad")).status).toBe(400);
    expect((await call("/elsewhere")).status).toBe(404);
    expect(await call(`/status?nonce=${nonce(3)}`)).toEqual({ status: 200, json: { consumed: false } });
  });

  it("keeps separate ledgers per Durable Object id", async () => {
    expect((await call("/consume?ledger=a", entry(4))).status).toBe(200);
    expect((await call("/consume?ledger=b", entry(4))).status).toBe(200);
    expect((await call("/consume?ledger=a", entry(4))).status).toBe(409);
  });

  it("serves NonceLedgerClient over a real stub, passing the caller's now through", async () => {
    expect(await call("/client/consume", entry(5, { now: NOW + 11 }))).toEqual({ status: 200, json: { consumed: true, consumed_at: NOW + 11 } });
    expect(await call("/client/consume", entry(5, { now: NOW + 12 }))).toEqual({ status: 200, json: { consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", consumed_at: NOW + 11, mandate_id: "mdc_chairs_0001" } });
    expect(await call(`/client/status?nonce=${nonce(5)}`)).toEqual({ status: 200, json: { consumed: true } });
    const concurrent = await Promise.all(Array.from({ length: 16 }, () => call("/client/consume", entry(6))));
    expect(concurrent.filter((r) => r.json.consumed === true)).toHaveLength(1);
    // A ledger error reaches the client as a throw (the verifier then fails closed).
    expect((await call("/client/consume", entry(7, { nonce: "short" }))).status).toBe(500);
  });

  it("routes every stub of one id to the same SQLite-backed ledger", async () => {
    expect((await call("/consume?ledger=persist", entry(8))).status).toBe(200);
    // Each request builds a fresh stub from idFromName; it reaches the same object and database.
    expect(await call(`/status?ledger=persist&nonce=${nonce(8)}`)).toEqual({ status: 200, json: { consumed: true } });
  });
});
