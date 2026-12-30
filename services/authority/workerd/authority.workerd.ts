/**
 * The authority Worker inside workerd (Miniflare): real D1 (SQLite) with the real migrations, Cedar
 * WASM loaded as a CompiledWasm module the way wrangler ships it, ctx.waitUntil for the quote round.
 * The unit tests cover the same logic over node:sqlite; this checks the real runtime.
 * Synthetic data only; the session key is random per run and never stored.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { base64url } from "../src/ids.js";
import { signSession } from "../src/session.js";
import { SLACK_PATH } from "../src/slack.js";
import { clickBody, signSlack, SLACK_CONFIG } from "../test/slack-support.js";
import { loadList } from "../test/sanctions-support.js";
import { migrationStatements } from "../test/sqlite-d1.js";

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const SECRET = base64url(crypto.getRandomValues(new Uint8Array(32)));

// The production entry, plus one test-only route that runs the approval-stage SoD check through
// the same Cedar WASM. The extra route exists only in this test bundle.
const ENTRY = `
import worker from "./src/index.ts";
import { createPolicyEngine, JUNIPER_BAKERY_POLICY } from "@spendwrit/policy-guard";
import { cedarWasmAuthorizer } from "@spendwrit/policy-guard/cedar-wasm-worker";
import { NoOpinionDecisionClient } from "./src/decisions.ts";
import { randomIds } from "./src/ids.ts";
import { D1ReceiptLog } from "./src/receipts.ts";
import { SigningKeys } from "./src/signing-keys.ts";
import { AuthorityService } from "./src/service.ts";
import { Payouts } from "./src/payout.ts";
import { Sanctions } from "./src/sanctions.ts";
import { Store } from "./src/store.ts";
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/__test/sod") {
      const { requisition_id, approver, receiver } = await request.json();
      const service = new AuthorityService({ store: new Store(env.AUTHORITY_DB), payouts: new Payouts(env.AUTHORITY_DB), engine: createPolicyEngine({ authorizer: cedarWasmAuthorizer, runtimeVersion: "authority-test" }), decisions: new NoOpinionDecisionClient(), receipts: new D1ReceiptLog(env.AUTHORITY_DB, new SigningKeys(env, env.AUTHORITY_DB)), suppliers: null, sanctions: new Sanctions({ db: env.AUTHORITY_DB, now: () => Date.now(), fetch: null }), ids: randomIds, now: () => Date.now(), config: JUNIPER_BAKERY_POLICY, runtimeVersion: "authority-test", buyerOrigin: env.BUYER_ORIGIN, supplierTimeoutMs: 1000, jevDeadlineMs: 500 });
      return Response.json(await service.evaluateApproval(requisition_id, approver, receiver));
    }
    return worker.fetch(request, env, ctx);
  }
};
`;

let bundle: string;

async function start(vars: Record<string, string>, outbound?: (url: string, body: unknown) => unknown): Promise<Miniflare> {
  const text = Object.fromEntries(Object.entries({ DEPLOYMENT: "local", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: "https://spendwrit-buyer.pages.dev", SESSION_HMAC_KEY: SECRET, ...vars }).map(([k, value]) => [k, { type: "text" as const, value }]));
  const mf = new Miniflare({
    workers: [
      {
        ...(outbound ? { dev: { outboundService: { type: "fetcher" as const, handler: async (request: MiniflareRequest) => new MiniflareResponse(JSON.stringify(outbound(request.url, await request.json()))) } } } : {}),
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: {
            mainModule: "worker.mjs",
            modulesRoot: "/",
            modules: { "worker.mjs": { type: "esm", contents: bundle }, "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } }
          },
          env: { AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` }, ...text }
        }
      }
    ]
  });
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB");
  for (const statement of migrationStatements()) {
    await db.prepare(statement).run();
  }
  await loadList(db as never, Date.now());
  return mf;
}

const CHAIRS = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 20, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" };
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };

async function cookie(sub = "usr_requester_rowan", role = "requester"): Promise<string> {
  return `__Host-spendwrit_session=${await signSession({ sub, role, org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)}`;
}

async function call(mf: Miniflare, method: string, path: string, options: { key?: string; body?: unknown; cookie?: string | null } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie !== null) headers.cookie = options.cookie ?? (await cookie());
  if (options.key) headers["Idempotency-Key"] = options.key;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const res = await mf.dispatchFetch(`https://spendwrit-buyer.pages.dev${path}`, { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
}

/** Poll status until the background quote round leaves quotes_requested. */
async function settled(mf: Miniflare, key: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 200; i++) {
    const status = await call(mf, "GET", `/api/requests/${key}/status`);
    if (status.json.state !== "quotes_requested") return status.json;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("quote round did not finish");
}

beforeAll(async () => {
  const wasmAlias = { name: "wasm-alias", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const out = await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasmAlias], write: false, logLevel: "warning" });
  bundle = out.outputFiles[0]!.text;
});

describe("approvals in Slack on workerd", () => {
  it("posts the card and takes the approver's signed click", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "3000", SLACK_BOT_TOKEN: SLACK_CONFIG.token, SLACK_SIGNING_SECRET: SLACK_CONFIG.signingSecret, SLACK_APPROVALS_CHANNEL: SLACK_CONFIG.channel, SLACK_APPROVER_USER_ID: SLACK_CONFIG.approver }, (url, body) => {
      calls.push({ url, body: body as Record<string, unknown> });
      return { ok: true, ts: "1768323600.000001" };
    });
    try {
      const created = await call(mf, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
      await call(mf, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key: crypto.randomUUID(), body: ALL });
      const wait = async (n: number) => { for (let i = 0; i < 200 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 50)); };
      await wait(1);
      expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
      const card = ((await call(mf, "GET", "/api/approvals", { cookie: await cookie("usr_manager_mara", "manager") })).json.items as Parameters<typeof clickBody>[1][])[0]!;
      const body = clickBody("approve", card);
      const now = Math.floor(Date.now() / 1000);
      const send = (signature: string) => mf.dispatchFetch(`https://spendwrit-buyer.pages.dev${SLACK_PATH}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": String(now), "x-slack-signature": signature }, body });
      expect((await send(`v0=${"0".repeat(64)}`)).status).toBe(401);
      expect((await send(signSlack(body, now))).status).toBe(200);
      await wait(2);
      expect(calls[1]!.url).toBe("https://slack.com/api/chat.update");
      const db = await mf.getD1Database("AUTHORITY_DB");
      expect(await db.prepare("SELECT decision, method, actor_id FROM approval_decisions").first()).toEqual({ decision: "approved", method: "slack", actor_id: "usr_manager_mara" });
    } finally {
      await mf.dispose();
    }
  });
});

describe("authority Worker on workerd with D1 and Cedar WASM", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "3000" });
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  it("creates the judge-path requisition (pre-check NEEDS_OWNER, provisional) and serves its decision", async () => {
    const key = crypto.randomUUID();
    const res = await call(mf, "POST", "/api/requisitions", { key, body: CHAIRS });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ request_id: key, action: "create_requisition", state: "prechecked", replayed: false });
    expect(res.json.receipt_id).toMatch(/^rcpt_[A-Za-z0-9_-]{8,64}$/);
    const decision = await call(mf, "GET", `/api/requisitions/${res.json.requisition_id}/decision`);
    expect(decision.json).toMatchObject({ stage: "precheck", outcome: "NEEDS_OWNER", step_up_required: false, quotes_required: 3 });
  });

  it("replays an idempotent write, refuses a changed body, and lets one of many concurrent writes win", async () => {
    const key = crypto.randomUUID();
    const first = await call(mf, "POST", "/api/requisitions", { key, body: CHAIRS });
    const again = await call(mf, "POST", "/api/requisitions", { key, body: CHAIRS });
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ ...first.json, replayed: true });
    const changed = await call(mf, "POST", "/api/requisitions", { key, body: { ...CHAIRS, need_by: "2027-02-01" } });
    expect(changed).toMatchObject({ status: 409, json: { reason_code: "IDEMPOTENCY_KEY_REUSED" } });

    const racing = crypto.randomUUID();
    const results = await Promise.all(Array.from({ length: 8 }, () => call(mf, "POST", "/api/requisitions", { key: racing, body: CHAIRS })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200 && r.json.replayed === true)).toHaveLength(7);
    expect(new Set(results.map((r) => r.json.requisition_id)).size).toBe(1);
    const db = await mf.getD1Database("AUTHORITY_DB");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM requisitions WHERE request_id = ?").bind(racing).first("n")).toBe(1);
  });

  it("answers known: false for an unseen request ID and 401 without a session", async () => {
    const id = crypto.randomUUID();
    expect(await call(mf, "GET", `/api/requests/${id}/status`)).toMatchObject({ status: 200, json: { request_id: id, known: false, state: "not_found" } });
    expect((await call(mf, "GET", `/api/requests/${id}/status`, { cookie: null })).status).toBe(401);
  });

});

// Each of these starts from an empty database: earlier requisitions in the same 14-day window
// would (correctly) count towards the split aggregate.
describe("quote round, award and SoD on workerd (fresh database per test)", () => {
  let mf: Miniflare | undefined;
  afterEach(async () => {
    await mf?.dispose();
    mf = undefined;
  });

  it("collects three signed quotes in the background, counters once and awards A at $4,780.80 → NEEDS_MANAGER (final)", async () => {
    mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "3000" });
    const created = await call(mf!, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
    const key = crypto.randomUUID();
    const res = await call(mf!, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key, body: ALL });
    expect(res).toMatchObject({ status: 202, json: { state: "quotes_requested", action: "request_quotes" } });
    const status = await settled(mf!, key);
    expect(status).toMatchObject({ known: true, state: "pending_approval", outcome: "NEEDS_MANAGER", next: "manager" });
    const db = await mf!.getD1Database("AUTHORITY_DB");
    const award = JSON.parse((await db.prepare("SELECT award_json FROM awards WHERE requisition_id = ?").bind(created.json.requisition_id).first("award_json")) as string);
    expect(award).toMatchObject({ total: { amount_minor: 478080, currency: "USD" }, supplier: { merchant_id: "spendwrit-supplier-a" }, negotiation: { counter_applied: true } });
    const decision = await call(mf!, "GET", `/api/requisitions/${created.json.requisition_id}/decision`);
    expect(decision.json).toMatchObject({ stage: "award", outcome: "NEEDS_MANAGER", decision_digest: award.policy_decision_digest });
  });

  it("a manager approves in the inbox: one decision under a race, and a signed receipt", async () => {
    mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "3000" });
    const created = await call(mf!, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
    const round = crypto.randomUUID();
    await call(mf!, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key: round, body: ALL });
    await settled(mf!, round);
    const manager = await cookie("usr_manager_mara", "manager");
    const inbox = await call(mf!, "GET", "/api/approvals", { cookie: manager });
    const [card] = inbox.json.items as { card_id: string; gate: { decision_digest: string } }[];
    const decide = (as: string) => call(mf!, "POST", `/api/approvals/${card!.card_id}/decision`, { key: crypto.randomUUID(), cookie: as, body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
    expect((await decide(await cookie())).json.reason_code).toBe("SOD_SELF_APPROVAL");
    const results = await Promise.all([decide(manager), decide(manager), decide(manager)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await settled(mf!, round)).toMatchObject({ state: "approved", next: "system" });
    const db = await mf!.getD1Database("AUTHORITY_DB");
    const sealed = (await db.prepare("SELECT event FROM receipts ORDER BY seq").all()).results.map((r) => r.event);
    expect(sealed.slice(-3)).toEqual(["award_made", "approval_requested", "approval_decided"]);
  });

  it("enforces separation of duties through Cedar WASM at the approval stage", async () => {
    mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "3000" });
    const created = await call(mf!, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
    const key = crypto.randomUUID();
    await call(mf!, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key, body: ALL });
    await settled(mf!, key);
    const sod = async (approver: object, receiver?: object) => (await mf!.dispatchFetch("https://spendwrit-buyer.pages.dev/__test/sod", { method: "POST", body: JSON.stringify({ requisition_id: created.json.requisition_id, approver, receiver }) })).json() as Promise<Record<string, unknown>>;
    const self = await sod({ actor_id: "usr_requester_rowan", role: "manager" });
    expect(self.outcome).toBe("BLOCK");
    expect(self.reason_codes).toContain("SOD_SELF_APPROVAL");
    const receiver = await sod({ actor_id: "usr_manager_avery", role: "manager" }, { actor_id: "usr_manager_avery", role: "receiver" });
    expect(receiver.reason_codes).toContain("SOD_RECEIVER_CONFLICT");
    const fine = await sod({ actor_id: "usr_manager_avery", role: "manager" }, { actor_id: "usr_receiver_kai", role: "receiver" });
    expect(fine.outcome).toBe("NEEDS_MANAGER");
  });
});

describe("unknown outcomes on workerd", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await start({ SUPPLIER_MODE: "fixtures", SUPPLIER_TIMEOUT_MS: "300", FIXTURE_SUPPLIER_FAULTS: "spendwrit-supplier-c:timeout" });
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  it("records outcome_unknown for a supplier that never answers and does not retry it", async () => {
    const created = await call(mf, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
    const key = crypto.randomUUID();
    await call(mf, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key, body: ALL });
    const status = await settled(mf, key);
    expect(status).toMatchObject({ state: "outcome_unknown", reason_codes: ["OUTCOME_UNKNOWN"], next: "requester" });
    const db = await mf.getD1Database("AUTHORITY_DB");
    const rows = (await db.prepare("SELECT merchant_id, state FROM quote_requests WHERE request_id = ? ORDER BY merchant_id").bind(key).all()).results;
    expect(rows.map((r) => r.state)).toEqual(["received", "received", "outcome_unknown"]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM awards").first("n")).toBe(0);
    // A replay of the same write after the timeout returns the original ack; nothing is re-sent.
    const replay = await call(mf, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key, body: ALL });
    expect(replay).toMatchObject({ status: 200, json: { replayed: true, state: "quotes_requested" } });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM quote_requests WHERE request_id = ?").bind(key).first("n")).toBe(3);
  });
});

describe("production safety on workerd", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await start({ DEPLOYMENT: "production", SUPPLIER_MODE: "fixtures" });
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  it("refuses fixture suppliers in production (503, nothing written) while the rest of the API works", async () => {
    const created = await call(mf, "POST", "/api/requisitions", { key: crypto.randomUUID(), body: CHAIRS });
    expect(created.status).toBe(201);
    const key = crypto.randomUUID();
    const res = await call(mf, "POST", `/api/requisitions/${created.json.requisition_id}/quote-requests`, { key, body: ALL });
    expect(res).toMatchObject({ status: 503, json: { reason_code: "QUOTE_REQUEST_DENIED" } });
    expect((await call(mf, "GET", `/api/requests/${key}/status`)).json).toMatchObject({ known: false });
  });
});
