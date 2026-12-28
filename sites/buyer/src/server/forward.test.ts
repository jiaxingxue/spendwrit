// Same-origin Pages Functions (DECISIONS S3). No route can receive a visitor key: there is
// no /llm/byok (design §2.1), and the forwarder drops credential headers.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DROPPED_HEADERS, FORWARDED_HEADERS, SLACK_INTERACTIONS, STRIPE_WEBHOOK, forward, scrubbed } from "./forward";

const FUNCTIONS = resolve(import.meta.dirname, "../../functions");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

describe("Pages Functions", () => {
  it("routes only /api/*, /mcp, /llm/default/*, the QuickBooks connection and the two public key files; never a BYOK proxy", () => {
    const files = walk(FUNCTIONS).map((f) => f.slice(FUNCTIONS.length).split("\\").join("/")).sort();
    // A file is a route only if it exports an onRequest handler; lib/ holds helpers.
    const routes = files.filter((f) => /export const onRequest/.test(readFileSync(join(FUNCTIONS, f), "utf8")));
    expect(routes).toEqual(["/.well-known/http-message-signatures-directory.ts", "/.well-known/jwks.json.ts", "/admin/qbo/[[path]].ts", "/api/[[path]].ts", "/llm/default/[[path]].ts", "/mcp.ts"]);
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

  it("cf-connecting-ip reaches the authority on POST /api/session and POST /mcp (the counter key for their rate limits)", async () => {
    for (const path of ["/api/session", "/mcp"]) {
      const fetch = vi.fn<(r: Request) => Promise<Response>>(async () => new Response("{}"));
      const headers = { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json", "x-forwarded-for": "198.51.100.9", "x-real-ip": "198.51.100.9", "true-client-ip": "198.51.100.9" };
      await forward({ request: new Request(`https://buyer.test${path}`, { method: "POST", headers, body: "{}" }), env: { AUTHORITY: { fetch } } });
      const sent = fetch.mock.calls[0]![0];
      expect(sent.headers.get("cf-connecting-ip"), path).toBe("203.0.113.7");
      // Only Cloudflare's own header: client-settable address headers are still dropped.
      for (const h of ["x-forwarded-for", "x-real-ip", "true-client-ip"]) expect(sent.headers.get(h), `${path} ${h}`).toBeNull();
    }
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

  it("MCP 2026-07-28 Streamable HTTP: Origin, MCP-Protocol-Version, Mcp-Method, Mcp-Name and Mcp-Param-* reach the authority", async () => {
    const headers = {
      origin: "https://buyer.test", accept: "application/json, text/event-stream", "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "website_create_requisition",
      "Mcp-Param-Region": "us-west1", "mcp-param-greeting": "=?base64?SGVsbG8sIOS4lueVjA==?=", "mcp-param-": "empty name", "mcp-paramx": "no", authorization: "Bearer sk-test-VISITOR-KEY-DO-NOT-SEND",
    };
    const sent = await scrubbed(new Request("https://buyer.test/mcp", { method: "POST", headers, body: "{}" }));
    expect(sent.headers.get("origin")).toBe("https://buyer.test");
    expect(sent.headers.get("mcp-protocol-version")).toBe("2026-07-28");
    expect(sent.headers.get("mcp-method")).toBe("tools/call");
    expect(sent.headers.get("mcp-name")).toBe("website_create_requisition");
    expect(sent.headers.get("mcp-param-region")).toBe("us-west1");
    expect(sent.headers.get("mcp-param-greeting")).toBe("=?base64?SGVsbG8sIOS4lueVjA==?=");
    expect(sent.headers.get("mcp-param-")).toBeNull();
    expect(sent.headers.get("mcp-paramx")).toBeNull();
    expect(sent.headers.get("authorization")).toBeNull();
  });

  it("the Stripe webhook route does not forward a cookie; other routes still do", async () => {
    const stripe = await scrubbed(new Request(`https://buyer.test${STRIPE_WEBHOOK.path}`, { method: "POST", headers: { cookie: "s=1", "stripe-signature": "t=1,v1=00" }, body: "{}" }));
    expect(stripe.headers.get("cookie")).toBeNull();
    expect(stripe.headers.get("stripe-signature")).toBe("t=1,v1=00");
    const api = await scrubbed(new Request("https://buyer.test/api/requisitions", { method: "POST", headers: { cookie: "s=1" }, body: "{}" }));
    expect(api.headers.get("cookie")).toBe("s=1");
  });

  it("Slack's signature, timestamp and raw body reach the authority on its own route only, without a cookie", async () => {
    const headers = { "x-slack-signature": `v0=${"ab".repeat(32)}`, "x-slack-request-timestamp": "1799773200", "content-type": "application/x-www-form-urlencoded", cookie: "s=1", authorization: "Bearer sk-test-VISITOR-KEY-DO-NOT-SEND" };
    const body = "payload=%7B%22type%22%3A+%22block_actions%22%7D&x=%C3";
    const send = (method: string, path: string) => scrubbed(new Request(`https://buyer.test${path}`, { method, headers, ...(method === "POST" ? { body } : {}) }));
    const sent = await send("POST", SLACK_INTERACTIONS.path);
    expect(await sent.text()).toBe(body);
    expect(Object.fromEntries(sent.headers)).toEqual({ "x-slack-signature": headers["x-slack-signature"], "x-slack-request-timestamp": "1799773200", "content-type": "application/x-www-form-urlencoded" });
    for (const [method, path] of [["POST", "/api/requisitions"], ["GET", SLACK_INTERACTIONS.path], ["POST", `${SLACK_INTERACTIONS.path}/x`], ["POST", STRIPE_WEBHOOK.path], ["POST", "/mcp"]] as const) {
      const other = await send(method, path);
      expect([other.headers.get("x-slack-signature"), other.headers.get("x-slack-request-timestamp")], `${method} ${path}`).toEqual([null, null]);
    }
    expect((await scrubbed(new Request(`https://buyer.test${SLACK_INTERACTIONS.path}`, { method: "POST", headers: { "stripe-signature": "t=1" }, body }))).headers.get("stripe-signature")).toBeNull();
  });
});
