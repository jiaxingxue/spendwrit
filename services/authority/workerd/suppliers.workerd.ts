/**
 * The authority and the three Supplier Kit Workers together on workerd, as a PR preview runs them:
 * each Worker makes its own throwaway keys, A and B are reached at their PR alias origins (the
 * outbound handler stands in for the Pages sites, which forward to these Workers) and C over a
 * service binding, and each supplier reads the buyer's key directory from the buyer alias.
 * Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { base64url } from "../src/ids.js";
import { signSession } from "../src/session.js";
import { loadList } from "../test/sanctions-support.js";
import { migrationStatements } from "../test/sqlite-d1.js";

const ROOT = join(import.meta.dirname, "..");
const KIT = join(ROOT, "../supplier-kit");
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const SECRET = base64url(crypto.getRandomValues(new Uint8Array(32)));
const BUYER = "https://pr-16.spendwrit-pv-buyer.pages.dev";
const CHAIRS = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 20, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" };

let mf: Miniflare;
let cookie: string;
const outbound: string[] = [];

async function bundle(dir: string, contents: string): Promise<string> {
  const wasm = { name: "wasm", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const out = await build({ stdin: { contents, resolveDir: dir, loader: "ts" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasm], write: false, logLevel: "warning" });
  return out.outputFiles[0]!.text;
}

const text = (vars: Record<string, string>) => Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text" as const, value }]));

/** The public internet of this test: PR 16's sites, each forwarding to its Worker. */
const dev = {
  outboundService: {
    type: "fetcher",
    handler: async (request: Request) => {
      outbound.push(`${request.method} ${request.url}`);
      const host = new URL(request.url).host;
      const letter = /^pr-16\.spendwrit-pv-supplier-([ab])\.pages\.dev$/.exec(host)?.[1];
      const name = `https://${host}` === BUYER ? "authority" : letter && `supplier-${letter}`;
      if (!name) return new Response("no such site", { status: 404 });
      const body = request.method === "GET" ? undefined : await request.text();
      const answer = await (await mf.getWorker(name)).fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), ...(body === undefined ? {} : { body }) });
      return new Response(await answer.text(), { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
    }
  }
};

beforeAll(async () => {
  const kitCode = await bundle(KIT, `export { default, SupplierState } from "./src/index.ts";`);
  const supplier = (letter: "a" | "b" | "c") => ({
    dev,
    config: {
      name: `supplier-${letter}`,
      compatibilityDate: "2026-12-01",
      manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: kitCode } } },
      env: { ...text({ DEPLOYMENT: "preview", SUPPLIER_CONFIG: letter, AUTHORITY_ISSUER: "https://spendwrit-pv-buyer.pages.dev" }), SUPPLIER_STATE: { type: "durable-object", worker: `supplier-${letter}`, exportName: "SupplierState" } },
      exports: { SupplierState: { type: "durable-object", storage: "sqlite" } }
    }
  });
  mf = new Miniflare({
    workers: [
      {
        dev,
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: await bundle(ROOT, `export { default } from "./src/index.ts";`) }, "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } } },
          env: {
            ...text({ DEPLOYMENT: "preview", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: "https://spendwrit-pv-buyer.pages.dev", SESSION_HMAC_KEY: SECRET, SUPPLIER_MODE: "http", SUPPLIER_TIMEOUT_MS: "8000", CARD_NETWORK_MODE: "simulated" }),
            AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` },
            SUPPLIER_C: { type: "worker", worker: "supplier-c" }
          }
        }
      },
      supplier("a"),
      supplier("b"),
      supplier("c")
    ]
  } as never);
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB", "authority");
  for (const statement of migrationStatements()) await db.prepare(statement).run();
  await loadList(db as never, Date.now());
  cookie = `__Host-spendwrit_session=${await signSession({ sub: "usr_requester_rowan", role: "requester", org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)}`;
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

async function call(origin: string, method: string, path: string, key?: string, body?: unknown) {
  const worker = await mf.getWorker("authority");
  const res = await worker.fetch(`${origin}${path}`, { method, headers: { cookie, ...(key ? { "Idempotency-Key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };

describe("authority and Supplier Kit Workers together (preview, PR 16)", () => {
  it("three signed quotes, one counter, award at $4,780.80 for the manager to approve", async () => {
    const created = await call(BUYER, "POST", "/api/requisitions", crypto.randomUUID(), CHAIRS);
    expect(created.status).toBe(201);
    const key = crypto.randomUUID();
    expect((await call(BUYER, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, key, ALL)).status).toBe(202);
    let status: Record<string, unknown> = {};
    for (let i = 0; i < 200 && (status.state === undefined || status.state === "quotes_requested"); i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await call(BUYER, "GET", `/api/requests/${key}/status`)).json;
    }
    expect(status).toMatchObject({ state: "pending_approval", outcome: "NEEDS_MANAGER" });
    const db = await mf.getD1Database("AUTHORITY_DB", "authority");
    const award = JSON.parse((await db.prepare("SELECT award_json FROM awards").first("award_json")) as string);
    expect(award).toMatchObject({ supplier: { merchant_id: "spendwrit-supplier-a", origin: "https://spendwrit-supplier-a.pages.dev" }, total: { amount_minor: 478080 }, negotiation: { counter_applied: true } });
    expect(award.considered.map((c: { compliant: boolean }) => c.compliant)).toEqual([true, true, true]);
    const isPayout = (c: string) => c.endsWith("/api/payout-details");
    expect(outbound.filter(isPayout).sort()).toEqual(["POST https://pr-16.spendwrit-pv-supplier-a.pages.dev/api/payout-details", "POST https://pr-16.spendwrit-pv-supplier-b.pages.dev/api/payout-details"]);
    const posts = outbound.filter((c) => c.startsWith("POST") && !isPayout(c));
    expect(posts.sort()).toEqual(["POST https://pr-16.spendwrit-pv-supplier-a.pages.dev/api/quotes", "POST https://pr-16.spendwrit-pv-supplier-a.pages.dev/api/quotes/counter", "POST https://pr-16.spendwrit-pv-supplier-b.pages.dev/api/quotes"]);
    // Nothing outside this PR's sites was called, above all no production origin.
    expect(outbound.every((c) => c.includes("https://pr-16.spendwrit-pv-"))).toBe(true);
  });

  it("a preview request that names no PR gets 503 and calls nobody", async () => {
    const origin = "https://spendwrit-pv-buyer.pages.dev";
    const created = await call(origin, "POST", "/api/requisitions", crypto.randomUUID(), CHAIRS);
    const before = outbound.length;
    expect(await call(origin, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, crypto.randomUUID(), ALL)).toMatchObject({ status: 503, json: { reason_code: "QUOTE_REQUEST_DENIED" } });
    expect(outbound).toHaveLength(before);
  });
});
