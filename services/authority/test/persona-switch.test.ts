/**
 * Judge-mode persona switch (design §1, §4 "Sessions and personas"): the authority issues the
 * signed session cookie, the browser only names one of the five labelled demo personas, and the
 * cookie it gets back is the one the rest of the API accepts. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { base64url } from "../src/ids.js";
import { TestReceiptLog } from "./receipt-log.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthorizeRequest } from "@spendwrit/contracts";
import { SimulatedCardNetwork } from "../../sim-acquirer/src/simulated.js";
import { Payments, type CardNetworkMode } from "../payments/src/index.js";
import { MockStripeIssuingClient } from "../payments/src/stripe.js";
import { buyerOriginAllowed, DEMO_PERSONAS, endDemoRun, PersonaSwitch, SESSION_TTL_SECONDS } from "../src/persona-switch.js";
import { hmacSessionResolver } from "../src/session.js";
import { CHAIRS, harness, requestId, T0 } from "./harness.js";

const BUYER = "https://spendwrit-buyer.pages.dev";

const PREVIEW_BUYER = "https://spendwrit-pv-buyer.pages.dev";

function rig(options: { secret?: string | null; buyerOrigin?: string; deployment?: string; network?: CardNetworkMode } = {}) {
  const h = harness();
  const secret = options.secret === null ? undefined : (options.secret ?? base64url(crypto.getRandomValues(new Uint8Array(32))));
  const nowSeconds = () => Math.floor(h.clock.now / 1000);
  const sessions = hmacSessionResolver(secret, nowSeconds);
  let runs = 0;
  let ids = 0;
  // Synthetic sandbox payments over the same D1 (mock Stripe, or the simulated card network): the
  // kill switch and card minting. The simulated network's secret is made at test time.
  const stripe = new MockStripeIssuingClient();
  const simSecret = `SYNTHETIC_simnet_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
  const receipts = new TestReceiptLog(h.d1);
  const payments = new Payments({
    db: h.d1, core: h.store, network: options.network ?? "stripe", stripe, webhookSecret: undefined, simNetworkSecret: simSecret, cardholder: "ich_SYNTHETIC_juniper", now: () => h.clock.now,
    ids: { next: (prefix) => `${prefix}_ps${String(++ids).padStart(4, "0")}` }, receipts,
    versions: { policy_version: "juniper-bakery-2026.12", model_version: "none", runtime_version: "authority-0.1.0+test", contract_version: "1.0.0" }
  });
  const personaSwitch = new PersonaSwitch({ secret, buyerOrigin: options.buyerOrigin ?? BUYER, ...(options.deployment !== undefined ? { deployment: options.deployment } : {}), sessions, nowSeconds, newRun: () => `run_test${++runs}`,
    endRun: endDemoRun(h.store, payments.store, () => h.clock.now) });
  const app = createApp(h.service, sessions, payments, personaSwitch);
  async function call(method: string, path: string, opts: { body?: unknown; cookie?: string; origin?: string | null; type?: string; key?: string } = {}) {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.origin = opts.origin ?? BUYER;
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.key) headers["Idempotency-Key"] = opts.key;
    if (opts.body !== undefined) headers["content-type"] = opts.type ?? "application/json";
    const res = await app.fetch(new Request(`${BUYER}${path}`, { method, headers, ...(opts.body !== undefined ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) } : {}) }), () => {});
    const text = await res.text();
    const setCookie = res.headers.get("set-cookie");
    return { status: res.status, setCookie, cookie: setCookie?.split(";")[0] ?? "", json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }
  /** The sim-acquirer's AUTHORITY binding: the same router that answers the buyer's /api/*. */
  const binding = { fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init), () => {}) };
  const simNetwork = new SimulatedCardNetwork(binding, simSecret, () => h.clock.now);
  return { h, call, payments, stripe, simNetwork, receipts };
}

describe("persona switch: POST /api/session issues the signed session", () => {
  it("issues an HttpOnly, Secure, SameSite=Strict __Host- cookie for each labelled persona", async () => {
    const { call } = rig();
    for (const [persona, p] of Object.entries(DEMO_PERSONAS)) {
      const res = await call("POST", "/api/session", { body: { persona } });
      expect(res.status).toBe(200);
      expect(res.setCookie).toMatch(/^__Host-spendwrit_session=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict$/);
      expect(res.json).toMatchObject({ persona, actor_id: p.sub, role: p.role, org_id: "org_juniper_bakery" });
      expect(res.json!.demo_run).toMatch(/^run_test\d+$/);
      expect(res.json!.label).toMatch(/synthetic/i);
      expect(res.json!.display_name).toMatch(/synthetic/i);
      expect(res.json!.expires_at).toBe(new Date((Math.floor(T0 / 1000) + SESSION_TTL_SECONDS) * 1000).toISOString());
    }
  });

  it("reads the persona back from the cookie, keeps the run across switches, and the rest of the API accepts it", async () => {
    const { call } = rig();
    const requester = await call("POST", "/api/session", { body: { persona: "requester" } });
    const me = await call("GET", "/api/session", { cookie: requester.cookie, origin: null });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ persona: "requester", role: "requester", demo_run: "run_test1" });
    expect(me.setCookie).toBeNull();

    const created = await call("POST", "/api/requisitions", { body: CHAIRS, cookie: requester.cookie, key: requestId() });
    expect(created.status).toBe(201);

    const manager = await call("POST", "/api/session", { body: { persona: "manager" }, cookie: requester.cookie });
    expect(manager.json).toMatchObject({ persona: "manager", role: "manager", demo_run: "run_test1" });
    const decision = await call("GET", `/api/requisitions/${created.json!.requisition_id as string}/decision`, { cookie: manager.cookie, origin: null });
    expect(decision.status).toBe(200);
  });

  it("Reset demo starts a new run with the same persona, and new spend is recorded under it", async () => {
    const { h, call } = rig();
    const row = (key: string) => h.d1.prepare("SELECT demo_run, active FROM spend_records WHERE request_id = ?").bind(key).first<{ demo_run: string; active: number }>();
    const runOf = async (key: string) => (await row(key))?.demo_run;
    const first = await call("POST", "/api/session", { body: { persona: "manager" } });
    const before = requestId();
    const firstAsRequester = await call("POST", "/api/session", { body: { persona: "requester" }, cookie: first.cookie });
    expect((await call("POST", "/api/requisitions", { body: CHAIRS, cookie: firstAsRequester.cookie, key: before })).status).toBe(201);
    expect(await runOf(before)).toBe("run_test1");
    const reset = await call("POST", "/api/session/reset", { body: {}, cookie: firstAsRequester.cookie });
    expect(reset.status).toBe(200);
    expect(reset.json).toMatchObject({ persona: "requester", demo_run: "run_test2" });
    expect((await row(before))?.active).toBe(0);
    const after = requestId();
    expect((await call("POST", "/api/requisitions", { body: CHAIRS, cookie: reset.cookie, key: after })).status).toBe(201);
    expect(await runOf(after)).toBe("run_test2");
    expect((await row(after))?.active).toBe(1);
    // With no session yet, reset gives a requester on a fresh run.
    const cold = await call("POST", "/api/session/reset", { body: {} });
    expect(cold.json).toMatchObject({ persona: "requester", demo_run: "run_test3" });
  });

  it("never lets the browser pick the actor, role, org or run", async () => {
    const { call } = rig();
    const res = await call("POST", "/api/session", { body: { persona: "manager", sub: "usr_attacker_x", role: "owner", org: "org_other", run: "chosen" } });
    expect(res.json).toMatchObject({ actor_id: "usr_manager_mara", role: "manager", org_id: "org_juniper_bakery", demo_run: "run_test1" });
    for (const persona of ["system", "bookkeeper", "solo_owner", "Manager", "__proto__", "toString", 1, null]) {
      const bad = await call("POST", "/api/session", { body: { persona } });
      expect(bad.status, String(persona)).toBe(400);
      expect(bad.setCookie).toBeNull();
    }
  });

  it("refuses another origin, a missing Origin, a non-JSON body and a non-object body", async () => {
    const { call } = rig();
    for (const origin of ["https://spendwrit-supplier-a.pages.dev", "https://evil.example", null]) {
      const res = await call("POST", "/api/session", { body: { persona: "owner" }, origin });
      expect(res.status, String(origin)).toBe(400);
      expect(res.setCookie).toBeNull();
    }
    expect((await call("POST", "/api/session/reset", { body: {}, origin: "https://evil.example" })).status).toBe(400);
    expect((await call("POST", "/api/session", { body: "persona=owner", type: "application/x-www-form-urlencoded" })).status).toBe(400);
    expect((await call("POST", "/api/session", { body: "[\"owner\"]" })).status).toBe(400);
    expect((await call("POST", "/api/session", { body: "{" })).status).toBe(400);
  });

  it("GET without a session (or with a forged one) is 401; other methods are 404", async () => {
    const { call } = rig();
    expect((await call("GET", "/api/session", { origin: null })).status).toBe(401);
    expect((await call("GET", "/api/session", { cookie: "__Host-spendwrit_session=v1.e30.AAAA", origin: null })).status).toBe(401);
    expect((await call("DELETE", "/api/session")).status).toBe(404);
  });

  it("fails closed without SESSION_HMAC_KEY: 503 and no cookie", async () => {
    const { call } = rig({ secret: null });
    const res = await call("POST", "/api/session", { body: { persona: "requester" } });
    expect(res.status).toBe(503);
    expect(res.setCookie).toBeNull();
  });
});

describe("persona switch: the buyer origin per deployment (PR #33 review)", () => {
  it("accepts BUYER_ORIGIN exactly everywhere, and on preview only the pr-<N> branch alias of that Pages project", () => {
    expect(buyerOriginAllowed(BUYER, BUYER, "production")).toBe(true);
    expect(buyerOriginAllowed(PREVIEW_BUYER, PREVIEW_BUYER, "preview")).toBe(true);
    for (const origin of ["https://pr-1.spendwrit-pv-buyer.pages.dev", "https://pr-33.spendwrit-pv-buyer.pages.dev", "https://pr-999999.spendwrit-pv-buyer.pages.dev"]) {
      expect(buyerOriginAllowed(origin, PREVIEW_BUYER, "preview"), origin).toBe(true);
    }
    // Production and local never accept a branch alias.
    expect(buyerOriginAllowed("https://pr-33.spendwrit-buyer.pages.dev", BUYER, "production")).toBe(false);
    expect(buyerOriginAllowed("https://pr-33.spendwrit-pv-buyer.pages.dev", PREVIEW_BUYER, "production")).toBe(false);
    expect(buyerOriginAllowed("https://pr-33.spendwrit-pv-buyer.pages.dev", PREVIEW_BUYER, "local")).toBe(false);
    expect(buyerOriginAllowed("https://pr-33.spendwrit-pv-buyer.pages.dev", PREVIEW_BUYER, undefined)).toBe(false);
    // Look-alikes on preview.
    for (const origin of [
      "https://pr-33.spendwrit-pv-buyer.pages.dev.evil.example",
      "https://pr-33.spendwrit-pv-buyer-evil.pages.dev",
      "https://pr-33.evilspendwrit-pv-buyer.pages.dev",
      "https://pr-33.spendwrit-pv-supplier-a.pages.dev",
      "https://pr-33.x.spendwrit-pv-buyer.pages.dev",
      "https://x.pr-33.spendwrit-pv-buyer.pages.dev",
      "https://pr-33-evil.spendwrit-pv-buyer.pages.dev",
      "https://evil-pr-33.spendwrit-pv-buyer.pages.dev",
      "https://claude-x.spendwrit-pv-buyer.pages.dev",
      "https://pr-0.spendwrit-pv-buyer.pages.dev",
      "https://pr-033.spendwrit-pv-buyer.pages.dev",
      "https://pr-1234567.spendwrit-pv-buyer.pages.dev",
      "https://pr-.spendwrit-pv-buyer.pages.dev",
      "https://PR-33.spendwrit-pv-buyer.pages.dev",
      "http://pr-33.spendwrit-pv-buyer.pages.dev",
      "https://pr-33.spendwrit-pv-buyer.pages.dev:443",
      "https://pr-33.spendwrit-pv-buyer.pages.dev/",
      "https://user@pr-33.spendwrit-pv-buyer.pages.dev",
      " https://pr-33.spendwrit-pv-buyer.pages.dev",
      "https://pr-33.spendwrit-pv-buyer.pages.dev\n",
      "null",
      ""
    ]) {
      expect(buyerOriginAllowed(origin, PREVIEW_BUYER, "preview"), JSON.stringify(origin)).toBe(false);
    }
    expect(buyerOriginAllowed(null, PREVIEW_BUYER, "preview")).toBe(false);
    // A BUYER_ORIGIN that is not a pages.dev project root gets no aliases.
    expect(buyerOriginAllowed("https://pr-33.buyer.example.pages.dev", "https://buyer.example", "preview")).toBe(false);
  });

  it("issues a session to a PR preview's own buyer origin, and refuses look-alikes and production aliases", async () => {
    const preview = rig({ buyerOrigin: PREVIEW_BUYER, deployment: "preview" });
    const ok = await preview.call("POST", "/api/session", { body: { persona: "requester" }, origin: "https://pr-35.spendwrit-pv-buyer.pages.dev" });
    expect(ok.status).toBe(200);
    expect(ok.setCookie).toMatch(/^__Host-spendwrit_session=/);
    const reset = await preview.call("POST", "/api/session/reset", { body: {}, cookie: ok.cookie, origin: "https://pr-35.spendwrit-pv-buyer.pages.dev" });
    expect(reset.status).toBe(200);
    for (const origin of ["https://pr-35.spendwrit-pv-buyer.pages.dev.evil.example", "https://pr-35.spendwrit-pv-buyer-x.pages.dev", "https://pr-35.spendwrit-pv-supplier-a.pages.dev"]) {
      const bad = await preview.call("POST", "/api/session", { body: { persona: "owner" }, origin });
      expect(bad.status, origin).toBe(400);
      expect(bad.setCookie).toBeNull();
    }
    const production = rig({ deployment: "production" });
    expect((await production.call("POST", "/api/session", { body: { persona: "requester" }, origin: "https://pr-35.spendwrit-buyer.pages.dev" })).status).toBe(400);
    expect((await production.call("POST", "/api/session", { body: { persona: "requester" } })).status).toBe(200);
  });
});

describe("persona switch: review nits", () => {
  it("Reset demo needs a JSON body like POST /api/session", async () => {
    const { call } = rig();
    expect((await call("POST", "/api/session/reset", {})).status).toBe(400);
    expect((await call("POST", "/api/session/reset", { body: "x=1", type: "text/plain" })).status).toBe(400);
    expect((await call("POST", "/api/session/reset", { body: {} })).status).toBe(200);
  });

  it("a set but unusable SESSION_HMAC_KEY fails closed with 503, not 500", async () => {
    for (const secret of ["too-short", "!!!not-base64url-at-all-but-long-enough-to-pass-a-length-check!!!"]) {
      const { call } = rig({ secret });
      const res = await call("POST", "/api/session", { body: { persona: "requester" } });
      expect(res.status, secret).toBe(503);
      expect(res.setCookie).toBeNull();
    }
  });
});

describe("judge mode: each visitor's kill switch and Reset demo stay inside their own demo run (PR #33 review)", () => {
  const STEP_UP = { method: "webauthn_passkey", credential_id: "SYNTHETICcredential0001", challenge_id: "chl_SYNTHETIC01", assertion: { client_data_json: "e30", authenticator_data: "AAAA", signature: "AAAA" } };
  const ENGAGE = { action: "engage", step_up: STEP_UP };
  const RELEASE = { action: "release", step_up: STEP_UP };
  const mandate = (n: number, demo_run: string) => ({
    mandate_id: `mdc_judge_${String(n).padStart(4, "0")}` as const,
    request_id: crypto.randomUUID(),
    org_id: "org_juniper_bakery",
    demo_run,
    nonce: base64url(new TextEncoder().encode(`synthetic-judge-nonce-${n}-0000`)),
    approved_action_digest: "c3ludGhldGljLWFwcHJvdmVkLWFjdGlvbi1kaWdlc3Q",
    amount: { amount_minor: 12999, currency: "USD" as const },
    merchant: { merchant_id: "spendwrit-supplier-a", network_id: "SYNTHA0001" },
    expires_at: "2027-01-13T17:30:00Z"
  });

  it("visitor A's kill switch does not block visitor B, and A can release only A's", async () => {
    const { h, call, payments } = rig();
    const a = await call("POST", "/api/session", { body: { persona: "owner" } });
    const b = await call("POST", "/api/session", { body: { persona: "requester" } });
    expect(a.json!.demo_run).not.toBe(b.json!.demo_run);
    const cardA = await payments.mintCard(mandate(1, a.json!.demo_run as string));
    const cardB = await payments.mintCard(mandate(2, b.json!.demo_run as string));

    const engaged = await call("POST", "/api/kill-switch", { body: ENGAGE, cookie: a.cookie, key: requestId() });
    expect(engaged.status).toBe(201);
    // The org-wide switch is untouched.
    expect((await h.d1.prepare("SELECT kill_switch_active FROM org_settings").first<{ kill_switch_active: number }>())?.kill_switch_active).toBe(0);
    expect((await call("GET", "/api/kill-switch", { cookie: a.cookie, origin: null })).json).toMatchObject({ active: true, revoked_mandates: 1, frozen_cards: 1 });
    expect((await call("GET", "/api/kill-switch", { cookie: b.cookie, origin: null })).json).toMatchObject({ active: false });

    // A's run: requisitions blocked, card revoked and frozen, no new card. B's run: untouched.
    const blocked = await call("POST", "/api/requisitions", { body: CHAIRS, cookie: a.cookie, key: requestId() });
    expect(blocked.json).toMatchObject({ state: "blocked" });
    const fine = await call("POST", "/api/requisitions", { body: CHAIRS, cookie: b.cookie, key: requestId() });
    expect(fine.status).toBe(201);
    expect(fine.json!.state).not.toBe("blocked");
    expect(await payments.store.card(cardA.card_ref)).toMatchObject({ state: "revoked", stripe_status: "inactive" });
    expect(await payments.store.card(cardB.card_ref)).toMatchObject({ state: "open", stripe_status: "active" });
    expect((await payments.store.cardForAuthorization(cardA.card_ref))?.kill_switch_active).toBe(true);
    expect((await payments.store.cardForAuthorization(cardB.card_ref))?.kill_switch_active).toBe(false);
    await expect(payments.mintCard(mandate(3, a.json!.demo_run as string))).rejects.toThrow(/kill switch is engaged/);
    await expect(payments.mintCard(mandate(4, b.json!.demo_run as string))).resolves.toMatchObject({ mandate_id: "mdc_judge_0004" });

    // B, as an owner on B's own run, cannot release A's switch: B's release only touches B's run.
    const bOwner = await call("POST", "/api/session", { body: { persona: "owner" }, cookie: b.cookie });
    expect((await call("POST", "/api/kill-switch", { body: RELEASE, cookie: bOwner.cookie, key: requestId() })).status).toBe(201);
    expect((await call("GET", "/api/kill-switch", { cookie: a.cookie, origin: null })).json).toMatchObject({ active: true });

    // A releases A's own run; A's revoked mandate stays revoked.
    expect((await call("POST", "/api/kill-switch", { body: RELEASE, cookie: a.cookie, key: requestId() })).status).toBe(201);
    expect((await call("GET", "/api/kill-switch", { cookie: a.cookie, origin: null })).json).toMatchObject({ active: false });
    expect((await call("POST", "/api/requisitions", { body: CHAIRS, cookie: a.cookie, key: requestId() })).json!.state).not.toBe("blocked");
    expect(await payments.store.card(cardA.card_ref)).toMatchObject({ state: "revoked" });
  });

  it("Reset demo clears A's kill switch (a fresh run) and revokes the old run's open mandates, without touching B", async () => {
    const { call, payments } = rig();
    const a = await call("POST", "/api/session", { body: { persona: "owner" } });
    const b = await call("POST", "/api/session", { body: { persona: "owner" } });
    const oldRun = a.json!.demo_run as string;
    const openInOldRun = await payments.mintCard(mandate(5, oldRun));
    const cardB = await payments.mintCard(mandate(6, b.json!.demo_run as string));
    expect((await call("POST", "/api/kill-switch", { body: ENGAGE, cookie: b.cookie, key: requestId() })).status).toBe(201);
    // A's old run gets another card after B's engage: B's switch never reaches it.
    const lateInOldRun = await payments.mintCard(mandate(7, oldRun));
    expect((await call("POST", "/api/kill-switch", { body: ENGAGE, cookie: a.cookie, key: requestId() })).status).toBe(201);

    const reset = await call("POST", "/api/session/reset", { body: {}, cookie: a.cookie });
    expect(reset.status).toBe(200);
    expect(reset.json).toMatchObject({ persona: "owner" });
    expect(reset.json!.demo_run).not.toBe(oldRun);
    expect((await call("GET", "/api/kill-switch", { cookie: reset.cookie, origin: null })).json).toMatchObject({ active: false });
    const after = await call("POST", "/api/requisitions", { body: CHAIRS, cookie: reset.cookie, key: requestId() });
    expect(after.status).toBe(201);
    expect(after.json!.state).not.toBe("blocked");
    await expect(payments.mintCard(mandate(8, reset.json!.demo_run as string))).resolves.toMatchObject({ mandate_id: "mdc_judge_0008" });
    for (const card of [openInOldRun, lateInOldRun]) expect((await payments.store.card(card.card_ref))?.state).toBe("revoked");

    // B is still engaged on B's own run, and A's reset revoked nothing of B's beyond B's own engage.
    expect((await call("GET", "/api/kill-switch", { cookie: b.cookie, origin: null })).json).toMatchObject({ active: true });
    expect((await payments.store.cardForAuthorization(cardB.card_ref))?.kill_switch_active).toBe(true);
  });

  it("Reset demo alone revokes the old run's open cards but no other run's", async () => {
    const { call, payments } = rig();
    const a = await call("POST", "/api/session", { body: { persona: "requester" } });
    const b = await call("POST", "/api/session", { body: { persona: "requester" } });
    const cardA = await payments.mintCard(mandate(9, a.json!.demo_run as string));
    const cardB = await payments.mintCard(mandate(10, b.json!.demo_run as string));
    expect((await call("POST", "/api/session/reset", { body: {}, cookie: a.cookie })).status).toBe(200);
    expect((await payments.store.card(cardA.card_ref))?.state).toBe("revoked");
    expect((await payments.store.card(cardB.card_ref))?.state).toBe("open");
  });

  it("one visitor cannot read or act on another visitor's requisition", async () => {
    const { call } = rig();
    const a = await call("POST", "/api/session", { body: { persona: "requester" } });
    const b = await call("POST", "/api/session", { body: { persona: "manager" } });
    const created = await call("POST", "/api/requisitions", { body: CHAIRS, cookie: a.cookie, key: requestId() });
    const id = created.json!.requisition_id as string;
    expect((await call("GET", `/api/requisitions/${id}/decision`, { cookie: a.cookie, origin: null })).status).toBe(200);
    expect((await call("GET", `/api/requisitions/${id}/decision`, { cookie: b.cookie, origin: null })).status).toBe(404);
    const quotes = await call("POST", `/api/requisitions/${id}/quote-requests`, { body: { supplier_ids: ["spendwrit-supplier-a"] }, cookie: b.cookie, key: requestId() });
    expect(quotes.status).toBe(404);
  });
});

describe("judge mode on the Simulated card network: per-run kill switch and Reset demo (PR #33 after #36)", () => {
  const STEP_UP = { method: "webauthn_passkey", credential_id: "SYNTHETICcredential0001", challenge_id: "chl_SYNTHETIC01", assertion: { client_data_json: "e30", authenticator_data: "AAAA", signature: "AAAA" } };
  const ENGAGE = { action: "engage", step_up: STEP_UP };
  const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/contracts/fixtures/valid/authorize-request/chairs-supplier-a.json"), "utf8")) as AuthorizeRequest;
  const AMOUNT = { amount_minor: 12999, currency: "USD" as const };
  const mandate = (n: number, demo_run: string) => ({
    mandate_id: `mdc_simjudge_${String(n).padStart(4, "0")}` as const,
    request_id: crypto.randomUUID(),
    org_id: "org_juniper_bakery",
    demo_run,
    nonce: base64url(new TextEncoder().encode(`synthetic-simjudge-nonce-${n}-000`)),
    amount: AMOUNT,
    merchant: { merchant_id: "spendwrit-supplier-a", network_id: "SYNTHA0001", category_code: "5021", country: "US" },
    expires_at: "2027-01-13T17:30:00Z",
    approved_action_digest: "c3ludGhldGljLWFwcHJvdmVkLWFjdGlvbi1kaWdlc3Q"
  });
  /** A supplier's charge for the card's exact mandate amount, sent over the simulated network. */
  const charge = (simNetwork: SimulatedCardNetwork, card: { card_ref: string; mandate_id: string }) =>
    simNetwork.authorize({ ...FIXTURE, card_ref: card.card_ref as `ic_${string}`, mandate_id: card.mandate_id as `mdc_${string}`, amount: AMOUNT, idempotency_key: crypto.randomUUID() });
  type SimCard = { status: string; frozen_at: string | null };
  const simCard = (h: ReturnType<typeof rig>["h"], ref: string) => h.d1.prepare("SELECT status, frozen_at FROM payment_simulated_cards WHERE card_ref = ?").bind(ref).first<SimCard>();

  it("visitor A's kill switch freezes only A's simulated cards and never declines B's authorization", async () => {
    const { h, call, payments, stripe, simNetwork, receipts } = rig({ network: "simulated" });
    const a = await call("POST", "/api/session", { body: { persona: "owner" } });
    const b = await call("POST", "/api/session", { body: { persona: "owner" } });
    const cardA = await payments.mintCard(mandate(1, a.json!.demo_run as string));
    const cardB = await payments.mintCard(mandate(2, b.json!.demo_run as string));
    expect(await payments.store.card(cardA.card_ref)).toMatchObject({ card_network: "simulated", demo_run: a.json!.demo_run });

    const engaged = await call("POST", "/api/kill-switch", { body: ENGAGE, cookie: a.cookie, key: requestId() });
    expect(engaged.status).toBe(201);
    expect((await call("GET", "/api/kill-switch", { cookie: a.cookie, origin: null })).json).toMatchObject({ active: true, frozen_cards: 1, revoked_mandates: 1 });
    expect((await call("GET", "/api/kill-switch", { cookie: b.cookie, origin: null })).json).toMatchObject({ active: false });
    // A's simulated card: frozen as a recorded simulated step. B's: untouched. No Stripe call.
    expect(await simCard(h, cardA.card_ref)).toMatchObject({ status: "inactive", frozen_at: expect.stringMatching(/Z$/) });
    expect(await simCard(h, cardB.card_ref)).toMatchObject({ status: "active", frozen_at: null });
    expect(await payments.store.card(cardA.card_ref)).toMatchObject({ state: "revoked", stripe_status: "inactive" });
    expect(await payments.store.card(cardB.card_ref)).toMatchObject({ state: "open", stripe_status: "active" });
    expect(stripe.calls).toEqual([]);

    // The receipt names the network and checks only A's one card.
    const receipt = receipts.records.find((r) => r.receipt_id === engaged.json!.receipt_id);
    expect(receipt).toMatchObject({ card_network: "simulated", card_network_label: "Simulated card network" });
    expect(receipt?.checks.filter((c) => c.check === "kill_switch.card_frozen")).toEqual([{ check: "kill_switch.card_frozen", result: "pass" }]);
    expect(receipt?.checks).toContainEqual({ check: "kill_switch.cards_frozen", result: "pass" });

    // Authorizations over the simulated network: A's declined by the kill switch, B's approved.
    expect((await charge(simNetwork, cardA)).body).toMatchObject({ status: "declined" });
    expect((await charge(simNetwork, cardB)).body).toMatchObject({ status: "approved" });
  });

  it("Reset demo clears A's kill switch on the simulated network: the fresh run mints and is approved", async () => {
    const { h, call, payments, simNetwork } = rig({ network: "simulated" });
    const a = await call("POST", "/api/session", { body: { persona: "owner" } });
    const oldRun = a.json!.demo_run as string;
    const frozen = await payments.mintCard(mandate(3, oldRun));
    expect((await call("POST", "/api/kill-switch", { body: ENGAGE, cookie: a.cookie, key: requestId() })).status).toBe(201);
    await expect(payments.mintCard(mandate(4, oldRun))).rejects.toThrow(/kill switch is engaged/);

    const reset = await call("POST", "/api/session/reset", { body: {}, cookie: a.cookie });
    expect(reset.status).toBe(200);
    expect(reset.json!.demo_run).not.toBe(oldRun);
    expect((await call("GET", "/api/kill-switch", { cookie: reset.cookie, origin: null })).json).toMatchObject({ active: false });
    const fresh = await payments.mintCard(mandate(5, reset.json!.demo_run as string));
    expect(await simCard(h, fresh.card_ref)).toMatchObject({ status: "active" });
    expect((await charge(simNetwork, fresh)).body).toMatchObject({ status: "approved" });
    // The old run's card stays frozen and declined.
    expect(await simCard(h, frozen.card_ref)).toMatchObject({ status: "inactive" });
    expect((await charge(simNetwork, frozen)).body).toMatchObject({ status: "declined" });
  });
});
