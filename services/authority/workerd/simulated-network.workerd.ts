/**
 * Simulated card network inside workerd (Miniflare), both Workers as deployed: the sim-acquirer
 * (CARD_NETWORK_MODE=simulated) reaches the authority (CARD_NETWORK_MODE=simulated) over a real
 * AUTHORITY service binding, signs with SIM_NETWORK_WEBHOOK_SECRET (WebCrypto HMAC), and the
 * authority's unchanged webhook decides on real D1. SYNTHETIC data only: the card rows are seeded
 * directly; the secrets are random per run and never stored.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STEP_UP } from "../payments/test/helpers.js";
import { base64url } from "../src/ids.js";
import { signSession } from "../src/session.js";
import { migrationStatements } from "../test/sqlite-d1.js";

const ROOT = join(import.meta.dirname, "..");
const SIM_ROOT = join(import.meta.dirname, "..", "..", "sim-acquirer");
const require = createRequire(import.meta.url);
const WASM = new Uint8Array(readFileSync(require.resolve("@cedar-policy/cedar-wasm/web/cedar_wasm_bg.wasm")));
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "..", "..", "packages/contracts/fixtures/valid/authorize-request/chairs-supplier-a.json"), "utf8")) as Record<string, unknown>;
const SESSION_KEY = base64url(crypto.getRandomValues(new Uint8Array(32)));
const SIM_SECRET = `SYNTHETIC_simnet_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
const STRIPE_SECRET = `whsec_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
const CARD = "ic_SIMNET_0123456789abcdef01234567";

let mf: Miniflare;


async function charge(overrides: Record<string, unknown> = {}) {
  const sim = await mf.getWorker("sim-acquirer");
  const res = await sim.fetch("https://sim-acquirer/authorize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...FIXTURE, card_ref: CARD, idempotency_key: crypto.randomUUID(), ...overrides }) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function reasonFor(authorization_ref: string): Promise<string | undefined> {
  const db = await mf.getD1Database("AUTHORITY_DB");
  for (let i = 0; i < 50; i++) {
    const row = await db.prepare("SELECT reason_code, record_json FROM payment_webhook_decisions WHERE authorization_ref = ?").bind(authorization_ref).first<{ reason_code: string; record_json: string }>();
    if (row) {
      expect(JSON.parse(row.record_json)).toMatchObject({ card_network: "simulated" });
      return row.reason_code;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return undefined;
}

beforeAll(async () => {
  const wasmAlias = { name: "wasm-alias", setup(b: { onResolve: (o: { filter: RegExp }, f: () => { path: string; external: boolean }) => void }) { b.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./cedar_wasm_bg.wasm", external: true })); } };
  const opts = { bundle: true, format: "esm" as const, platform: "neutral" as const, target: "es2022", conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], write: false as const, logLevel: "warning" as const };
  const authority = await build({ ...opts, stdin: { contents: 'export { default } from "./src/index.ts";', resolveDir: ROOT, loader: "js" }, plugins: [wasmAlias] });
  const simAcquirer = await build({ ...opts, stdin: { contents: 'export { default } from "./src/index.ts";', resolveDir: SIM_ROOT, loader: "js" } });
  const text = (vars: Record<string, string>) => Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { type: "text" as const, value }]));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "authority",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: authority.outputFiles[0]!.text }, "cedar_wasm_bg.wasm": { type: "wasm", contents: WASM } } },
          env: {
            AUTHORITY_DB: { type: "d1", id: `authority-${crypto.randomUUID()}` },
            ...text({ DEPLOYMENT: "local", RUNTIME_VERSION: "authority-0.1.0+workerd", BUYER_ORIGIN: "https://spendwrit-buyer.pages.dev", SESSION_HMAC_KEY: SESSION_KEY, CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SIM_SECRET, STRIPE_WEBHOOK_SECRET: STRIPE_SECRET })
          }
        }
      },
      {
        config: {
          name: "sim-acquirer",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "worker.mjs", modulesRoot: "/", modules: { "worker.mjs": { type: "esm", contents: simAcquirer.outputFiles[0]!.text } } },
          env: { AUTHORITY: { type: "worker", worker: "authority" }, ...text({ DEPLOYMENT: "local", CARD_NETWORK_MODE: "simulated", SIM_NETWORK_WEBHOOK_SECRET: SIM_SECRET }) }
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
    .prepare("INSERT INTO payment_cards (card_ref, mandate_id, card_kind, org_id, request_id, nonce, amount_minor, currency, merchant_id, merchant_network_id, expires_at, expires_at_s, state, stripe_status, card_network, created_at, updated_at) VALUES (?, 'mdc_chairs_0001', 'single_use', 'org_juniper_bakery', '9b8a7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d', 'c3ludGhldGljLW1hbmRhdGUtbm9uY2UtY2hhaXJzLTAwMDE', 478080, 'USD', 'spendwrit-supplier-a', 'SYNTHA0001', ?, ?, 'open', 'active', 'simulated', ?, ?)")
    .bind(CARD, new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), exp, now, now)
    .run();
  await db
    .prepare("INSERT INTO payment_simulated_cards (card_ref, idempotency_key, cardholder, currency, spending_controls_json, lifecycle_controls_json, metadata_json, status, frozen_at, created_at, updated_at) VALUES (?, 'spendwrit-card-mdc_chairs_0001', 'ich_SIMNET_synthetic', 'usd', '{}', '{}', '{}', 'active', NULL, ?, ?)")
    .bind(CARD, now, now)
    .run();
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("simulated card network on workerd: sim-acquirer → AUTHORITY binding → webhook on D1", () => {
  it("declines over-mandate, approves once, declines the replay, then the kill switch freezes the simulated card", async () => {
    const over = await charge({ amount: { amount_minor: 478180, currency: "USD" } });
    expect(over).toMatchObject({ status: 200, json: { status: "declined", card_network_label: "Simulated card network" } });
    expect(await reasonFor(over.json.authorization_ref as string)).toBe("WEBHOOK_DECLINE_AMOUNT_MISMATCH");

    const ok = await charge();
    expect(ok).toMatchObject({ status: 200, json: { status: "approved", simulated: true, card_network: "simulated" } });
    expect(await reasonFor(ok.json.authorization_ref as string)).toBe("WEBHOOK_APPROVED");

    const replay = await charge();
    expect(replay.json).toMatchObject({ status: "declined" });
    expect(await reasonFor(replay.json.authorization_ref as string)).toBe("WEBHOOK_DECLINE_NONCE_REPLAYED");

    const cookie = `__Host-spendwrit_session=${await signSession({ sub: "usr_owner_jun", role: "owner", org: "org_juniper_bakery", exp: Math.floor(Date.now() / 1000) + 3600 }, SESSION_KEY)}`;
    const engage = await mf.dispatchFetch("https://spendwrit-buyer.pages.dev/api/kill-switch", { method: "POST", headers: { cookie, "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ action: "engage", step_up: STEP_UP, drill: true }) });
    expect(engage.status).toBe(201);
    expect(engage.headers.get("spendwrit-card-network-label")).toBe("Simulated card network");
    await engage.arrayBuffer();
    const db = await mf.getD1Database("AUTHORITY_DB");
    expect(await db.prepare("SELECT status FROM payment_simulated_cards WHERE card_ref = ?").bind(CARD).first<{ status: string }>()).toEqual({ status: "inactive" });
  });

  it("the authority refuses a Stripe-signed event in simulated mode (401)", async () => {
    const { signStripePayload } = await import("../payments/src/signature.js");
    const { authEvent } = await import("../payments/test/helpers.js");
    const body = authEvent({ card: CARD, authorization: "iauth_SYNTHETIC_wsim01" });
    const res = await mf.dispatchFetch("https://spendwrit-buyer.pages.dev/api/stripe/issuing-authorization", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(body, STRIPE_SECRET, Math.floor(Date.now() / 1000)) }, body });
    expect(res.status).toBe(401);
    await res.arrayBuffer();
  });
});
