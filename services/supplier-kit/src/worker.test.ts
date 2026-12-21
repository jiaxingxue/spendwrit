/**
 * Worker entry, peer surface, acquirer client and session store. (UCP and quotes have their own
 * files; workerd/ runs the bundled Worker under Miniflare.)
 */
import { describe, expect, it } from "vitest";
import { parseAuthorizeResult, ServiceBindingSimAcquirer } from "./acquirer.js";
import { CONFIGS } from "./configs.js";
import { randomId } from "./deps.js";
import worker, { parsePinnedJwks, type Env } from "./index.js";
import { peerAnswerContext, PEER_SURFACE } from "./peer.js";
import { KvSessionStore, MemoryKv, type SessionRecord } from "./store.js";
import { golden, harness, makeKey } from "./test-support.js";

describe("worker entry", () => {
  it("answers 503 without echoing anything when identity bindings are missing or invalid", async () => {
    const key = await makeKey("supplier-a-2027-01");
    const privateJwk = JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", key.privateKey)), kid: key.kid });
    const state = { idFromName: () => "x", get: () => ({ fetch: async () => new Response("{}") }) };
    const cases: Env[] = [{}, { SUPPLIER_CONFIG: "a" }, { SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state }, { SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state, QUOTE_SIGNING_JWK: "{}" }, { SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state, QUOTE_SIGNING_JWK: privateJwk, MISBEHAVIOUR: "overcharge" }];
    for (const env of cases) {
      const response = await worker.fetch(new Request("https://spendwrit-supplier-a.pages.dev/.well-known/ucp"), env);
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(text).not.toContain(key.kid);
      expect(text).not.toMatch(/"d"/);
    }
    const ok = await worker.fetch(new Request("https://spendwrit-supplier-a.pages.dev/.well-known/jwks.json"), { SUPPLIER_CONFIG: "a", SUPPLIER_STATE: state, QUOTE_SIGNING_JWK: privateJwk });
    expect(ok.status).toBe(200);
    const jwks = (await ok.json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys[0]).toMatchObject({ kid: key.kid, kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });

  it("pins only public EC P-256 issuer keys with a kid", async () => {
    const key = await makeKey("authority-mandates-2027-01");
    expect(parsePinnedJwks(JSON.stringify({ keys: [key.publicJwk] }))?.keys).toHaveLength(1);
    expect(parsePinnedJwks(undefined)).toBeUndefined();
    expect(parsePinnedJwks("not json")).toBeUndefined();
    expect(parsePinnedJwks(JSON.stringify({ keys: [] }))).toBeUndefined();
    expect(parsePinnedJwks(JSON.stringify({ keys: [{ ...key.publicJwk, d: "secret-looking" }] }))).toBeUndefined();
    expect(parsePinnedJwks(JSON.stringify({ keys: [{ ...key.publicJwk, kty: "oct" }] }))).toBeUndefined();
    expect(parsePinnedJwks(JSON.stringify({ keys: [{ ...key.publicJwk, kid: undefined }] }))).toBeUndefined();
  });
});

describe("peer surface (storefront Q&A only)", () => {
  it("has no actions, calls no further peers and passes no private context", () => {
    expect(PEER_SURFACE.mode).toBe("qa_only");
    expect(PEER_SURFACE.actions).toEqual([]);
    expect(PEER_SURFACE.calls_further_peers).toBe(false);
    expect(Object.isFrozen(PEER_SURFACE)).toBe(true);
    for (const config of Object.values(CONFIGS)) {
      const context = peerAnswerContext(config);
      expect(context.private_context).toBe("none");
      expect(context.catalogue.synthetic).toBe(true);
    }
  });

  it("its read endpoints answer GET only; no write is reachable through them", async () => {
    const h = await harness("b");
    for (const path of PEER_SURFACE.read_endpoints) {
      expect((await h.fetch(path)).status, path).toBe(200);
      for (const method of ["POST", "PUT", "DELETE"]) expect((await h.fetch(path, { method, body: "{}" })).status, `${method} ${path}`).toBe(405);
    }
    const catalogue = (await (await h.fetch("/api/catalogue")).json()) as { items: { unit_amount: { amount_minor: number } }[] };
    expect(catalogue.items.every((i) => Number.isSafeInteger(i.unit_amount.amount_minor))).toBe(true);
    expect((await h.fetch("/nothing-here")).status).toBe(404);
  });
});

describe("sim-acquirer client", () => {
  it("reads results strictly: anything unexpected is unknown, never approved", () => {
    expect(parseAuthorizeResult(200, { status: "approved", authorization_ref: "iauth_SYNTHETIC_0001" })).toEqual({ status: "approved", authorization_ref: "iauth_SYNTHETIC_0001" });
    expect(parseAuthorizeResult(500, { status: "approved", authorization_ref: "iauth_SYNTHETIC_0001" }).status).toBe("unknown");
    expect(parseAuthorizeResult(200, { status: "approved" }).status).toBe("unknown");
    expect(parseAuthorizeResult(200, { status: "approved", authorization_ref: "bad ref" }).status).toBe("unknown");
    expect(parseAuthorizeResult(402, { status: "declined", reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH" })).toEqual({ status: "declined", reason_code: "WEBHOOK_DECLINE_AMOUNT_MISMATCH" });
    expect(parseAuthorizeResult(200, null).status).toBe("unknown");
  });

  it("posts the authorize request over the service binding and turns failures into unknown", async () => {
    const request = golden("authorize-request/chairs-supplier-a.json") as never;
    const seen: { url: string; init: RequestInit }[] = [];
    const ok = new ServiceBindingSimAcquirer({ fetch: async (url, init) => (seen.push({ url, init: init! }), Response.json({ status: "approved", authorization_ref: "iauth_SYNTHETIC_0001" })) });
    expect((await ok.authorize(request)).status).toBe("approved");
    expect(seen[0]!.url).toBe("https://sim-acquirer/authorize");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual(request);
    expect(new Headers(seen[0]!.init.headers).get("idempotency-key")).toBe("d1e2f3a4-b5c6-4d7e-8f90-a1b2c3d4e5f6");
    const down = new ServiceBindingSimAcquirer({ fetch: async () => Promise.reject(new Error("boom")) });
    expect((await down.authorize(request)).status).toBe("unknown");
    const garbage = new ServiceBindingSimAcquirer({ fetch: async () => new Response("<html>") });
    expect((await garbage.authorize(request)).status).toBe("unknown");
  });
});

describe("session store", () => {
  const record = (version: number): SessionRecord => ({ checkout: { id: "chk_store_0001" } as SessionRecord["checkout"], version });

  it("creates once and compare-and-sets one version at a time", async () => {
    const store = new KvSessionStore(new MemoryKv());
    expect(await store.create(record(1))).toBe(true);
    expect(await store.create(record(1))).toBe(false);
    expect(await store.compareAndSet(1, record(2))).toBe(true);
    expect(await store.compareAndSet(1, record(2))).toBe(false);
    expect(await store.compareAndSet(2, record(4))).toBe(false);
    expect((await store.get("chk_store_0001"))?.version).toBe(2);
  });

  it("claims an idempotency key once; replays, conflicts and in-flight are told apart", async () => {
    const store = new KvSessionStore(new MemoryKv());
    expect(await store.claim("create", "k1", "h1")).toEqual({ state: "new" });
    expect(await store.claim("create", "k1", "h1")).toEqual({ state: "in_flight" });
    expect(await store.claim("create", "k1", "h2")).toEqual({ state: "conflict" });
    await store.finish("create", "k1", { status: 201, body: { ok: true } });
    expect(await store.claim("create", "k1", "h1")).toEqual({ state: "replay", response: { status: 201, body: { ok: true } } });
    expect(await store.claim("complete:x", "k1", "h1")).toEqual({ state: "new" });
    await store.release("complete:x", "k1");
    expect(await store.claim("complete:x", "k1", "h9")).toEqual({ state: "new" });
  });
});

describe("random IDs", () => {
  it("match the contracts id pattern and do not repeat", () => {
    const ids = new Set(Array.from({ length: 200 }, () => randomId("chk")));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^chk_[A-Za-z0-9_-]{20}$/);
  });
});
