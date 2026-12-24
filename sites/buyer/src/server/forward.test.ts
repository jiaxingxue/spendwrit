// Same-origin Pages Functions (DECISIONS S3). No route can receive a visitor key: there is
// no /llm/byok (design §2.1), and the forwarder drops credential headers.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DROPPED_HEADERS, FORWARDED_HEADERS, STRIPE_WEBHOOK, forward, scrubbed } from "./forward";

const FUNCTIONS = resolve(import.meta.dirname, "../../functions");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

describe("Pages Functions", () => {
  it("routes only /api/*, /mcp and /llm/default/*; never a BYOK proxy", () => {
    const files = walk(FUNCTIONS).map((f) => f.slice(FUNCTIONS.length).split("\\").join("/")).sort();
    // A file is a route only if it exports an onRequest handler; lib/ holds helpers.
    const routes = files.filter((f) => /export const onRequest/.test(readFileSync(join(FUNCTIONS, f), "utf8")));
    expect(routes).toEqual(["/api/[[path]].ts", "/llm/default/[[path]].ts", "/mcp.ts"]);
    expect(files.filter((f) => !routes.includes(f)).every((f) => f.startsWith("/llm/lib/"))).toBe(true);
    expect(files.some((f) => /byok/i.test(f))).toBe(false);
    expect(existsSync(join(FUNCTIONS, "llm/byok"))).toBe(false);
  });

  it("without the AUTHORITY binding answers 503 problem+json and records nothing", async () => {
    const res = await forward({ request: new Request("https://buyer.test/api/requisitions", { method: "POST", body: "{}" }), env: {} });
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("forwards to the binding with every credential header dropped", async () => {
    const headers: Record<string, string> = { "idempotency-key": "k", "content-type": "application/json" };
    for (const h of DROPPED_HEADERS) headers[h] = "sk-test-VISITOR-KEY-DO-NOT-SEND";
    const fetch = vi.fn(async (r: Request) => new Response(r.headers.get("idempotency-key")));
    const res = await forward({ request: new Request("https://buyer.test/api/requisitions", { method: "POST", headers, body: "{}" }), env: { AUTHORITY: { fetch } } });
    expect(await res.text()).toBe("k");
    const sent = fetch.mock.calls[0]![0];
    for (const h of DROPPED_HEADERS) expect(sent.headers.get(h)).toBeNull();
    expect(sent.method).toBe("POST");
    expect(await (await scrubbed(new Request("https://buyer.test/mcp", { method: "POST", body: "x" }))).text()).toBe("x");
  });

  it("forwards only the explicit header allowlist", async () => {
    const headers: Record<string, string> = { "x-forwarded-host": "evil.test", "x-custom": "1", "stripe-signature": "t=1,v1=00", "stripe-version": "2026-12-16.endive" };
    for (const h of FORWARDED_HEADERS) headers[h] = `v-${h}`;
    const sent = await scrubbed(new Request("https://buyer.test/api/requisitions", { method: "POST", headers, body: "{}" }));
    expect([...sent.headers.keys()].sort()).toEqual([...FORWARDED_HEADERS].sort());
    for (const h of FORWARDED_HEADERS) expect(sent.headers.get(h)).toBe(`v-${h}`);
  });

  it("Stripe webhook (WS5): Stripe-Signature, Stripe-Version and the raw body pass byte for byte, and Stripe-Version comes back", async () => {
    // Synthetic event bytes: odd spacing, key order, a non-ASCII byte and a trailing newline that
    // any JSON re-serialisation would change, so the signed bytes must arrive untouched.
    const raw = new Uint8Array([...new TextEncoder().encode('{ "type":"issuing_authorization.request",  "data":{"object":{"id":"iauth_synthetic","merchant_data":{"name":"Supplier A (synthetic) \u00e9"}}}}\n'), 0xc3, 0xa9]);
    const signature = `t=1799773200,v1=${"ab".repeat(32)},v0=${"cd".repeat(32)}`; // synthetic, not a real HMAC
    const seen: { headers: Headers; bytes: Uint8Array; method: string; url: string }[] = [];
    const fetch = vi.fn(async (r: Request) => {
      seen.push({ headers: r.headers, bytes: new Uint8Array(await r.arrayBuffer()), method: r.method, url: r.url });
      return new Response('{"approved":false}', { status: 200, headers: { "content-type": "application/json", "stripe-version": "2026-12-16.endive" } });
    });
    const request = new Request(`https://buyer.test${STRIPE_WEBHOOK.path}`, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json; charset=utf-8", "stripe-signature": signature, "stripe-version": "2026-12-16.endive", "user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)", authorization: "Bearer sk-test-VISITOR-KEY-DO-NOT-SEND" },
    });
    const res = await forward({ request, env: { AUTHORITY: { fetch } } });
    expect(seen).toHaveLength(1);
    const [got] = seen;
    expect(got!.method).toBe("POST");
    expect(got!.url).toBe(`https://buyer.test${STRIPE_WEBHOOK.path}`);
    expect(got!.headers.get("stripe-signature")).toBe(signature);
    expect(got!.headers.get("stripe-version")).toBe("2026-12-16.endive");
    expect(got!.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(got!.headers.get("authorization")).toBeNull();
    expect(Buffer.from(got!.bytes).equals(Buffer.from(raw))).toBe(true);
    expect(res.headers.get("stripe-version")).toBe("2026-12-16.endive");
    expect(await res.json()).toEqual({ approved: false });
  });

  it("Stripe headers are passed only on POST /api/stripe/issuing-authorization", async () => {
    const headers = { "stripe-signature": "t=1,v1=00", "stripe-version": "2026-12-16.endive" };
    for (const [method, path] of [["POST", "/api/requisitions"], ["GET", STRIPE_WEBHOOK.path], ["POST", `${STRIPE_WEBHOOK.path}/x`], ["POST", "/mcp"]] as const) {
      const sent = await scrubbed(new Request(`https://buyer.test${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) }));
      expect(sent.headers.get("stripe-signature"), `${method} ${path}`).toBeNull();
      expect(sent.headers.get("stripe-version"), `${method} ${path}`).toBeNull();
    }
  });
});
