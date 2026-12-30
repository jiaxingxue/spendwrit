/**
 * One whole purchase on workerd, wired as a PR preview is: the authority, the nonce ledger, three Supplier Kits and the
 * sim-acquirer, each with the bindings its [env.preview] config names. The Pages sites are stood in
 * for by the outbound handler, which forwards each PR 16 origin to its Worker and nothing else.
 *
 * Request, three signed quotes, award at $4,780.80, the manager's approval, closed mandate,
 * simulated card, checkout, webhook approval, paid; then the exported chain is checked with nothing
 * but the export and the keys the buyer site publishes. Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChainExport } from "@spendwrit/contracts";
import { parseChainExport, verifyChain, type Jwks } from "@spendwrit/receipts";
import { STEP_UP } from "../payments/test/helpers.js";
import { base64url } from "../src/ids.js";
import { signSession } from "../src/session.js";
import { loadList } from "../test/sanctions-support.js";
import { PasskeyDevice } from "../test/passkey-device.js";
import { check } from "../../../sites/verifier/src/verify/check.js";
import { migrationStatements } from "../test/sqlite-d1.js";

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const SECRET = base64url(crypto.getRandomValues(new Uint8Array(32)));
const PV_BUYER = "https://spendwrit-pv-buyer.pages.dev";
const BUYER = "https://pr-16.spendwrit-pv-buyer.pages.dev";
const SUPPLIER_A = "https://pr-16.spendwrit-pv-supplier-a.pages.dev";
/** The public preview-only value both wrangler configs hold. */
const SIM_SECRET = "preview-only-preview-only-preview-only";
const CHAIRS = { items: [{ description: "Ergonomic office chairs with lumbar support", quantity: 20, requirements: ["ergonomic", "lumbar support"] }], budget_cap: { amount_minor: 600000, currency: "USD" }, need_by: "2027-01-30" };
const ALL = { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] };

type Json = Record<string, unknown>;
interface Outbound { method: string; url: string; headers: Record<string, string>; body: string }

let mf: Miniflare;
const outbound: Outbound[] = [];
/** Lets one test interfere with a request on its way to a site. Undefined = deliver it. */
let intercept: ((request: Outbound, deliver: () => Promise<Response>) => Promise<Response>) | undefined;

async function bundle(dir: string, contents: string): Promise<string> {
  const wasm = { name: "wasm", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const out = await build({ stdin: { contents, resolveDir: dir, loader: "ts" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasm], write: false, logLevel: "warning" });
  return out.outputFiles[0]!.text;
}

const text = (vars: Record<string, string>) => Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text" as const, value }]));

const dev = {
  outboundService: {
    type: "fetcher",
    handler: async (request: Request) => {
      const sent: Outbound = { method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: request.method === "GET" ? "" : await request.text() };
      outbound.push(sent);
      const deliver = async () => {
        const host = new URL(sent.url).host;
        const letter = /^pr-16\.spendwrit-pv-supplier-([abc])\.pages\.dev$/.exec(host)?.[1];
        const name = `https://${host}` === BUYER ? "authority" : letter && `supplier-${letter}`;
        if (!name) return new Response("no such site", { status: 404 });
        const answer = await (await mf.getWorker(name)).fetch(sent.url, { method: sent.method, headers: sent.headers, ...(sent.body ? { body: sent.body } : {}) });
        return new Response(await answer.text(), { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
      };
      return intercept ? intercept(sent, deliver) : deliver();
    }
  }
};

const worker = (name: string, code: string, env: Json, extra: Json = {}, modules: Json = {}) => ({
  dev,
  config: { name, compatibilityDate: "2026-12-01", manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: code }, ...modules } }, env, ...extra }
});

beforeAll(async () => {
  const [authority, kit, sim, nonces] = await Promise.all([
    bundle(ROOT, `export { default } from "./src/index.ts";`),
    bundle(join(ROOT, "../supplier-kit"), `export { default, SupplierState } from "./src/index.ts";`),
    bundle(join(ROOT, "../sim-acquirer"), `export { default } from "./src/index.ts";`),
    bundle(join(ROOT, "../nonce-ledger"), `export { default, NonceLedger } from "./src/index.ts";`)
  ]);
  const ledger = { type: "durable-object", worker: "nonce-ledger", exportName: "NonceLedger" };
  const supplier = (letter: string) =>
    worker(
      `supplier-${letter}`,
      kit,
      { ...text({ DEPLOYMENT: "preview", SUPPLIER_CONFIG: letter, AUTHORITY_ISSUER: PV_BUYER, DEMO_TESTS: "on" }), SUPPLIER_STATE: { type: "durable-object", worker: `supplier-${letter}`, exportName: "SupplierState" }, NONCE_LEDGER: ledger, SIM_ACQUIRER: { type: "worker", worker: "sim-acquirer" } },
      { exports: { SupplierState: { type: "durable-object", storage: "sqlite" } } }
    );
  mf = new Miniflare({
    workers: [
      worker(
        "authority",
        authority,
        {
          ...text({ DEPLOYMENT: "preview", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: PV_BUYER, SESSION_HMAC_KEY: SECRET, SUPPLIER_MODE: "http", DEMO_TESTS: "on", SUPPLIER_TIMEOUT_MS: "4000", WEBHOOK_DEADLINE_MS: "1500", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SIM_SECRET }),
          AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` },
          NONCE_LEDGER: ledger,
          ...text({ SANCTIONS_PART_BYTES: "2097152" }),
          TREASURY: { type: "worker", worker: "treasury" }
        },
        {},
        { "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } }
      ),
      worker("sim-acquirer", sim, { ...text({ DEPLOYMENT: "preview", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SIM_SECRET }), AUTHORITY: { type: "worker", worker: "authority" } }),
      worker("treasury", `export default { fetch: (q) => q.headers.get("user-agent") ? new Response(null, { status: 302, headers: { location: q.url.replace("sanctionslistservice.ofac.treas.gov", "synthetic-storage.s3.amazonaws.com") } }) : new Response("no", { status: 403 }) };`, {}),
      worker("nonce-ledger", nonces, {}, { exports: { NonceLedger: { type: "durable-object", storage: "sqlite" } } }),
      supplier("a"),
      supplier("b"),
      supplier("c")
    ]
  } as never);
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB", "authority");
  for (const statement of migrationStatements()) await db.prepare(statement).run();
  await loadList(db as never, Date.now());
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(() => {
  outbound.length = 0;
  intercept = undefined;
});

const PEOPLE = { requester: "usr_requester_rowan", manager: "usr_manager_avery", owner: "usr_owner_jun", receiver: "usr_receiver_kim" } as const;

/** One visitor (demo run) with the personas they switch between. */
function visitor() {
  const run = `run_${crypto.randomUUID().slice(0, 8)}`;
  const call = async (who: keyof typeof PEOPLE | null, method: string, path: string, options: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const cookie = who && `__Host-spendwrit_session=${await signSession({ sub: PEOPLE[who], role: who, org: "org_juniper_bakery", run, exp: Math.floor(Date.now() / 1000) + 3600 } as never, SECRET)}`;
    const res = await mf.dispatchFetch(`${BUYER}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(options.key ? { "Idempotency-Key": options.key } : {}), ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    const raw = await res.text();
    return { status: res.status, raw, json: JSON.parse(raw) as Json };
  };
  return { run, call };
}
type Visitor = ReturnType<typeof visitor>;

async function until(v: Visitor, round: string, past: string[]): Promise<Json> {
  for (let i = 0; i < 300; i++) {
    const { json } = await v.call("requester", "GET", `/api/requests/${round}/status`);
    if (!past.includes(json.state as string)) return json;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`request ${round} did not finish`);
}

/** Request, three quotes, award and the manager's approval; returns once the purchase has ended. */
async function purchase(v: Visitor) {
  const creating = crypto.randomUUID();
  const requisition_id = (await v.call("requester", "POST", "/api/requisitions", { key: creating, body: CHAIRS })).json.requisition_id as string;
  const round = crypto.randomUUID();
  expect((await v.call("requester", "POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL })).status).toBe(202);
  expect(await until(v, round, ["quotes_requested"])).toMatchObject({ state: "pending_approval", outcome: "NEEDS_MANAGER" });
  const [card] = (await v.call("manager", "GET", "/api/approvals")).json.items as { card_id: string; signed_fields: { amount: { amount_minor: number } }; gate: { decision_digest: string } }[];
  expect(card!.signed_fields.amount.amount_minor).toBe(478080);
  const decided = await v.call("manager", "POST", `/api/approvals/${card!.card_id}/decision`, { key: crypto.randomUUID(), body: { decision: "approve", decision_digest: card!.gate.decision_digest } });
  expect(decided.status).toBe(201);
  const status = await until(v, round, ["approved", "checkout_pending"]);
  return { creating, round, requisition_id, status };
}

const db = () => mf.getD1Database("AUTHORITY_DB", "authority");
const one = async (sql: string, ...values: string[]) => (await db()).prepare(sql).bind(...values).first<Json>();
const completes = () => outbound.filter((r) => r.url.endsWith("/complete"));

/** The Verifier's position: the export and the published keys, no session. */
async function verified(creating: string) {
  const site = await mf.getWorker("authority");
  const exported = await site.fetch(`${BUYER}/api/receipts/chain?request_id=${creating}`);
  expect(exported.status).toBe(200);
  const raw = await exported.text();
  const jwks = (await (await site.fetch(`${BUYER}/.well-known/jwks.json`)).json()) as Jwks;
  const kids = (use: string) => jwks.keys.flatMap((k) => (k.kid?.includes(use) ? [k.kid] : []));
  const chain = parseChainExport(raw) as ChainExport;
  return { raw, chain, jwks, report: await verifyChain(chain, { jwks, receiptKids: kids("receipt"), approverKids: kids("approval"), expectedIssuer: BUYER }), kids };
}

describe("a whole purchase on a preview", () => {
  it("is paid, and its receipt chain verifies from the published keys alone", async () => {
    const v = visitor();
    const p = await purchase(v);
    expect(p.status).toMatchObject({ state: "paid", next: "receiver", reason_codes: expect.arrayContaining(["APPROVAL_GRANTED", "WEBHOOK_APPROVED"]) });

    const { chain, report, raw, jwks, kids } = await verified(p.creating);
    expect(report.valid).toBe(true);
    const events = chain.receipts.map((r) => r.event);
    expect(events).toEqual(["requisition_created", "precheck_decided", "quotes_requested", "quote_received", "quote_received", "quote_received", "award_made", "approval_requested", "approval_decided", "checkout_signed", "mandate_issued", "card_minted", "authorization_decided", "order_confirmed"]);
    const last = chain.receipts.at(-1)!;
    expect(last).toMatchObject({ request_id: p.round, amount: { amount_minor: 478080, currency: "USD" } });
    const digests = new Set(chain.receipts.slice(8).flatMap((r) => r.approved_action_digest ?? []));
    expect(digests.size).toBe(1);
    // One changed digit in the export, and it no longer verifies.
    const forged = await verifyChain(parseChainExport(raw.replaceAll("478080", "478081")), { jwks, receiptKids: kids("receipt"), approverKids: kids("approval"), expectedIssuer: BUYER });
    expect(forged.valid).toBe(false);

    // Suppliers never saw the ID that opens this chain, and only this PR's sites were called.
    expect(JSON.stringify(outbound)).not.toContain(p.creating);
    expect(outbound.every((r) => r.url.startsWith("https://pr-16.spendwrit-pv-"))).toBe(true);
    expect(completes()).toHaveLength(1);
    // It opens nothing with the round's ID, which suppliers do have.
    expect((await v.call(null, "GET", `/api/receipts/chain?request_id=${p.round}`)).status).not.toBe(200);

    // MCP: the mandate reads as consumed, and its receipt is bound to it.
    const rpc = async (name: string, args: Json) => (await v.call("requester", "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers: { origin: BUYER, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" } })).json.result as { structuredContent: Json & { checks: { check: string; result: string }[] } };
    const mandate_id = last.subject.mandate_id!;
    const mandate = (await rpc("get_mandate", { mandate_id })).structuredContent;
    expect(mandate).toMatchObject({ kind: "closed", status: "consumed", summary: { iss: BUYER, request_id: p.round, amount: { amount_minor: 478080 } } });
    const checked = (await rpc("verify_receipt", { receipt_id: last.receipt_id })).structuredContent;
    expect(checked.valid).toBe(true);
    expect(checked.checks.find((c) => c.check === "mandate_binding")?.result).toBe("pass");

    // The goods arrive: the approver is refused, the receiver confirms once, and the longer chain still verifies.
    const goods = (who: "manager" | "receiver") => v.call(who, "POST", `/api/requisitions/${p.requisition_id}/goods-received`, { key: crypto.randomUUID(), body: { received: true } });
    expect((await goods("manager")).status).toBe(403);
    expect((await Promise.all([goods("receiver"), goods("receiver"), goods("receiver")])).map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect((await v.call("requester", "GET", `/api/requests/${p.round}/status`)).json).toMatchObject({ state: "goods_received", next: "none" });
    const longer = await verified(p.creating);
    expect(longer.report.valid).toBe(true);
    expect(longer.chain.receipts.at(-1)).toMatchObject({ event: "goods_received", actor: { actor_id: "usr_receiver_kim", role: "receiver" } });
    expect(longer.chain.receipts).toHaveLength(chain.receipts.length + 1);
    // The confirmation's own request ID can't be used again, here for the kill switch: nothing is frozen.
    const spent = longer.chain.receipts.at(-1)!.request_id;
    expect(await v.call("owner", "POST", "/api/kill-switch", { key: spent, body: { action: "engage", step_up: STEP_UP, drill: true } })).toMatchObject({ status: 409, json: { reason_code: "IDEMPOTENCY_KEY_REUSED" } });

    // The mandate replayed at the supplier, on a new checkout: refused, and nothing more is charged.
    const kit = await mf.getWorker("supplier-a");
    const used = completes()[0]!;
    const replay = await kit.fetch(used.url, { method: "POST", headers: used.headers, body: used.body });
    expect(replay.status).toBe(401); // the signed request itself is single use
    await replay.text();
    const sim = await mf.getWorker("sim-acquirer");
    const card_ref = last.subject.card_ref!;
    const charge = await sim.fetch("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ authorize_id: "auz_replay0001", idempotency_key: crypto.randomUUID(), card_ref, amount: { amount_minor: 478080, currency: "USD" }, merchant: { merchant_id: "spendwrit-supplier-a", name: "SUPPLIER A SYNTH", category_code: "5021", network_id: "SYNTHA0001", city: "Sandbox City", country: "US" }, mandate_id, checkout_session_id: last.subject.checkout_session_id, requested_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), simulated: true, synthetic: true }) });
    expect(await charge.json()).toMatchObject({ status: "declined" });
    // The ledger the suppliers read knows the nonce is used.
    const nonce = (await one("SELECT nonce FROM mandates WHERE mandate_id = ?", mandate_id))!.nonce as string;
    const ns = (await mf.getDurableObjectNamespace("NONCE_LEDGER", "authority")) as unknown as { idFromName(n: string): unknown; get(id: unknown): { fetch(u: string): Promise<{ json(): Promise<unknown> }> } };
    expect(await (await ns.get(ns.idFromName("closed-mandate-nonces-v1")).fetch(`https://nonce-ledger/status?nonce=${nonce}`)).json()).toEqual({ consumed: true });
  });

  it("a purchase within the requester's limit is paid without an approval, and its chain says so", async () => {
    const v = visitor();
    const creating = crypto.randomUUID();
    const two = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, quantity: 2 }], budget_cap: { amount_minor: 50000, currency: "USD" } };
    const requisition_id = (await v.call("requester", "POST", "/api/requisitions", { key: creating, body: two })).json.requisition_id as string;
    const round = crypto.randomUUID();
    expect((await v.call("requester", "POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL })).status).toBe(202);
    expect(await until(v, round, ["quotes_requested", "awarded", "checkout_pending"])).toMatchObject({ state: "paid", outcome: "APPROVE_WITHIN_LIMIT" });
    expect((await v.call("manager", "GET", "/api/approvals")).json.items).toEqual([]);
    expect(completes()).toHaveLength(1);
    const { chain, report } = await verified(creating);
    expect(report.valid).toBe(true);
    expect(chain.receipts.slice(-6).map((r) => r.event)).toEqual(["award_made", "checkout_signed", "mandate_issued", "card_minted", "authorization_decided", "order_confirmed"]);
    expect(chain.receipts.some((r) => r.approver_signature)).toBe(false);
    expect(new Set(chain.receipts.flatMap((r) => r.approved_action_digest ?? [])).size).toBe(1);
  });

  it.each([["a phone (ES256)", -7], ["Windows Hello (RS256)", -257]] as const)("over $5,000 the owner approves with a passkey from %s, once, and the purchase is paid", async (_name, alg) => {
    const v = visitor();
    const creating = crypto.randomUUID();
    const chairs = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, quantity: 25 }], budget_cap: { amount_minor: 700000, currency: "USD" } };
    const requisition_id = (await v.call("requester", "POST", "/api/requisitions", { key: creating, body: chairs })).json.requisition_id as string;
    const round = crypto.randomUUID();
    await v.call("requester", "POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL });
    expect(await until(v, round, ["quotes_requested"])).toMatchObject({ state: "pending_approval" });
    const [card] = (await v.call("owner", "GET", "/api/approvals")).json.items as { card_id: string; signed_fields: { amount: { amount_minor: number } }; gate: { decision_digest: string; step_up_required: boolean } }[];
    expect(card).toMatchObject({ signed_fields: { amount: { amount_minor: 597600 } }, gate: { step_up_required: true } });
    const decide = (step_up?: unknown) => v.call("owner", "POST", `/api/approvals/${card!.card_id}/decision`, { key: crypto.randomUUID(), body: { decision: "approve", decision_digest: card!.gate.decision_digest, ...(step_up ? { step_up } : {}) } });
    expect(await decide()).toMatchObject({ status: 403 });

    const device = await PasskeyDevice.make(BUYER, alg);
    const asked = (await v.call("owner", "GET", "/api/passkeys/challenge")).json as { challenge_id: string; challenge: string };
    expect((await v.call("owner", "POST", "/api/passkeys", { body: await device.registration(asked) })).status).toBe(201);
    const question = (await v.call("owner", "GET", `/api/approvals/${card!.card_id}/step-up-challenge`)).json as { challenge_id: string; challenge: string };
    const answer = await device.answer(question);
    // The same answer sent three times at once approves once.
    const sent = await Promise.all([decide(answer), decide(answer), decide(answer)]);
    expect(sent.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await until(v, round, ["approved", "checkout_pending"])).toMatchObject({ state: "paid" });
    expect(completes()).toHaveLength(1);
    const { chain, report } = await verified(creating);
    expect(report.valid).toBe(true);
    expect(chain.receipts.find((r) => r.event === "approval_decided")).toMatchObject({ actor: { role: "owner" }, approver_signature: { method: "inbox_passkey" } });
  });

  it("changed payout details hold a small purchase until the owner confirms them with a passkey, and the Verifier agrees", async () => {
    const v = visitor();
    const creating = crypto.randomUUID();
    const flour = { items: [{ description: "Bread flour", quantity: 1, requirements: [] }], budget_cap: { amount_minor: 6000, currency: "USD" }, need_by: "2027-01-30" };
    const requisition_id = (await v.call("requester", "POST", "/api/requisitions", { key: creating, body: flour, headers: { "SpendWrit-Demo-Test": "payout_change" } })).json.requisition_id as string;
    const round = crypto.randomUUID();
    await v.call("requester", "POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL });
    expect(await until(v, round, ["quotes_requested", "awarded", "checkout_pending"])).toMatchObject({ state: "pending_approval", reason_codes: expect.arrayContaining(["PAYEE_CHANGE_HOLD"]) });
    type Card = { card_id: string; gate: { decision_digest: string }; payout_change: { before: string; now: string; test: boolean } };
    const [card] = (await v.call("owner", "GET", "/api/approvals")).json.items as Card[];
    expect(card!.payout_change).toMatchObject({ before: "SYNTHETIC-PAYOUT-C-0001", now: "SYNTHETIC-PAYOUT-C-CHANGED-9999", test: true });
    const device = await PasskeyDevice.make(BUYER);
    type Asked = { challenge_id: string; challenge: string };
    expect((await v.call("owner", "POST", "/api/passkeys", { body: await device.registration((await v.call("owner", "GET", "/api/passkeys/challenge")).json as unknown as Asked) })).status).toBe(201);
    const step_up = await device.answer((await v.call("owner", "GET", `/api/approvals/${card!.card_id}/step-up-challenge`)).json as unknown as Asked);
    const decide = (who: "manager" | "owner", extra: Json) => v.call(who, "POST", `/api/approvals/${card!.card_id}/decision`, { key: crypto.randomUUID(), body: { decision: "approve", decision_digest: card!.gate.decision_digest, ...extra } });
    expect((await decide("manager", { payout_change_confirmed: true })).status).toBe(403);
    expect(await decide("owner", { step_up })).toMatchObject({ status: 409, json: { reason_code: "PAYEE_CHANGE_HOLD" } });
    expect(completes()).toHaveLength(0);
    expect((await decide("owner", { step_up, payout_change_confirmed: true })).status).toBe(201);
    expect(await until(v, round, ["approved", "checkout_pending"])).toMatchObject({ state: "paid" });
    const { chain, jwks, kids } = await verified(creating);
    expect(await check(chain, creating, { issuer: BUYER } as never, { jwks, receiptKids: kids("receipt"), approverKids: kids("approval") } as never)).toMatchObject({ ok: true, passkey: true, payout: true, purchase: { outcome: "paid" } });
    // Read once before the award from each supplier, and once more from the winner before payment.
    expect(outbound.filter((r) => r.url.endsWith("/api/payout-details")).map((r) => /supplier-([abc])/.exec(r.url)![1]).sort()).toEqual(["a", "b", "c", "c"]);
  });

  it("a supplier whose AgentFacts don't check out is left out, the page is told why, and the others go on", async () => {
    intercept = async (request, deliver) => {
      const answer = await deliver();
      if (request.url !== `${SUPPLIER_A}/.well-known/agentfacts.json`) return answer;
      const { jws } = (await answer.json()) as { jws: string };
      const [h, body, sig] = jws.split(".") as [string, string, string];
      return Response.json({ jws: `${h}.${body}.${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}` });
    };
    const v = visitor();
    const creating = crypto.randomUUID();
    const two = { ...CHAIRS, items: [{ ...CHAIRS.items[0]!, quantity: 2 }], budget_cap: { amount_minor: 60000, currency: "USD" } };
    const requisition_id = (await v.call("requester", "POST", "/api/requisitions", { key: creating, body: two })).json.requisition_id as string;
    const round = crypto.randomUUID();
    expect((await v.call("requester", "POST", `/api/requisitions/${requisition_id}/quote-requests`, { key: round, body: ALL })).status).toBe(202);
    await until(v, round, ["quotes_requested", "awarded", "checkout_pending"]);
    const quotes = (await v.call("requester", "GET", `/api/requests/${round}/purchase`)).json.quotes as { supplier: { merchant_id: string }; status: string; identity_check?: string; reason_codes: string[] }[];
    expect(quotes.map((q) => [q.supplier.merchant_id.slice(-1), q.status, q.identity_check])).toEqual([["b", "chosen", "valid"], ["c", "not_chosen", "valid"], ["a", "excluded", "bad_signature"]]);
    expect(quotes[2]!.reason_codes).toContain("VENDOR_AGENTFACTS_INVALID");
    const { chain, report } = await verified(creating);
    expect(report.valid).toBe(true);
    expect(chain.receipts.filter((r) => r.event === "quote_received" && r.checks.some((c) => c.check === "agentfacts.signature" && c.result === "fail"))).toHaveLength(1);
  });

  it("a checkout altered after the approval ends declined, with no mandate and no card", async () => {
    intercept = async (request, deliver) => {
      const answer = await deliver();
      return request.method === "GET" && request.url.includes("/checkout-sessions/") ? new Response((await answer.text()).replaceAll("478080", "498000"), { headers: { "content-type": "application/json" } }) : answer;
    };
    const p = await purchase(visitor());
    expect(p.status).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["MERCHANT_AUTHORIZATION_INVALID"]) });
    expect(await one("SELECT COUNT(*) AS n FROM mandates WHERE requisition_id = ?", p.requisition_id)).toEqual({ n: 0 });
    expect(completes()).toHaveLength(0);
    const { report, chain } = await verified(p.creating);
    expect(report.valid).toBe(true);
    expect(chain.receipts.at(-1)).toMatchObject({ event: "checkout_signed", outcome: "BLOCK" });
  });

  it("the kill switch engaged after the approval stops it before a card exists", async () => {
    const v = visitor();
    intercept = async (request, deliver) => {
      const answer = await deliver();
      if (request.method === "POST" && request.url.endsWith("/checkout-sessions")) {
        const engaged = await v.call("owner", "POST", "/api/kill-switch", { key: crypto.randomUUID(), body: { action: "engage", step_up: STEP_UP, drill: true } });
        expect(engaged.status).toBe(201);
      }
      return answer;
    };
    const p = await purchase(v);
    expect(p.status).toMatchObject({ state: "declined", reason_codes: expect.arrayContaining(["KILL_SWITCH_ACTIVE"]) });
    expect(await one("SELECT COUNT(*) AS n FROM payment_cards WHERE request_id = ?", p.round)).toEqual({ n: 0 });
  });

  it("a supplier that does not answer the complete request: outcome_unknown, sent once", async () => {
    intercept = async (request, deliver) => {
      if (!request.url.endsWith("/complete")) return deliver();
      await new Promise((r) => setTimeout(r, 5000));
      return new Response("late", { status: 504 });
    };
    const p = await purchase(visitor());
    expect(p.status).toMatchObject({ state: "outcome_unknown", reason_codes: expect.arrayContaining(["OUTCOME_UNKNOWN"]) });
    expect(completes()).toHaveLength(1);
    expect(new URL(completes()[0]!.url).origin).toBe(SUPPLIER_A);
    expect((await verified(p.creating)).report.valid).toBe(true);
  });

  it("another supplier can use neither the mandate nor the card", async () => {
    const seen: { charge?: unknown; card?: unknown; token?: string } = {};
    intercept = async (request, deliver) => {
      if (!request.url.endsWith("/complete")) return deliver();
      // Supplier A never gets it. What it would have got is used elsewhere, while the card is still open.
      const { token, mandate_id } = (JSON.parse(request.body) as { payment: { instruments: { credential: { token: string; mandate_id: string } }[] } }).payment.instruments[0]!.credential;
      const charge = await (await mf.getWorker("sim-acquirer")).fetch("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ authorize_id: "auz_other00001", idempotency_key: crypto.randomUUID(), card_ref: token, amount: { amount_minor: 478080, currency: "USD" }, merchant: { merchant_id: "spendwrit-supplier-b", name: "SUPPLIER B SYNTH", category_code: "5045", network_id: "SYNTHB0001", city: "Sandbox City", country: "US" }, mandate_id, checkout_session_id: "chk_other", requested_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), simulated: true, synthetic: true }) });
      seen.token = token;
      seen.charge = await charge.json();
      seen.card = await one("SELECT state FROM payment_cards WHERE card_ref = ?", token);
      return new Response("bad gateway", { status: 502 });
    };
    const p = await purchase(visitor());
    expect(p.status).toMatchObject({ state: "outcome_unknown" });
    expect(seen).toMatchObject({ charge: { status: "declined" }, card: { state: "open" } });
    // Once the purchase has ended without an answer, the card is ended too.
    expect(await one("SELECT state FROM payment_cards WHERE card_ref = ?", seen.token!)).toEqual({ state: "revoked" });
  });

  it("reads the Treasury's list again on its timer, part by part, once it is a day old", async () => {
    const day = new Date(Date.now() - 25 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    await (await db()).prepare(`UPDATE sanctions_list SET checked_at = '${day}'`).run();
    // Invented entries, as many as the real list needs to be believed.
    const rows = (n: number, line: (i: number) => string) => `${Array.from({ length: n }, (_, i) => `${line(i + 1)}\r\n`).join("")}\u001a`;
    const files: Record<string, string> = {
      SDN: rows(12_000, (i) => `${i},"SYNTHETIC ENTRY ${i}",-0- ,"SYNTH",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `),
      ALT: rows(6_000, (i) => `${i},${i},"aka","OTHER SYNTHETIC NAME ${i}",-0- `)
    };
    intercept = async (request, deliver) => {
      const file = files[/^https:\/\/synthetic-storage\.s3\.amazonaws\.com\/api\/PublicationPreview\/exports\/(SDN|ALT)\.CSV$/.exec(request.url)?.[1] ?? ""];
      if (file === undefined) return deliver();
      const [first, last] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range!)!.slice(1).map(Number) as [number, number];
      const part = file.slice(first, last + 1);
      return new Response(part, { status: 206, headers: { etag: `"${file.length}"`, "content-range": `bytes ${first}-${first + part.length - 1}/${file.length}`, "last-modified": "Fri, 18 Dec 2026 16:32:31 GMT" } });
    };
    // Opening the page or buying reads nothing from the Treasury.
    await visitor().call(null, "POST", "/api/session", { body: { role: "requester" }, headers: { origin: BUYER } });
    expect(outbound.filter((r) => new URL(r.url).hostname === "synthetic-storage.s3.amazonaws.com")).toEqual([]);
    const authority = await mf.getWorker("authority");
    const list = () => one("SELECT entries, other_names, list_date, checked_at FROM sanctions_list");
    // In parts of the live site's size: one run to start, and one for each file.
    for (let i = 0; i < 3; i++) await authority.scheduled({ cron: "* * * * *" });
    expect(await list()).toMatchObject({ entries: 12_000, other_names: 6_000, list_date: "2026-12-18" });
    const { status, json } = await visitor().call(null, "GET", "/api/sanctions-list");
    expect({ status, json }).toMatchObject({ status: 200, json: { status: "current", age_minutes: 0, entries: 12_000, failures: 0 } });
    // And a purchase goes through on it.
    expect((await purchase(visitor())).status.state).toBe("paid");
  });
});
