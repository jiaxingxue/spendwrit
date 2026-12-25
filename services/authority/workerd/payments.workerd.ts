/**
 * Payments (WS5) inside workerd (Miniflare): the production entry with real D1, WebCrypto HMAC for
 * the Stripe-Signature, ctx.waitUntil for the decision record, and the in-memory Stripe mock
 * (CARD_NETWORK_MODE=stripe, STRIPE_MODE=mock). The unit tests cover the same logic over node:sqlite; this checks the runtime.
 * SYNTHETIC data only: the card row is seeded directly, the webhook secret and session key are
 * random per run and never stored.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signStripePayload } from "../payments/src/signature.js";
import { authEvent, STEP_UP } from "../payments/test/helpers.js";
import { base64url } from "../src/ids.js";
import { signSession } from "../src/session.js";
import { migrationStatements } from "../test/sqlite-d1.js";

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const SESSION_KEY = base64url(crypto.getRandomValues(new Uint8Array(32)));
const WEBHOOK_SECRET = `whsec_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
const CARD = "ic_SYNTHETIC_workerd_01";

let mf: Miniflare;

async function deliver(body: string, secret = WEBHOOK_SECRET) {
  const header = await signStripePayload(body, secret, Math.floor(Date.now() / 1000));
  const res = await mf.dispatchFetch("https://spendwrit-buyer.pages.dev/api/stripe/issuing-authorization", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body });
  return { status: res.status, version: res.headers.get("stripe-version"), json: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  const wasmAlias = { name: "wasm-alias", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const out = await build({ stdin: { contents: 'export { default } from "./src/index.ts";', resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", platform: "neutral", target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], plugins: [wasmAlias], write: false, logLevel: "warning" });
  const vars = { DEPLOYMENT: "local", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: "https://spendwrit-buyer.pages.dev", SESSION_HMAC_KEY: SESSION_KEY, CARD_NETWORK_MODE: "stripe", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_MODE: "mock" };
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: out.outputFiles[0]!.text }, "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } } },
          env: { AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` }, ...Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text" as const, value }])) }
        }
      }
    ]
  });
  await mf.ready;
  const db = await mf.getD1Database("AUTHORITY_DB");
  for (const statement of migrationStatements()) await db.prepare(statement).run();
  const now = new Date().toISOString();
  const exp = Math.floor(Date.now() / 1000) + 1800;
  await db
    .prepare("INSERT INTO payment_cards (card_ref, mandate_id, card_kind, org_id, request_id, nonce, amount_minor, currency, merchant_id, merchant_network_id, expires_at, expires_at_s, state, stripe_status, created_at, updated_at) VALUES (?, 'mdc_chairs_0001', 'single_use', 'org_juniper_bakery', '9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d', 'c3ludGhldGljLW1hbmRhdGUtbm9uY2UtY2hhaXJzLTAwMDE', 478080, 'USD', 'spendwrit-supplier-a', 'SYNTHA0001', ?, ?, 'open', 'active', ?, ?)")
    .bind(CARD, new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), exp, now, now)
    .run();
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("payments on workerd with D1", () => {
  it("401s a bad signature, declines over-mandate, approves once, declines the replay", async () => {
    expect((await deliver(authEvent({ card: CARD }), "whsec_SYNTHETIC_wrong")).status).toBe(401);
    const over = await deliver(authEvent({ card: CARD, amount: 478180, authorization: "iauth_SYNTHETIC_w001" }));
    expect(over).toMatchObject({ status: 200, json: { approved: false }, version: "2026-12-16.endive" });
    const ok = await deliver(authEvent({ card: CARD, authorization: "iauth_SYNTHETIC_w002" }));
    expect(ok.json).toEqual({ approved: true });
    const replay = await deliver(authEvent({ card: CARD, authorization: "iauth_SYNTHETIC_w003" }));
    expect(replay.json).toEqual({ approved: false });

    const db = await mf.getD1Database("AUTHORITY_DB");
    let rows: { reason_code: string }[] = [];
    for (let i = 0; i < 50 && rows.length < 3; i++) {
      rows = (await db.prepare("SELECT reason_code FROM payment_webhook_decisions ORDER BY authorization_ref").all<{ reason_code: string }>()).results;
      if (rows.length < 3) await new Promise((r) => setTimeout(r, 20));
    }
    expect(rows.map((r) => r.reason_code)).toEqual(["WEBHOOK_DECLINE_AMOUNT_MISMATCH", "WEBHOOK_APPROVED", "WEBHOOK_DECLINE_NONCE_REPLAYED"]);
  });

  it("engages the kill switch for the owner and reports it", async () => {
    const cookie = `__Host-spendwrit_session=${await signSession({ sub: "usr_owner_jun", role: "owner", org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600 }, SESSION_KEY)}`;
    const res = await mf.dispatchFetch("https://spendwrit-buyer.pages.dev/api/kill-switch", { method: "POST", headers: { cookie, "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ action: "engage", step_up: STEP_UP, drill: true }) });
    expect(res.status).toBe(201);
    const state = (await (await mf.dispatchFetch("https://spendwrit-buyer.pages.dev/api/kill-switch", { headers: { cookie } })).json()) as Record<string, unknown>;
    expect(state).toMatchObject({ active: true, changed_by: "usr_owner_jun" });
    expect(state.elapsed_ms as number).toBeLessThan(5000);
  });
});
