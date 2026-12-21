// Same-origin Pages Functions (DECISIONS S3). No route can receive a visitor key: there is
// no /llm/byok (design §2.1), and the forwarder drops credential headers.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DROPPED_HEADERS, forward, scrubbed } from "./forward";

const FUNCTIONS = resolve(import.meta.dirname, "../../functions");
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

describe("Pages Functions", () => {
  it("routes only /api/* and /mcp; no /llm route yet and never a BYOK proxy", () => {
    const routes = walk(FUNCTIONS).map((f) => f.slice(FUNCTIONS.length).split("\\").join("/")).sort();
    expect(routes).toEqual(["/api/[[path]].ts", "/mcp.ts"]);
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
    expect(await scrubbed(new Request("https://buyer.test/mcp", { method: "POST", body: "x" })).text()).toBe("x");
  });
});
