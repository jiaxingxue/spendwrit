/**
 * The MCP server (WS8) inside workerd (Miniflare): the production entry bundled the way wrangler
 * ships it (contract JSON imported into the bundle, Cedar WASM as a module), real D1 with the real
 * migrations. Walks the buyer runtime's 2025-06-18 flow and a 2026-07-28 call, and checks Origin,
 * method and the read-only promise against the real runtime. The unit tests cover the details.
 * Synthetic data only; the session key is random per run and never stored.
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
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const SESSION_KEY = base64url(crypto.getRandomValues(new Uint8Array(32)));
const BUYER = "https://spendwrit-pv-buyer.pages.dev";
const PR_ALIAS = "https://pr-16.spendwrit-pv-buyer.pages.dev";
const PROPOSAL = { amount: { amount_minor: 478080, currency: "USD" }, category: "office_furniture", merchant_id: "spendwrit-supplier-a" };

let mf: Miniflare;
let cookie: string;
let rpcId = 0;

interface RpcBody {
  result?: { protocolVersion?: string; tools: { name: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; content: { text: string }[]; resultType?: string };
  error?: { code: number };
}
type Rpc = { status: number; headers: Headers; json: RpcBody | null };

async function post(body: unknown, headers: Record<string, string>, url = `${PR_ALIAS}/mcp`): Promise<Rpc> {
  const res = await mf.dispatchFetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin: PR_ALIAS, cookie, ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers as unknown as Headers, json: text ? (JSON.parse(text) as RpcBody) : null };
}

/** What the buyer's pinned runtime (vendored mcp.js, 2025-06-18) sends. */
function legacy(method: string, params: Record<string, unknown> = {}, notification = false, headers: Record<string, string> = {}): Promise<Rpc> {
  return post({ jsonrpc: "2.0", method, params, ...(notification ? {} : { id: ++rpcId }) }, { "mcp-protocol-version": "2025-06-18", ...headers });
}

async function count(table: string): Promise<number> {
  const db = await mf.getD1Database("AUTHORITY_DB");
  return ((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0) as number;
}

beforeAll(async () => {
  const wasmAlias = { name: "wasm-alias", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const out = await build({ stdin: { contents: 'export { default } from "./src/index.ts";', resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasmAlias], write: false, logLevel: "warning" });
  const vars = { DEPLOYMENT: "preview", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: BUYER, SESSION_HMAC_KEY: SESSION_KEY, STRIPE_MODE: "mock" };
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: out.outputFiles[0]!.text }, "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } } },
          // The real rate limiting binding, with small, different limits so the tests reach each one.
          env: { ...Object.fromEntries(Object.entries({ MCP_RUN_LIMITER: 6, MCP_ADDRESS_LIMITER: 30, SESSION_LIMITER: 12 }).map(([name, limit], i) => [name, { type: "rate-limit" as const, namespace: String(i + 1), simple: { limit, period: 60 as const } }])), AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` }, ...Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text" as const, value }])) }
        }
      }
    ]
  });
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB");
  for (const statement of migrationStatements()) await db.prepare(statement).run();
  await loadList(db as never, Date.now());
  cookie = `__Host-spendwrit_session=${await signSession({ sub: "usr_requester_rowan", role: "requester", org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600 }, SESSION_KEY)}`;
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("MCP server on workerd (preview deployment, PR alias origin)", () => {
  it("serves the buyer runtime's 2025-06-18 flow end to end, read-only", async () => {
    const before = [await count("requests"), await count("requisitions"), await count("decisions"), await count("spend_records")];
    const init = await legacy("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "neuro-san-web", version: "0.1.0" } });
    expect(init.status).toBe(200);
    expect(init.json?.result?.protocolVersion).toBe("2025-06-18");
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect((await legacy("notifications/initialized", {}, true)).status).toBe(202);
    const list = await legacy("tools/list");
    expect(list.json?.result?.tools.map((t) => t.name)).toEqual(["check_purchase_authority", "get_mandate", "verify_receipt"]);
    expect(JSON.stringify(list.json)).not.toContain("$ref");

    const check = await legacy("tools/call", { name: "check_purchase_authority", arguments: PROPOSAL });
    expect(check.status).toBe(200);
    expect(check.json?.result?.structuredContent).toMatchObject({ outcome: "NEEDS_MANAGER", required_approver_role: "manager", quotes_required: 3, dry_run: true });
    for (const [name, args, answer] of [
      ["get_mandate", { mandate_id: "mdc_chairs_0001" }, /^No mandate mdc_chairs_0001 for this organisation\.$/],
      ["verify_receipt", { receipt_id: "rcpt_approval_0001" }, /No receipt chain for this organisation yet/]
    ] as const) {
      const res = await legacy("tools/call", { name, arguments: args });
      expect(res.json?.result?.isError, name).toBe(true);
      expect(res.json?.result?.content[0]?.text, name).toMatch(answer);
    }
    expect([await count("requests"), await count("requisitions"), await count("decisions"), await count("spend_records")]).toEqual(before);
  });

  it("verifies a signed receipt the authority wrote for the same visitor", async () => {
    const created = await mf.dispatchFetch(`${PR_ALIAS}/api/requisitions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 20, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" })
    });
    expect(created.status).toBe(201);
    const { receipt_id } = (await created.json()) as { receipt_id: string };
    const res = await legacy("tools/call", { name: "verify_receipt", arguments: { receipt_id } });
    expect(res.json?.result?.isError).not.toBe(true);
    expect(res.json?.result?.structuredContent).toMatchObject({ valid: true, receipt_ids: [receipt_id] });
  });

  it("serves a 2026-07-28 tools/call with the standard headers, and refuses a mismatch", async () => {
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const body = { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "check_purchase_authority", arguments: PROPOSAL, _meta: meta } };
    const ok = await post(body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "check_purchase_authority" });
    // BLOCK: this visitor asked for 20 chairs in the test above, so more furniture now reads as a split.
    expect(ok.status).toBe(200);
    expect(ok.json?.result).toMatchObject({ resultType: "complete", structuredContent: { outcome: "BLOCK", dry_run: true } });
    const bad = await post(body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "verify_receipt" });
    expect(bad.status).toBe(400);
    expect(bad.json?.error?.code).toBe(-32020);
  });

  it("validates Origin and method; /api still answers as before", async () => {
    const evil = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18", origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    const get = await mf.dispatchFetch(`${PR_ALIAS}/mcp`, { headers: { origin: PR_ALIAS, accept: "text/event-stream" } });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const status = await mf.dispatchFetch(`${PR_ALIAS}/api/requests/${crypto.randomUUID()}/status`, { headers: { cookie } });
    expect(status.status).toBe(200);
    expect((await mf.dispatchFetch(`${PR_ALIAS}/mcp/extra`, { method: "POST" })).status).toBe(404);
  });

  /** Calls until `done`, at most twice the limit plus one: the binding's minute may turn over once in between. Returns how many it took, or null. */
  async function until(limit: number, done: () => Promise<boolean>): Promise<number | null> {
    for (let i = 1; i <= 2 * limit + 1; i++) if (await done()) return i;
    return null;
  }

  it("wires each limiter to its own call: session starts, and tool calls per address", async () => {
    const office = { "cf-connecting-ip": "203.0.113.7" };
    const start = async (address: string) => (await mf.dispatchFetch(`${PR_ALIAS}/api/session`, { method: "POST", headers: { origin: PR_ALIAS, "content-type": "application/json", "cf-connecting-ip": address }, body: JSON.stringify({ persona: "requester" }) })).status;
    expect(await until(12, async () => (await start("203.0.113.7")) === 429)).toBeGreaterThan(12);
    expect(await start("198.51.100.20")).toBe(200);
    // No session, so only the address limit can answer "too many".
    const call = async (headers: Record<string, string>) => (await legacy("tools/call", { name: "check_purchase_authority", arguments: PROPOSAL }, false, { cookie: "", ...headers })).json?.result?.content[0]?.text ?? "";
    expect(await until(30, async () => /Too many tool calls/.test(await call(office)))).toBeGreaterThan(30);
    expect(await call({ "cf-connecting-ip": "198.51.100.20" })).toMatch(/persona session is required/);
  });

  it("enforces the run limit through the real rate limiting binding, one run at a time", async () => {
    const as = async (run: string) => ({ cookie: `__Host-spendwrit_session=${await signSession({ sub: "usr_requester_rowan", role: "requester", org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600, run }, SESSION_KEY)}` });
    const busy = await as("run_busy");
    const call = async (headers: Record<string, string>) => (await legacy("tools/call", { name: "check_purchase_authority", arguments: PROPOSAL }, false, headers)).json?.result;
    expect(await until(6, async () => /Too many tool calls in the last minute/.test((await call(busy))?.content[0]?.text ?? ""))).toBeGreaterThan(6);
    expect((await call(await as("run_neighbour")))?.isError).toBeUndefined();
  });
});
