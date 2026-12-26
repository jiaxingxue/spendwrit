// Self-test: every conformance check passes on a conforming fixture site and reports
// problems on a broken one, so the per-origin suite is not vacuous before sites exist.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { headersFor, parseHeaders, resolveOrigin, serveStatic, SKIP_REASON } from "../support/origins";
import * as c from "../support/checks";
import expected from "./fixtures/expected.json" with { type: "json" };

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

describe("conformance checks catch failures (self-test against fixtures)", () => {
  for (const [name, check] of c.CHECKS.filter(([, , o]) => o !== "supplier-b")) {
    it(`${name}: passes on the conforming fixture and fails on the broken one`, async () => {
      expect(await check(sites.good)).toEqual([]);
      expect((await check(sites.broken)).length).toBeGreaterThan(0);
    });
  }
  it("design §3 BYOK row: foreign-router check rejects a same-origin or configured SpendWrit router and accepts a third-party one", () => {
    expect(c.checkForeignRouter(sites.good, {})).not.toEqual([]);
    expect(c.checkForeignRouter(sites.broken, {})).toEqual([]);
    expect(c.checkForeignRouter(sites.broken, { SPENDWRIT_SUPPLIER_B_URL: "https://api.openrouter.example" })).not.toEqual([]);
    expect(c.checkForeignRouter({ ...sites.broken, m: { llm_router: { base_url: "https://spendwrit-x.evil.example/v1" } } }, {})).toEqual([]);
  });
  it("design §3 Peers row, P-WS7-1: allowed_peers may add the buyer's own origin once, and nothing else (deployed: exactly the origin under test)", () => {
    const PROD = "https://spendwrit-buyer.pages.dev";
    const PREVIEW = "https://pr-16.spendwrit-pv-buyer.pages.dev";
    const base = sites.good.m.allowed_peers as string[];
    expect(base).toContain(PROD);
    const suppliers = base.filter((x) => x !== PROD);
    const peers = (extra: string[], env: NodeJS.ProcessEnv = {}, url = sites.good.base) =>
      c.checkBuyerRouterAndPeers({ ...sites.good, base: url, m: { ...sites.good.m, allowed_peers: [...suppliers, ...extra] } }, env);
    const unexpected = (p: string[]) => p.filter((x) => x.startsWith("allowed_peers has unexpected"));
    // Loopback (local dev, sites.good.base is 127.0.0.1): own origin accepted as production, the
    // site under test, or the configured preview origin.
    const lacks = (p: string[]) => p.filter((x) => x.startsWith("allowed_peers lacks the site's own origin"));
    expect(lacks(peers([]))).toHaveLength(1);
    expect(peers([PROD])).toEqual([]);
    expect(peers([new URL(sites.good.base).origin])).toEqual([]);
    expect(peers([PREVIEW], { SPENDWRIT_BUYER_URL: `${PREVIEW}/` }, `${PREVIEW}/`)).toEqual([]);
    // Any other extra origin refused, including another SpendWrit origin or an unconfigured preview.
    for (const other of ["https://evil.example", "https://spendwrit-sim-acquirer.pages.dev", PREVIEW, "https://pr-17.spendwrit-pv-buyer.pages.dev"]) {
      expect(unexpected(peers([other])), other).toEqual([`allowed_peers has unexpected ${other}`]);
    }
    // Two extras refused: own + another, own twice, or production + preview together.
    expect(unexpected(peers([PROD, "https://evil.example"]))).toEqual(["allowed_peers has unexpected https://evil.example"]);
    expect(unexpected(peers([PROD, PROD]))).toEqual([`allowed_peers has unexpected ${PROD}`]);
    expect(unexpected(peers([PROD, PREVIEW], { SPENDWRIT_BUYER_URL: PREVIEW }, `${PREVIEW}/`))).toHaveLength(1);
    // Deployed (non-loopback) sites: the one extra entry must be exactly the site's own origin.
    const PV = `${PREVIEW}/`;
    const PRODURL = `${PROD}/`;
    const pvEnv = { SPENDWRIT_BUYER_URL: PV };
    expect(peers([PREVIEW], pvEnv, PV)).toEqual([]);
    expect(peers([PREVIEW], {}, PV)).toEqual([]);
    expect(unexpected(peers([PROD], pvEnv, PV))).toEqual([`allowed_peers has unexpected ${PROD}`]);
    expect(unexpected(peers([PROD], {}, PV))).toEqual([`allowed_peers has unexpected ${PROD}`]);
    expect(peers([PROD], {}, PRODURL)).toEqual([]);
    expect(peers([PROD], { SPENDWRIT_BUYER_URL: PRODURL }, PRODURL)).toEqual([]);
    // A deployed site with no own-origin entry fails (exactly once, not at most once).
    expect(peers([], {}, PRODURL)).toEqual([`allowed_peers lacks the site's own origin ${PROD}`]);
    expect(peers([], pvEnv, PV)).toEqual([`allowed_peers lacks the site's own origin ${PREVIEW}`]);
    expect(peers([], {}, PV)).toEqual([`allowed_peers lacks the site's own origin ${PREVIEW}`]);
    // Production listed on a preview is unexpected and does not count as the preview's own entry.
    expect(peers([PROD], {}, PV)).toEqual([`allowed_peers has unexpected ${PROD}`, `allowed_peers lacks the site's own origin ${PREVIEW}`]);
    // Everything else stays refused on a deployed site: another preview, a configured preview on
    // production, other origins, two extras, and look-alikes.
    expect(unexpected(peers(["https://pr-17.spendwrit-pv-buyer.pages.dev"], pvEnv, PV))).toEqual(["allowed_peers has unexpected https://pr-17.spendwrit-pv-buyer.pages.dev"]);
    expect(unexpected(peers([PREVIEW], pvEnv, PRODURL))).toEqual([`allowed_peers has unexpected ${PREVIEW}`]);
    for (const other of ["https://evil.example", "https://spendwrit-sim-acquirer.pages.dev"]) {
      expect(unexpected(peers([other], pvEnv, PV)), other).toEqual([`allowed_peers has unexpected ${other}`]);
      expect(unexpected(peers([other], {}, PRODURL)), other).toEqual([`allowed_peers has unexpected ${other}`]);
    }
    expect(unexpected(peers([PREVIEW, PREVIEW], pvEnv, PV))).toEqual([`allowed_peers has unexpected ${PREVIEW}`]);
    expect(unexpected(peers([PROD, PROD], {}, PRODURL))).toEqual([`allowed_peers has unexpected ${PROD}`]);
    for (const look of [`${PREVIEW}.`, `${PREVIEW}:8443`, "http://pr-16.spendwrit-pv-buyer.pages.dev", "https://PR-16.spendwrit-pv-buyer.pages.dev"]) {
      expect(unexpected(peers([look], pvEnv, PV)), look).toEqual([`allowed_peers has unexpected ${look}`]);
    }
    // Look-alike origins refused (exact match only).
    for (const look of ["https://spendwrit-buyer.pages.dev.", "https://spendwrit-buyer.pages.dev:8443", "http://spendwrit-buyer.pages.dev",
      "https://spendwrit-buyer.pages.dev/", "https://SPENDWRIT-BUYER.pages.dev", "https://spendwrit-buyer.pages.dev.evil.example"]) {
      expect(unexpected(peers([look])), look).toEqual([`allowed_peers has unexpected ${look}`]);
    }
  });
  it("§2, §2.2, §3.1 network rules name each broken rule; agent order is not a spec rule", () => {
    const p = c.checkNetworks(sites.broken).join("\n");
    for (const s of expected.brokenNetworkRules) expect(p).toContain(s);
    expect(p).not.toContain("first agent");
    const reordered = { tools: [{ name: "b", function: { description: "d", parameters: {} }, instructions: "i" }, { name: "a", function: { description: "d", parameters: {} }, instructions: "i", tools: ["b"] }] };
    expect(c.networkProblems(reordered, "a", [])).toEqual([]);
  });
  it("§3.3 links.json accepts any concrete http(s) peer URL; design §2.2 scans descriptions too", () => {
    const links = (v: string) => c.checkLinks({ ...sites.good, links: { ...sites.good.links, json: { version: 1, networks: { spendwrit_buyer: { p: v } } } } });
    for (const ok of ["https://x.example/supplier-a", "https://x.example/n.v2", "http://127.0.0.1:8788/n"]) expect(links(ok)).toEqual([]);
    for (const bad of ["http://x.example/n", "/relative/n", "ftp://x.example/n"]) expect(links(bad)).not.toEqual([]);
    expect(c.checkInstructions(sites.broken).join("\n")).toContain(".function.description");
  });
});
