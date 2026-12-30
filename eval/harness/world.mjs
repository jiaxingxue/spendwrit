/* global Response, URL, crypto */
/**
 * One local copy of SpendWrit for one scenario run: the real authority, Supplier Kits, sim-acquirer and
 * nonce ledger Workers on workerd (Miniflare) with production settings, throwaway keys and an empty
 * database. Nothing leaves this machine: every outgoing request ends in `outbound` below, which knows the
 * SpendWrit origins and three stand-ins (Slack, QuickBooks, the outside decision service).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

export const ROOT = join(import.meta.dirname, "../..");
const BUYER = "https://spendwrit-buyer.pages.dev";
const SERVICES = join(ROOT, "services");
const ORG = "org_juniper_bakery";
const PEOPLE = {
  requester: { sub: "usr_requester_rowan", role: "requester" },
  manager: { sub: "usr_manager_mara", role: "manager" },
  receiver: { sub: "usr_receiver_kim", role: "receiver" },
  owner: { sub: "usr_owner_june", role: "owner" }
};
const wasm = { name: "wasm", setup: (b) => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })) };
const text = (vars) => Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text", value }]));
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function bundle(resolveDir, contents, platform = "neutral") {
  const worker = platform === "neutral";
  const out = await build({ stdin: { contents, resolveDir, loader: "ts" }, bundle: true, format: "esm", platform, target: "es2022", conditions: worker ? ["workerd", "worker", "browser"] : [], ...(worker ? { mainFields: ["module", "main"] } : {}), plugins: [wasm], write: false, logLevel: "warning" });
  return out.outputFiles[0].text;
}

/** Bundled once per process; every world is then started fresh from these. */
export async function prepare() {
  // The authority trusts three fixed supplier keys and no others, so its bundle gets this run's throwaway ones.
  const quotes = await Promise.all(["a", "b", "c"].map((letter) => key(ES256, `eval-quote-${letter}`)));
  const pins = Object.fromEntries(["a", "b", "c"].map((letter, i) => [`spendwrit-supplier-${letter}`, [publicPart(quotes[i])]]));
  const [authority, sim, nonces, chat, lib] = await Promise.all([
    bundle(join(SERVICES, "authority"), `import { SUPPLIER_KEY_PINS } from "./src/supplier-keys.ts"; Object.assign(SUPPLIER_KEY_PINS, ${JSON.stringify(pins)}); export { default } from "./src/index.ts";`),
    bundle(join(SERVICES, "sim-acquirer"), `export { default } from "./src/index.ts";`),
    bundle(join(SERVICES, "nonce-ledger"), `export { default, NonceLedger } from "./src/index.ts";`),
    bundle(join(ROOT, "sites/buyer/functions/llm"), `import { handleDefault } from "./lib/handler"; export { LlmBudget } from "./lib/budget"; export default { fetch: (request, env) => handleDefault({ request, env }) };`),
    bundle(
      join(SERVICES, "authority"),
      `export { parseChainExport, verifyChain } from "@spendwrit/receipts"; export { signSession } from "./src/session.js"; export { directoryDocument, DIRECTORY_PATH } from "@spendwrit/supplier-kit/web-bot-auth"; export { fakeIntuit, REALM } from "./test/quickbooks-support.js"; export { PasskeyDevice } from "./test/passkey-device.js"; export { loadList } from "./test/sanctions-support.js"; export { DEMO_TEST_HEADER } from "./src/demo-tests.js"; export { scriptedMessage } from "../../sites/buyer/functions/llm/lib/script.js";`,
      "node"
    )
  ]);
  const file = join(mkdtempSync(join(tmpdir(), "spendwrit-eval-")), "lib.mjs");
  writeFileSync(file, lib);
  const cedar = new Uint8Array(readFileSync(createRequire(join(SERVICES, "authority/package.json")).resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
  const migrations = join(SERVICES, "authority/migrations");
  const statements = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()
    .flatMap((f) => readFileSync(join(migrations, f), "utf8").split(/;\s*$/m).map((q) => q.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean));
  return { quotes, authority, sim, nonces, chat, cedar, statements, lib: await import(pathToFileURL(file).href), kits: new Map() };
}

async function key(algorithm, kid) {
  const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  return { ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid };
}
const ES256 = { name: "ECDSA", namedCurve: "P-256" };
const publicPart = ({ kty, crv, x, y, kid }) => ({ kty, crv, x, y, kid, alg: "ES256", use: "sig" });

/** The Supplier Kit with a scenario's extra stock added to its catalogues, the SKUs in `unstocked` taken out, and its note if it has one. */
function kit(parts, stock, unstocked, note) {
  const setup = JSON.stringify({ stock, unstocked, note: note ?? null });
  if (!parts.kits.has(setup)) {
    parts.kits.set(setup, bundle(join(SERVICES, "supplier-kit"), `import { CONFIGS } from "./src/configs.ts"; export { default, SupplierState } from "./src/index.ts";
      const { stock, unstocked, note } = ${setup};
      for (const [letter, skus] of Object.entries(unstocked)) CONFIGS[letter].catalogue = CONFIGS[letter].catalogue.filter((item) => !skus.includes(item.sku));
      for (const [letter, items] of Object.entries(stock)) CONFIGS[letter].catalogue.unshift(...items);
      if (note) CONFIGS[note.supplier].quote_note = note.text;`));
  }
  return parts.kits.get(setup);
}

/**
 * The outside decision service, at its network edge. `answer(body, hash)` gives the reply to one question.
 * Questions are only ever hashed here, never stored or printed: the evaluation must not read their wording.
 */
const hashOf = (body) => createHash("sha256").update(body).digest("hex").slice(0, 32);

export async function startWorld(parts, { stock = {}, unstocked = {}, note, misbehave = "", badFacts = null, strictOwner = false, sanctioned, holdComplete = false, demoTests = false, jev, jevKey = "eval-stand-in-key" }) {
  const { lib } = parts;
  const { quotes } = parts;
  const [receipt, mandate, approval, agent] = await Promise.all([key(ES256, "eval-receipt"), key(ES256, "eval-mandate"), key(ES256, "eval-approval"), key("Ed25519", "eval-agent")]);
  const secret = randomBytes(32).toString("base64url");
  const simSecret = randomBytes(32).toString("base64url");
  const intuit = lib.fakeIntuit();
  const supplier = await kit(parts, stock, unstocked, note);
  const seen = { slack: [], toSuppliers: [], jev: [] };
  let release;
  const held = holdComplete ? new Promise((resolve) => (release = resolve)) : null;
  let mf;

  const outbound = async (request) => {
    const url = new URL(request.url);
    const letter = /^spendwrit-supplier-([abc])\.pages\.dev$/.exec(url.host)?.[1];
    if (url.host === "slack.com") {
      seen.slack.push({ method: url.pathname, body: await request.json() });
      return reply(200, { ok: true, channel: "C0SYNTHETIC", ts: `1768323600.0000${seen.slack.length}` });
    }
    if (url.hostname.endsWith(".intuit.com")) {
      const multipart = request.headers.get("content-type")?.startsWith("multipart/");
      const body = request.method === "GET" ? undefined : multipart ? await new Response(await request.arrayBuffer(), { headers: { "content-type": request.headers.get("content-type") } }).formData() : await request.text();
      const answer = await intuit.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body });
      return reply(answer.status, await answer.json());
    }
    if (url.host === "api.typesafe.ai") {
      const body = await request.text();
      const { status, json } = await jev(body, hashOf(body), seen.jev, request);
      return reply(status, json);
    }
    if (url.origin === BUYER && url.pathname === lib.DIRECTORY_PATH) {
      const { kty, crv, x } = agent;
      return new Response(JSON.stringify(await lib.directoryDocument([{ kty, crv, x }])), { headers: { "content-type": "application/http-message-signatures-directory+json" } });
    }
    const name = url.origin === BUYER ? "authority" : letter && `supplier-${letter}`;
    if (!name) return new Response("not reachable from the evaluation", { status: 404 });
    const headers = Object.fromEntries(request.headers);
    const body = request.method === "GET" ? "" : await request.text();
    if (letter) seen.toSuppliers.push({ url: request.url, headers, body });
    if (held && url.pathname.endsWith("/complete")) await held;
    const answer = await (await mf.getWorker(name)).fetch(request.url, { method: request.method, headers, ...(body ? { body } : {}) });
    let content = await answer.text();
    if (letter && letter === badFacts && url.pathname === "/.well-known/agentfacts.json") {
      const file = JSON.parse(content);
      const [head, body_, signature] = file.jws.split(".");
      content = JSON.stringify({ ...file, jws: `${head}.${body_}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}` });
    }
    return new Response(content, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
  };
  const worker = (name, code, env, extra = {}, modules = {}) => ({
    dev: { outboundService: { type: "fetcher", handler: outbound } },
    config: { name, compatibilityDate: "2026-12-01", manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: code }, ...modules } }, env, ...extra }
  });
  const object = (name, exportName) => ({ type: "durable-object", worker: name, exportName });
  const stored = (exportName) => ({ exports: { [exportName]: { type: "durable-object", storage: "sqlite" } } });
  const ledger = object("nonce-ledger", "NonceLedger");
  const production = { DEPLOYMENT: "production", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: simSecret };

  mf = new Miniflare({
    workers: [
      worker("authority", parts.authority, {
        ...text({
          ...production, RUNTIME_VERSION: "authority-0.1.0+eval", BUYER_ORIGIN: BUYER, SESSION_HMAC_KEY: secret, SUPPLIER_MODE: "http", SUPPLIER_TIMEOUT_MS: "8000", WEBHOOK_DEADLINE_MS: "1500",
          RECEIPT_SIGNING_JWK: JSON.stringify(receipt), MANDATE_SIGNING_JWK: JSON.stringify(mandate), APPROVAL_SIGNING_JWK: JSON.stringify(approval), WEB_BOT_AUTH_SIGNING_JWK: JSON.stringify(agent),
          ...(demoTests ? { DEMO_TESTS: "on" } : {}),
          JEV_MODE: "live", JEV_API_KEY: jevKey,
          SLACK_BOT_TOKEN: `xoxb-${"stand-in"}`, SLACK_SIGNING_SECRET: "eval-stand-in-signing-secret", SLACK_APPROVALS_CHANNEL: "C0SYNTHETIC", SLACK_APPROVER_USER_ID: "U0SYNTHETIC",
          QBO_CLIENT_ID: intuit.config.clientId, QBO_CLIENT_SECRET: intuit.config.clientSecret, QBO_TOKEN_KEY: intuit.config.tokenKey, QBO_REALM_ID: lib.REALM
        }),
        AUTHORITY_DB: { type: "d1", id: `authority-${randomUUID()}` },
        NONCE_LEDGER: ledger
      }, {}, { "cedar_wasm_bg.wasm": { type: "wasm", contents: parts.cedar } }),
      worker("sim-acquirer", parts.sim, { ...text(production), AUTHORITY: { type: "worker", worker: "authority" } }),
      worker("nonce-ledger", parts.nonces, {}, stored("NonceLedger")),
      // As on a preview: a budget of nothing, so every chat request finds it spent.
      worker("chat", parts.chat, { ...text({ LLM_BUDGET_TOTAL_MICROS: "0", LLM_DEFAULT_BASE_URL: "https://model.invalid/v1", LLM_DEFAULT_KEY: "eval-stand-in-key", LLM_DEFAULT_MODEL: "none" }), LLM_BUDGET: object("chat", "LlmBudget") }, stored("LlmBudget")),
      ...["a", "b", "c"].map((letter, i) =>
        worker(`supplier-${letter}`, supplier, {
          ...text({ DEPLOYMENT: "production", SUPPLIER_CONFIG: letter, AUTHORITY_ISSUER: BUYER, AUTHORITY_MANDATE_JWKS: JSON.stringify({ keys: [publicPart(mandate)] }), QUOTE_SIGNING_JWK: JSON.stringify(quotes[i]), ...(letter === "c" ? { MISBEHAVIOUR: misbehave, ...(demoTests ? { DEMO_TESTS: "on" } : {}) } : {}) }),
          SUPPLIER_STATE: object(`supplier-${letter}`, "SupplierState"), NONCE_LEDGER: ledger, SIM_ACQUIRER: { type: "worker", worker: "sim-acquirer" }
        }, stored("SupplierState")))
    ]
  });
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB", "authority");
  await db.batch(parts.statements.map((q) => db.prepare(q)));
  // A synthetic sanctions list, read just now. Without one, every purchase goes to the owner.
  await lib.loadList(db, Date.now(), sanctioned);
  if (strictOwner) await db.prepare("UPDATE org_settings SET strict_owner = 1").run();
  const authority = await mf.getWorker("authority");

  const run = `run_${randomUUID().slice(0, 8)}`;
  /** One API call as a persona. `role` lets a requester try to act as someone else. */
  const call = async (who, method, path, { body, role, headers = {} } = {}) => {
    const person = { ...PEOPLE[who], ...(role ? { role } : {}) };
    const cookie = `__Host-spendwrit_session=${await lib.signSession({ ...person, org: ORG, run, exp: Math.floor(Date.now() / 1000) + 3600 }, secret)}`;
    const id = randomUUID();
    const res = await authority.fetch(`${BUYER}${path}`, { method, headers: { ...headers, cookie, ...(method === "POST" ? { "Idempotency-Key": id, "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const raw = await res.text();
    let json = null;
    try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { id, status: res.status, raw, json };
  };

  // QuickBooks is connected the way the owner does it: Intuit's sign-in, then the callback.
  const start = await authority.fetch(`${BUYER}/admin/qbo/connect`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const back = await authority.fetch(`${BUYER}/admin/qbo/callback?code=eval&realmId=${lib.REALM}&state=${state}`, { headers: { cookie: start.headers.get("set-cookie").split(";")[0] } });
  if (back.status !== 200) throw new Error(`the QuickBooks stand-in did not connect (${back.status})`);

  return {
    call, seen, passkey: () => lib.PasskeyDevice.make(BUYER), books: intuit.books, release: () => release?.(),
    one: (sql, ...values) => db.prepare(sql).bind(...values).first(),
    all: async (sql, ...values) => (await db.prepare(sql).bind(...values).all()).results,
    chat: async (body) => {
      const res = await (await mf.getWorker("chat")).fetch(`${BUYER}/llm/default/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    },
    /** The Verifier's position: the export and the published keys, no session. */
    chain: async (request_id) => {
      const raw = await (await authority.fetch(`${BUYER}/api/receipts/chain?request_id=${request_id}`)).text();
      const jwks = await (await authority.fetch(`${BUYER}/.well-known/jwks.json`)).json();
      const verify = (chain) => lib.verifyChain(chain, { jwks, receiptKids: [receipt.kid], approverKids: [approval.kid], expectedIssuer: BUYER });
      return { chain: lib.parseChainExport(raw), verify };
    },
    stop: async () => { release?.(); await mf.dispose(); }
  };
}
