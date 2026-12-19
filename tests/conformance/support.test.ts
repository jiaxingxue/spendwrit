// Self-test: every conformance check passes on a conforming fixture site and reports
// problems on a broken one, so the per-origin suite is not vacuous before sites exist.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { headersFor, parseHeaders, resolveOrigin, serveStatic, SKIP_REASON } from "../support/origins";
import * as c from "../support/checks";

const FIX = join(import.meta.dirname, "fixtures");
const sites: Record<"good" | "broken", c.Site> = {} as never;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  for (const k of ["good", "broken"] as const) {
    const s = await serveStatic(join(FIX, k));
    closers.push(s.close);
    sites[k] = await c.loadSite("buyer", s.url, join(FIX, k));
  }
});
afterAll(() => Promise.all(closers.map((f) => f())));

describe("DECISIONS #5 origin gating (tests/support/origins.ts)", () => {
  const root = mkdtempSync(join(tmpdir(), "ws11-"));
  mkdirSync(join(root, "sites/supplier/a/public"), { recursive: true });
  mkdirSync(join(root, "sites/supplier-b"), { recursive: true });
  it("env URL wins, then sites/supplier/<x> or sites/supplier-<x>, else skipped with the reason", () => {
    expect(resolveOrigin("buyer", root, { SPENDWRIT_BUYER_URL: "https://b.example" })).toEqual({ origin: "buyer", mode: "url", url: "https://b.example/" });
    expect(resolveOrigin("supplier-a", root, { SPENDWRIT_SUPPLIER_A_URL: "https://a.example/" })).toMatchObject({ mode: "url" });
    expect(resolveOrigin("supplier-a", root, {})).toEqual({ origin: "supplier-a", mode: "local", dir: join(root, "sites/supplier/a/public") });
    expect(resolveOrigin("supplier-b", root, {})).toEqual({ origin: "supplier-b", mode: "local", dir: join(root, "sites/supplier-b") });
    expect(resolveOrigin("verifier", root, {})).toEqual({ origin: "verifier", mode: "absent", reason: SKIP_REASON });
  });
  it("_headers follows Cloudflare Pages syntax: splats, placeholders, merging and ! removal", () => {
    const rules = parseHeaders("/*\n  X-A: 1\n/:n.network.json\n  X-A: 2\n  X-B: b\n/api/*\n  ! X-A\n");
    expect(headersFor(rules, "/spendwrit_buyer.network.json")).toEqual({ "x-a": "1, 2", "x-b": "b" });
    expect(headersFor(rules, "/api/x")).toEqual({});
    expect(headersFor(rules, "/dir/x.network.json")).toEqual({ "x-a": "1" });
  });
});

const sync = (f: (s: c.Site) => string[]) => async (s: c.Site) => f(s);
const CHECKS: [string, (s: c.Site) => Promise<string[]>][] = [
  ["§3.3 manifest", sync(c.checkManifest)],
  ["design §3 no actions.json", c.checkNoActionsJson],
  ["§2/§2.2 network data model", sync(c.checkNetworks)],
  ["§3.3 links.json", sync(c.checkLinks)],
  ["design §2.2 names", sync(c.checkNames)],
  ["design §3 bridge page", c.checkBridge],
  ["§3.3/§3.4 CORS", c.checkCors],
  ["§4 CSP", c.checkCsp],
  ["design §2.2 instructions", sync(c.checkInstructions)],
  ["design §2.2 buyer network", sync(c.checkBuyerNetwork)],
  ["design §3 buyer actions = contract", sync(c.checkBuyerActions)],
  ["design §3 buyer router and peers", sync((s) => c.checkBuyerRouterAndPeers(s, {}))],
];

describe("conformance checks catch failures (self-test against fixtures)", () => {
  for (const [name, check] of CHECKS) {
    it(`${name}: passes on the conforming fixture and fails on the broken one`, async () => {
      expect(await check(sites.good)).toEqual([]);
      expect((await check(sites.broken)).length).toBeGreaterThan(0);
    });
  }
  it("design §3 BYOK row: foreign-router check rejects a same-origin router and accepts a third-party one", () => {
    expect(c.checkForeignRouter(sites.good)).not.toEqual([]);
    expect(c.checkForeignRouter(sites.broken)).toEqual([]);
  });
  it("§2, §2.2, §3.1 network rules name each broken rule", () => {
    const p = c.checkNetworks(sites.broken).join("\n");
    for (const s of ["first agent is helper", "duplicate name helper", "coded (class) tool", "unknown tool \"missing_agent\"",
      "website_not_an_action", "no function.parameters", "unresolved substitution", "is an include", "toolbox entry"]) expect(p).toContain(s);
  });
});
