// The published network is built from network/spendwrit_buyer.hocon by scripts/build.mjs
// with the pinned runtime's parser and validator (design §2.1, §2.2; spec §2, §3.1).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import contract from "../../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const SITE = resolve(import.meta.dirname, "..");
const build = (): Promise<Any> => import(new URL("../scripts/build.mjs", import.meta.url).href);
const manifest = JSON.parse(readFileSync(join(SITE, "public/agent-manifest.json"), "utf8"));
const published = JSON.parse(readFileSync(join(SITE, "public/spendwrit_buyer.network.json"), "utf8"));

describe("spendwrit_buyer network build", () => {
  it("the committed network JSON is exactly the build of the HOCON source and passes every check", () => {
    const out = execFileSync(process.execPath, [join(SITE, "scripts/build.mjs"), "--check"], { encoding: "utf8" });
    expect(out).toMatch(/^ok:/);
  });

  it("finds no problem in the published network", async () => {
    expect(await (await build()).networkProblems(published, manifest, contract)).toEqual([]);
  });

  it("rejects a duplicate agent name (runtime validator with the SpendWrit patch)", async () => {
    const dup = { ...published, tools: [...published.tools, published.tools[1]] };
    expect(await (await build()).networkProblems(dup, manifest, contract)).toContain("Duplicate agent or tool name 'requisition_agent'.");
  });

  it("rejects a website_* tool that is not a declared action, and a partner outside allowed_peers", async () => {
    const tools = structuredClone(published.tools);
    tools[0].tools.push("website_pay_invoice", "https://evil.example/net");
    const problems = await (await build()).networkProblems({ ...published, tools }, manifest, contract);
    expect(problems).toContain("website_pay_invoice is not in actions.agentTools");
    expect(problems).toContain("front_desk calls https://evil.example/net, whose origin is not in allowed_peers");
  });

  it("publishes the site's MCP server as the absolute production /mcp URL, never a relative one", () => {
    const urls = published.tools.flatMap((t: Any) => (Array.isArray(t.tools) ? t.tools : [])).filter((r: Any) => r && typeof r === "object").map((r: Any) => r.url);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(new URL(url).href).toBe(url);
      expect(url).toBe("https://spendwrit-buyer.pages.dev/mcp");
    }
  });

  it("builds /mcp against SITE_ORIGIN for each deploy and rejects a relative or foreign MCP URL", async () => {
    const b = await build();
    const hocon = readFileSync(join(SITE, "network/spendwrit_buyer.hocon"), "utf8");
    const preview = JSON.parse(await b.compileNetwork(hocon, "https://pr-16.spendwrit-buyer.pages.dev"));
    expect(JSON.stringify(preview)).toContain('"url":"https://pr-16.spendwrit-buyer.pages.dev/mcp"');
    expect(JSON.stringify(preview)).not.toContain('"url":"/mcp"');
    expect(await b.networkProblems(preview, b.manifestForOrigin(manifest, "https://pr-16.spendwrit-buyer.pages.dev"), contract, "https://pr-16.spendwrit-buyer.pages.dev")).toEqual([]);
    expect(await b.networkProblems(preview, manifest, contract)).toContain(
      "policy_explainer calls MCP at https://pr-16.spendwrit-buyer.pages.dev/mcp, not the absolute https://spendwrit-buyer.pages.dev/mcp");
    const relative = JSON.parse(JSON.stringify(published).replaceAll("https://spendwrit-buyer.pages.dev/mcp", "/mcp"));
    expect(await b.networkProblems(relative, manifest, contract)).toContain("receipt_explainer calls MCP at /mcp, not the absolute https://spendwrit-buyer.pages.dev/mcp");
  });

  it("lists the site's own origin once in allowed_peers, swapped for SITE_ORIGIN on each deploy (P-WS7-1)", async () => {
    const b = await build();
    const PROD = "https://spendwrit-buyer.pages.dev";
    const PREVIEW = "https://pr-16.spendwrit-pv-buyer.pages.dev";
    expect(manifest.allowed_peers.filter((x: string) => x === PROD)).toHaveLength(1);
    expect(b.manifestForOrigin(manifest)).toEqual(manifest);
    const pv = b.manifestForOrigin(manifest, PREVIEW);
    expect(pv.allowed_peers).toEqual(manifest.allowed_peers.map((x: string) => (x === PROD ? PREVIEW : x)));
    expect({ ...pv, allowed_peers: manifest.allowed_peers }).toEqual(manifest);
    const hocon = readFileSync(join(SITE, "network/spendwrit_buyer.hocon"), "utf8");
    const previewNet = JSON.parse(await b.compileNetwork(hocon, PREVIEW));
    expect(await b.networkProblems(previewNet, pv, contract, PREVIEW)).toEqual([]);
    // The unswapped manifest on a preview build: own origin missing and production still listed.
    expect(await b.networkProblems(previewNet, manifest, contract, PREVIEW)).toEqual(expect.arrayContaining([
      `allowed_peers lists the site's own origin ${PREVIEW} 0 times, not once (its MCP server, P-WS7-1)`,
      `allowed_peers lists the production origin ${PROD} on a build for ${PREVIEW}`,
    ]));
    const without = { ...manifest, allowed_peers: manifest.allowed_peers.filter((x: string) => x !== PROD) };
    // A non-check build (SITE_ORIGIN = a preview) of a manifest with no own entry fails too:
    // there is nothing to swap, so the preview's own origin is missing.
    const pvWithout = b.manifestForOrigin(without, PREVIEW);
    expect(pvWithout.allowed_peers).toEqual(without.allowed_peers);
    expect(await b.networkProblems(previewNet, pvWithout, contract, PREVIEW)).toContain(
      `allowed_peers lists the site's own origin ${PREVIEW} 0 times, not once (its MCP server, P-WS7-1)`);
    // ...even for a network with no same-origin MCP reference.
    const noMcp = { ...previewNet, tools: previewNet.tools.map((t: Any) => (Array.isArray(t.tools) ? { ...t, tools: t.tools.filter((r: Any) => typeof r === "string") } : t)) };
    expect(await b.networkProblems(noMcp, pvWithout, contract, PREVIEW)).toContain(
      `allowed_peers lists the site's own origin ${PREVIEW} 0 times, not once (its MCP server, P-WS7-1)`);
    expect(await b.networkProblems(published, without, contract)).toContain(`allowed_peers lists the site's own origin ${PROD} 0 times, not once (its MCP server, P-WS7-1)`);
    const twice = { ...manifest, allowed_peers: [...manifest.allowed_peers, PROD] };
    expect(await b.networkProblems(published, twice, contract)).toContain(`allowed_peers lists the site's own origin ${PROD} 2 times, not once (its MCP server, P-WS7-1)`);
  });

  it("accepts only a bare HTTPS SITE_ORIGIN (http for loopback only)", async () => {
    const { siteOrigin } = await build();
    expect(siteOrigin()).toBe("https://spendwrit-buyer.pages.dev");
    expect(siteOrigin("https://pr-16.spendwrit-buyer.pages.dev/")).toBe("https://pr-16.spendwrit-buyer.pages.dev");
    expect(siteOrigin("http://127.0.0.1:8788")).toBe("http://127.0.0.1:8788");
    for (const bad of ["/mcp", "spendwrit-buyer.pages.dev", "http://spendwrit-buyer.pages.dev", "https://x.example/sub", "https://u:p@x.example", "https://x.example/?q=1", "javascript:alert(1)"]) {
      expect(() => siteOrigin(bad), bad).toThrow(/SITE_ORIGIN/);
    }
  });

  it("writes public/site-actions.js from the frozen contract", async () => {
    const text: string = (await build()).siteActionsModule(contract);
    expect(text).toContain('import { registerContractActions } from "./actions/dispatch.js";');
    expect(text).toContain('import { DEMO_TEST_HEADER, pageTests } from "./demo-test.js";');
    expect(text).toContain("explain, { tests: pageTests, header: DEMO_TEST_HEADER });");
    expect(text).toContain("export async function registerActions(actions)");
    expect(text).toContain(JSON.stringify(contract.actions));
  });
});
