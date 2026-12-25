// Pages Functions of the four other origins (sites/shared/forward.ts; DECISIONS S3). They
// forward a fixed list of routes to the Supplier Kit or the receipts service, answer 503 until
// the binding exists, and no route can receive a visitor key: there is no /llm route, and
// credential headers are dropped before forwarding.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DROPPED_HEADERS } from "../../buyer/src/server/forward";
import { supplierForward, verifierForward } from "../forward";

const SITES = resolve(import.meta.dirname, "../..");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const routes = (site: string) => walk(join(SITES, site, "functions")).map((f) => f.slice(join(SITES, site, "functions").length).split("\\").join("/")).sort();
const req = (path: string, init: RequestInit = {}) => new Request(`https://origin.test${path}`, init);
const binding = () => vi.fn(async (r: Request) => new Response(JSON.stringify({ path: new URL(r.url).pathname, auth: r.headers.get("authorization") })));

describe("Pages Functions routes", () => {
  it.each(["supplier-a", "supplier-b", "supplier-c"])("%s: only /api/*, /ucp/* and /.well-known/ucp, each to the Supplier Kit", async (site) => {
    expect(routes(site)).toEqual(["/.well-known/ucp.ts", "/api/[[path]].ts", "/ucp/[[path]].ts"]);
    for (const r of routes(site)) {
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
      ["/api/catalogue", "POST", 405], ["/api/supplier", "DELETE", 405], ["/api/quotes", "GET", 405],
      ["/ucp/v1/checkout-sessions/cs_1", "DELETE", 405], ["/api/admin", "GET", 404], ["/api/llm/chat/completions", "POST", 404],
      ["/ucp/v1/checkout-sessions/cs_1/refund", "POST", 404], ["/.well-known/ucp/x", "GET", 404],
    ] as const) {
      const res = await supplierForward({ request: req(path, { method, ...(method === "POST" ? { body: "{}" } : {}) }), env });
      expect(res.status, `${method} ${path}`).toBe(status);
    }
    expect(fetch).not.toHaveBeenCalled();
    for (const [path, method] of [["/api/catalogue", "GET"], ["/api/supplier", "GET"], ["/api/quotes", "POST"], ["/ucp/v1/checkout-sessions", "POST"],
      ["/ucp/v1/checkout-sessions/cs_1", "PUT"], ["/ucp/v1/checkout-sessions/cs_1/cancel", "POST"], ["/.well-known/ucp", "GET"]] as const) {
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
  });
});
