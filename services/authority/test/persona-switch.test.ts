/**
 * Judge-mode persona switch (design §1, §4 "Sessions and personas"): the authority issues the
 * signed session cookie, the browser only names one of the five labelled demo personas, and the
 * cookie it gets back is the one the rest of the API accepts. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { base64url } from "../src/ids.js";
import { DEMO_PERSONAS, PersonaSwitch, SESSION_TTL_SECONDS } from "../src/persona-switch.js";
import { hmacSessionResolver } from "../src/session.js";
import { CHAIRS, harness, requestId, T0 } from "./harness.js";

const BUYER = "https://spendwrit-buyer.pages.dev";

function rig(options: { secret?: string | null } = {}) {
  const h = harness();
  const secret = options.secret === null ? undefined : (options.secret ?? base64url(crypto.getRandomValues(new Uint8Array(32))));
  const nowSeconds = () => Math.floor(h.clock.now / 1000);
  const sessions = hmacSessionResolver(secret, nowSeconds);
  let runs = 0;
  const personaSwitch = new PersonaSwitch({ secret, buyerOrigin: BUYER, sessions, nowSeconds, newRun: () => `run_test${++runs}`,
    endRun: async (org, run) => void (await h.store.db.batch([h.store.deactivateDemoRun(org, run)])) });
  const app = createApp(h.service, sessions, null, personaSwitch);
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
  return { h, call };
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
    const reset = await call("POST", "/api/session/reset", { cookie: firstAsRequester.cookie });
    expect(reset.status).toBe(200);
    expect(reset.json).toMatchObject({ persona: "requester", demo_run: "run_test2" });
    expect((await row(before))?.active).toBe(0);
    const after = requestId();
    expect((await call("POST", "/api/requisitions", { body: CHAIRS, cookie: reset.cookie, key: after })).status).toBe(201);
    expect(await runOf(after)).toBe("run_test2");
    expect((await row(after))?.active).toBe(1);
    // With no session yet, reset gives a requester on a fresh run.
    const cold = await call("POST", "/api/session/reset", {});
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
    expect((await call("POST", "/api/session/reset", { origin: "https://evil.example" })).status).toBe(400);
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
