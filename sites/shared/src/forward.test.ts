// Pages Functions of the four other origins (sites/shared/forward.ts; DECISIONS S3). They
// forward a fixed list of routes to the Supplier Kit or the receipts service, answer 503 until
// the binding exists, and no route can receive a visitor key: there is no /llm route, and
// credential headers are dropped before forwarding.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { route } from "../../../services/supplier-kit/src/router";
import { CHAIRS_SKU, golden, harness, T, type Harness } from "../../../services/supplier-kit/src/test-support";
import { DROPPED_HEADERS, scrubbed } from "../../buyer/src/server/forward";
import { SUPPLIER, SUPPLIER_FORWARDED_HEADERS, supplierForward, verifierForward } from "../forward";

const SITES = resolve(import.meta.dirname, "../..");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const routes = (site: string) => walk(join(SITES, site, "functions")).map((f) => f.slice(join(SITES, site, "functions").length).split("\\").join("/")).sort();
const req = (path: string, init: RequestInit = {}) => new Request(`https://origin.test${path}`, init);
const binding = () => vi.fn(async (r: Request) => new Response(JSON.stringify({ path: new URL(r.url).pathname, auth: r.headers.get("authorization") })));

describe("Pages Functions routes", () => {
  it.each(["supplier-a", "supplier-b", "supplier-c"])("%s: only /api/*, /ucp/*, /.well-known/ucp, the signed AgentFacts and the public key file, each to the Supplier Kit", async (site) => {
    // The key file has rules of its own: keys.test.ts.
    expect(routes(site)).toEqual(["/.well-known/agentfacts.json.ts", "/.well-known/jwks.json.ts", "/.well-known/ucp.ts", "/api/[[path]].ts", "/ucp/[[path]].ts"]);
    for (const r of routes(site).filter((r) => r !== "/.well-known/jwks.json.ts")) {
      const mod = await import(join(SITES, site, "functions", r));
      const fetch = binding();
      const res = await mod.onRequest({ request: req("/api/catalogue"), env: { SUPPLIER_KIT: { fetch } } });
      expect(res.status).toBe(200);
      expect(fetch).toHaveBeenCalledOnce();
    }
  });

  it("verifier: only GET /api/receipts/*, to the receipts service", async () => {
    expect(routes("verifier")).toEqual(["/api/receipts/[[path]].ts"]);
    const mod = await import(join(SITES, "verifier/functions/api/receipts/[[path]].ts"));
    const fetch = binding();
    expect((await mod.onRequest({ request: req("/api/receipts/chain"), env: { RECEIPTS: { fetch } } })).status).toBe(200);
  });

  it("no origin has an /llm route (no BYOK proxy, no default model here)", () => {
    for (const site of ["supplier-a", "supplier-b", "supplier-c", "verifier"]) expect(routes(site).some((r) => /llm/i.test(r))).toBe(false);
  });
});

describe("supplier forwarding", () => {
  it("answers 503 problem+json without the SUPPLIER_KIT binding, with no CORS header", async () => {
    for (const [path, method] of [["/api/catalogue", "GET"], ["/api/quotes", "POST"], ["/.well-known/ucp", "GET"], ["/ucp/v1/checkout-sessions/cs_1/complete", "POST"]] as const) {
      const res = await supplierForward({ request: req(path, { method, ...(method === "POST" ? { body: "{}" } : {}) }), env: {} });
      expect(res.status, path).toBe(503);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect((await res.json()).title).toBe("Supplier Kit not connected yet");
    }
  });

  it("forwards only the Supplier Kit's routes and methods; anything else never reaches it", async () => {
    const fetch = binding();
    const env = { SUPPLIER_KIT: { fetch } };
    for (const [path, method, status] of [
      ["/api/catalogue", "POST", 405], ["/api/supplier", "DELETE", 405], ["/api/quotes", "GET", 405], ["/api/quotes/counter", "GET", 405], ["/api/quotes/other", "POST", 404],
      ["/ucp/v1/checkout-sessions/cs_1", "DELETE", 405], ["/api/admin", "GET", 404], ["/api/llm/chat/completions", "POST", 404],
      ["/ucp/v1/checkout-sessions/cs_1/refund", "POST", 404], ["/.well-known/ucp/x", "GET", 404],
    ] as const) {
      const res = await supplierForward({ request: req(path, { method, ...(method === "POST" ? { body: "{}" } : {}) }), env });
      expect(res.status, `${method} ${path}`).toBe(status);
    }
    expect(fetch).not.toHaveBeenCalled();
    for (const [path, method] of [["/api/catalogue", "GET"], ["/api/supplier", "GET"], ["/api/quotes", "POST"], ["/api/quotes/counter", "POST"], ["/api/payout-details", "POST"], ["/ucp/v1/checkout-sessions", "POST"],
      ["/ucp/v1/checkout-sessions/cs_1", "GET"], ["/ucp/v1/checkout-sessions/cs_1/complete", "POST"], ["/ucp/v1/checkout-sessions/cs_1", "PUT"], ["/ucp/v1/checkout-sessions/cs_1/cancel", "POST"], ["/.well-known/ucp", "GET"]] as const) {
      expect((await supplierForward({ request: req(path, { method, ...(method !== "GET" ? { body: "{}" } : {}) }), env })).status, `${method} ${path}`).toBe(200);
    }
  });

  it("drops every credential header before forwarding (no visitor key reaches the Supplier Kit)", async () => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const h of DROPPED_HEADERS) headers[h] = "sk-test-VISITOR-KEY-DO-NOT-SEND";
    const fetch = vi.fn(async (r: Request) => new Response(await r.text()));
    const res = await supplierForward({ request: req("/api/quotes", { method: "POST", headers, body: '{"x":1}' }), env: { SUPPLIER_KIT: { fetch } } });
    expect(await res.text()).toBe('{"x":1}');
    const sent = fetch.mock.calls[0]![0];
    for (const h of DROPPED_HEADERS) expect(sent.headers.get(h)).toBeNull();
  });

  it("never passes the visitor address (cf-connecting-ip) to a supplier: it is only on the authority's allowlist", async () => {
    expect(SUPPLIER_FORWARDED_HEADERS).not.toContain("cf-connecting-ip");
    for (const [path, method] of [["/api/catalogue", "GET"], ["/api/quotes", "POST"], ["/ucp/v1/checkout-sessions", "POST"], ["/.well-known/ucp", "GET"]] as const) {
      const fetch = vi.fn<(r: Request) => Promise<Response>>(async () => new Response("ok"));
      await supplierForward({ request: req(path, { method, headers: { "cf-connecting-ip": "203.0.113.7" }, ...(method === "POST" ? { body: "{}" } : {}) }), env: { SUPPLIER_KIT: { fetch } } });
      expect(fetch.mock.calls[0]![0].headers.get("cf-connecting-ip"), `${method} ${path}`).toBeNull();
    }
  });
});

describe("forwarded request (scrub is awaited)", () => {
  it.each([
    ["supplier", supplierForward, "SUPPLIER_KIT", "/api/quotes"],
    ["verifier", verifierForward, "RECEIPTS", "/api/receipts/chain"],
  ] as const)("%s: the Worker gets a Request, not a Promise, with credential headers already dropped", async (_name, handler, key, path) => {
    const seen: unknown[] = [];
    const fetch = async (r: Request) => {
      seen.push(r);
      return new Response("ok");
    };
    const method = path === "/api/quotes" ? "POST" : "GET";
    const headers = { "content-type": "application/json", authorization: "Bearer sk-test-VISITOR", cookie: "s=1" };
    const res = await handler({ request: req(path, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) }), env: { [key]: { fetch } } });
    expect(res.status).toBe(200);
    const sent = seen[0];
    expect(sent).toBeInstanceOf(Request);
    expect(typeof (sent as { then?: unknown }).then).toBe("undefined");
    expect((sent as Request).headers.get("authorization")).toBeNull();
    expect((sent as Request).headers.get("content-type")).toBe("application/json");
  });
});

/** The golden quote request body for Supplier A (synthetic). */
const quoteBody = () => JSON.stringify(golden<{ body: unknown }>("quote-request/chairs-supplier-a.json").body);
const checkoutBody = JSON.stringify({ line_items: [{ item: { id: CHAIRS_SKU.a }, quantity: 1 }] });
/** The Supplier Kit's real router (real RFC 9421 Web Bot Auth admission, synthetic Ed25519 key and directory) as the binding. */
const kitBinding = (h: Harness) => ({ fetch: vi.fn((r: Request) => route(h.deps, r)) });

describe("supplier forwarding into the real admission check (RFC 9421, Web Bot Auth)", () => {
  it("has its own allowlist: the Supplier Kit's signature and UCP headers, no credential, cookie or MCP header", () => {
    for (const h of ["signature", "signature-input", "signature-agent", "content-digest", "ucp-agent", "request-id", "idempotency-key", "content-type"]) expect(SUPPLIER_FORWARDED_HEADERS).toContain(h);
    for (const h of [...DROPPED_HEADERS, "cookie", "mcp-method", "mcp-session-id"]) expect(SUPPLIER_FORWARDED_HEADERS).not.toContain(h);
  });

  it("admits a signed quote request after forwarding, with credential headers and cookies dropped", async () => {
    const h = await harness("a", { admission: "", now: T.quoteIssued });
    const signed = await h.build("/api/quotes", { method: "POST", body: quoteBody(), sign: true, headers: { authorization: "Bearer sk-test-VISITOR", cookie: "s=1" } });
    const kit = kitBinding(h);
    const res = await supplierForward({ request: signed, env: { SUPPLIER_KIT: kit } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { payload?: unknown }).payload).toBeDefined();
    const sent = kit.fetch.mock.calls[0]![0];
    expect(sent.headers.get("authorization")).toBeNull();
    expect(sent.headers.get("cookie")).toBeNull();
  });

  it("admits a signed UCP 2026-08-25 checkout create after forwarding (signature covers idempotency-key)", async () => {
    const h = await harness("a", { admission: "" });
    const signed = await h.build("/ucp/v1/checkout-sessions", { method: "POST", body: checkoutBody, sign: true });
    const res = await supplierForward({ request: signed, env: { SUPPLIER_KIT: kitBinding(h) } });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("refuses a quote whose covered header was tampered with before forwarding", async () => {
    const h = await harness("a", { admission: "", now: T.quoteIssued });
    const signed = await h.build("/api/quotes", { method: "POST", body: quoteBody(), sign: true });
    const headers = new Headers(signed.headers);
    headers.set("signature-agent", `sig1="https://spendwrit-buyer-evil.pages.dev"`);
    const res = await supplierForward({ request: new Request(signed.url, { method: "POST", headers, body: quoteBody() }), env: { SUPPLIER_KIT: kitBinding(h) } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { reason_code: string }).reason_code).toBe("QUOTE_REQUEST_DENIED");
  });

  it("refuses a checkout whose signed idempotency-key was changed before forwarding", async () => {
    const h = await harness("a", { admission: "" });
    const signed = await h.build("/ucp/v1/checkout-sessions", { method: "POST", body: checkoutBody, sign: true });
    const headers = new Headers(signed.headers);
    headers.set("idempotency-key", crypto.randomUUID());
    const res = await supplierForward({ request: new Request(signed.url, { method: "POST", headers, body: checkoutBody }), env: { SUPPLIER_KIT: kitBinding(h) } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { messages: { code: string }[] }).messages[0]!.code).toBe("unauthorized");
  });

  it("would be refused with the Buyer Desk's /api allowlist (why the supplier routes have their own)", async () => {
    const h = await harness("a", { admission: "", now: T.quoteIssued });
    const signed = await h.build("/api/quotes", { method: "POST", body: quoteBody(), sign: true });
    const res = await supplierForward({ request: signed, env: { SUPPLIER_KIT: { fetch: async (r: Request) => route(h.deps, await scrubbed(r)) } } });
    expect(res.status).toBe(401);
    expect(SUPPLIER.scrub).not.toBe(scrubbed);
  });
});

describe("verifier forwarding", () => {
  it("is read-only: 503 without RECEIPTS, 405 for any write, 404 outside /api/receipts/", async () => {
    expect((await verifierForward({ request: req("/api/receipts/chain"), env: {} })).status).toBe(503);
    const fetch = binding();
    const env = { RECEIPTS: { fetch } };
    expect((await verifierForward({ request: req("/api/receipts/chain", { method: "POST", body: "{}" }), env })).status).toBe(405);
    expect((await verifierForward({ request: req("/api/requisitions"), env })).status).toBe(404);
    expect((await verifierForward({ request: req("/api/receipts/a/b"), env })).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    const res = await verifierForward({ request: req("/api/receipts/rcpt_0001", { headers: { authorization: "Bearer sk-test-VISITOR" } }), env });
    expect(await res.json()).toEqual({ path: "/api/receipts/rcpt_0001", auth: null });
    await verifierForward({ request: req("/api/receipts/chain?request_id=3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60"), env });
    expect(fetch.mock.lastCall![0].url).toBe("https://origin.test/api/receipts/chain?request_id=3f2b9c4e-6d1a-4e8b-9a7c-1b2d3e4f5a60");
  });
});
