// A preview build names that PR's own supplier and Verifier hosts, never production's or another
// PR's (scripts/build.mjs buildOriginFiles, peerOrigins); a production build is byte-identical
// to the committed public files. e2e-preview §6 checks 4 to 6 expect the consent card to show
// pr-<N>.spendwrit-pv-supplier-a.pages.dev on PR <N>'s preview.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import contract from "../../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };
import { headersFor, parseHeaders } from "../../../tests/support/origins";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const SITE = resolve(import.meta.dirname, "..");
const build = (): Promise<Any> => import(new URL("../scripts/build.mjs", import.meta.url).href);
const committed = (f: string) => readFileSync(join(SITE, "public", f), "utf8");
const FILES = ["spendwrit_buyer.network.json", "agent-manifest.json", "_headers", "links.json", "index.html"];
const PEERS = ["supplier-a", "supplier-b", "supplier-c", "verifier"];
const PROD_HOST = /https:\/\/spendwrit-(buyer|supplier-[abc]|verifier)\.pages\.dev/;
const pv = (n: number, site: string) => `https://pr-${n}.spendwrit-pv-${site}.pages.dev`;
const BUYER_PV = (n: number) => pv(n, "buyer");
// _headers comments describe the scheme with production names; only the rules are served as headers.
const served = (name: string, text: string) => (name === "_headers" ? text.split("\n").filter((l) => !l.startsWith("#")).join("\n") : text);
const hosts = (text: string) => [...text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => m[1]!);

describe("Buyer Desk peers on a preview build", () => {
  it("a production build is byte-identical to the committed public files (default, explicit production and --check)", async () => {
    const b = await build();
    for (const args of [[], [b.DEFAULT_SITE_ORIGIN, "production"], [b.DEFAULT_SITE_ORIGIN, ""]]) {
      const { problems, files } = await b.buildOriginFiles(...args);
      expect(problems).toEqual([]);
      expect(Object.keys(files).sort()).toEqual([...FILES].sort());
      for (const f of FILES) expect(files[f], f).toBe(committed(f));
    }
    for (const [from, to] of b.peerOrigins()) expect(to).toBe(from);
  });

  it("a preview build for PR 16 names only PR 16's supplier and Verifier hosts, everywhere", async () => {
    const { problems, files } = await (await build()).buildOriginFiles(BUYER_PV(16), "preview");
    expect(problems).toEqual([]);
    for (const f of FILES) {
      expect(served(f, files[f]), f).not.toMatch(PROD_HOST);
      for (const h of hosts(served(f, files[f])).filter((x) => x.endsWith(".pages.dev"))) expect(h, f).toMatch(/^pr-16\.spendwrit-pv-(buyer|supplier-[abc]|verifier)\.pages\.dev$/);
    }
    const links = JSON.parse(files["links.json"]).networks.spendwrit_buyer;
    expect(links).toEqual({ supplier_a: `${pv(16, "supplier-a")}/spendwrit_supplier_a`, supplier_b: `${pv(16, "supplier-b")}/spendwrit_supplier_b`, supplier_c: `${pv(16, "supplier-c")}/spendwrit_supplier_c` });
    const manifest = JSON.parse(files["agent-manifest.json"]);
    expect(manifest.allowed_peers).toEqual([...PEERS.map((s) => pv(16, s)), BUYER_PV(16)]);
    const net = JSON.parse(files["spendwrit_buyer.network.json"]);
    expect(Object.keys(net.link_labels)).toEqual(Object.values(links));
    const refs = net.tools.flatMap((t: Any) => (Array.isArray(t.tools) ? t.tools : []));
    expect(refs.filter((r: Any) => typeof r === "string" && r.startsWith("https://"))).toEqual(Object.values(links));
    for (const r of refs.filter((x: Any) => x && typeof x === "object")) expect(r.url).toBe(`${BUYER_PV(16)}/mcp`);
    expect(files["index.html"]).toContain(`href="${pv(16, "verifier")}/"`);
    // Everything else is the production file with only the hosts swapped.
    const back = (t: string) => t.replace(/https:\/\/pr-16\.spendwrit-pv-([a-z-]+)\.pages\.dev/g, "https://spendwrit-$1.pages.dev");
    for (const f of FILES) expect(back(files[f]), f).toBe(committed(f));
  });

  it("a preview build names no other PR's hosts", async () => {
    const b = await build();
    const p7 = (await b.buildOriginFiles(BUYER_PV(7), "preview")).files;
    const p16 = (await b.buildOriginFiles(BUYER_PV(16), "preview")).files;
    for (const f of FILES) {
      expect(served(f, p7[f]), f).not.toMatch(/pr-16\./);
      expect(served(f, p16[f]), f).not.toMatch(/pr-7\./);
      expect(served(f, p16[f]), f).not.toMatch(/pr-(?!16\.)\d+\./);
    }
  });

  it("the build's own checks stay on: networkProblems passes in both modes and catches a stale manifest", async () => {
    const b = await build();
    for (const [origin, deploy] of [[b.DEFAULT_SITE_ORIGIN, "production"], [BUYER_PV(16), "preview"]]) {
      const { files } = await b.buildOriginFiles(origin, deploy);
      expect(await b.networkProblems(JSON.parse(files["spendwrit_buyer.network.json"]), JSON.parse(files["agent-manifest.json"]), contract, origin)).toEqual([]);
    }
    const { files } = await b.buildOriginFiles(BUYER_PV(16), "preview");
    // The preview network with the committed (production) manifest: suppliers and own origin are not allowed.
    const problems = await b.networkProblems(JSON.parse(files["spendwrit_buyer.network.json"]), JSON.parse(committed("agent-manifest.json")), contract, BUYER_PV(16));
    expect(problems).toContain(`quote_collector calls ${pv(16, "supplier-a")}/spendwrit_supplier_a, whose origin is not in allowed_peers`);
    expect(problems).toContain(`allowed_peers lists the site's own origin ${BUYER_PV(16)} 0 times, not once (its MCP server, P-WS7-1)`);
  });

  it("refuses a production host, another PR's host, or a preview host where they do not belong", async () => {
    const b = await build();
    const read = (extra: Record<string, string>) => (f: string) => extra[f] ?? committed(f);
    const html = committed("index.html");
    const cases: [string, string, Record<string, string>, RegExp][] = [
      [BUYER_PV(16), "preview", { "index.html": html.replace("</body>", `<a href="https://spendwrit-buyer.pages.dev/">x</a></body>`) }, /index\.html names the production host spendwrit-buyer\.pages\.dev on a preview build/],
      [BUYER_PV(16), "preview", { "index.html": html.replace("</body>", `<a href="${pv(17, "verifier")}/">x</a></body>`) }, /index\.html names pr-17\.spendwrit-pv-verifier\.pages\.dev, not PR 16's own host/],
      [BUYER_PV(16), "preview", { "links.json": committed("links.json").replace("https://spendwrit-supplier-b.pages.dev", pv(3, "supplier-b")) }, /links\.json names pr-3\.spendwrit-pv-supplier-b\.pages\.dev, not PR 16's own host/],
      [b.DEFAULT_SITE_ORIGIN, "production", { "links.json": committed("links.json").replace("https://spendwrit-supplier-b.pages.dev", pv(3, "supplier-b")) }, /links\.json names the preview host pr-3\.spendwrit-pv-supplier-b\.pages\.dev on a build for/],
      [b.DEFAULT_SITE_ORIGIN, "production", { "index.html": html.replace("</body>", `<a href="https://spendwrit-pv-verifier.pages.dev/">x</a></body>`) }, /index\.html names the preview host spendwrit-pv-verifier\.pages\.dev/],
    ];
    for (const [origin, deploy, extra, want] of cases) {
      const { problems } = await b.buildOriginFiles(origin, deploy, read(extra));
      expect(problems.join("\n"), String(want)).toMatch(want);
    }
    expect((await b.buildOriginFiles(b.DEFAULT_SITE_ORIGIN, "preview")).problems).toEqual(expect.arrayContaining([expect.stringMatching(/a preview build needs SITE_ORIGIN/)]));
  });

  it("frame-src lists exactly the bridges of the suppliers links.json names, in both modes", async () => {
    const b = await build();
    for (const [origin, deploy] of [[b.DEFAULT_SITE_ORIGIN, ""], [BUYER_PV(16), "preview"], [BUYER_PV(42), "preview"]]) {
      const { problems, files } = await b.buildOriginFiles(origin, deploy);
      expect(problems).toEqual([]);
      const links = Object.values(JSON.parse(files["links.json"]).networks.spendwrit_buyer) as string[];
      for (const p of ["/", "/index.html", "/lab", "/lab.html"]) {
        const csp = headersFor(parseHeaders(files._headers), p)["content-security-policy"]!;
        const src = csp.split(/;\s*/).find((d) => d.startsWith("frame-src "))!.split(/\s+/).slice(1);
        expect(src, `${origin} ${p}`).toEqual(["'self'", ...links.map((u) => `${new URL(u).origin}/bridge/`)]);
      }
    }
    const two = (f: string) => (f === "links.json" ? committed(f).replace(/,\s*"supplier_c": "[^"]+"/, "") : committed(f));
    expect((await b.buildOriginFiles(b.DEFAULT_SITE_ORIGIN, "", two)).problems).toContain(
      "frame-src bridges are on https://spendwrit-supplier-a.pages.dev, https://spendwrit-supplier-b.pages.dev, https://spendwrit-supplier-c.pages.dev, but links.json names https://spendwrit-supplier-a.pages.dev, https://spendwrit-supplier-b.pages.dev");
  });

  it("rewrites only the exact origin, never a longer host or another port", async () => {
    const b = await build();
    const peers = b.peerOrigins(BUYER_PV(16), undefined, "preview");
    const text = "https://spendwrit-supplier-a.pages.dev/x https://spendwrit-supplier-a.pages.dev.evil.test/x https://spendwrit-supplier-a.pages.dev:8443/x https://spendwrit-supplier-a.pages.dev";
    expect(b.rewritePeerText(text, peers)).toBe(`${pv(16, "supplier-a")}/x https://spendwrit-supplier-a.pages.dev.evil.test/x https://spendwrit-supplier-a.pages.dev:8443/x ${pv(16, "supplier-a")}`);
    expect([...peers.keys()]).toEqual(PEERS.map((s) => `https://spendwrit-${s}.pages.dev`));
    expect(() => b.peerOrigins("http://127.0.0.1:8788", undefined, "preview")).toThrow(/a preview build needs SITE_ORIGIN/);
    for (const [, to] of b.peerOrigins("http://127.0.0.1:8788")) expect(to).toMatch(PROD_HOST);
  });

  it("finds a SpendWrit host however it is written: any case, any scheme or none, userinfo, JSON-escaped", async () => {
    const b = await build();
    const spellings = ["//spendwrit-supplier-a.pages.dev/x", "HTTPS://SPENDWRIT-SUPPLIER-A.PAGES.DEV/x", "wss://spendwrit-supplier-a.pages.dev/x", "https://u@spendwrit-supplier-a.pages.dev/x", "https:\\/\\/spendwrit-supplier-a.pages.dev\\/x", "spendwrit-supplier-a.pages.dev", "see spendwrit-supplier-a.Pages.Dev."];
    for (const t of spellings) expect(b.foreignHostProblems("f", t, BUYER_PV(16)), t).toEqual([`f names the production host spendwrit-supplier-a.pages.dev on a preview build for ${BUYER_PV(16)}`]);
    for (const t of ["//PR-17.spendwrit-pv-verifier.pages.dev", "x@pr-17.spendwrit-pv-verifier.pages.dev", "https:\\/\\/pr-17.spendwrit-pv-verifier.pages.dev"]) {
      expect(b.foreignHostProblems("f", t, BUYER_PV(16)), t).toEqual([`f names pr-17.spendwrit-pv-verifier.pages.dev, not PR 16's own host, on a preview build for ${BUYER_PV(16)}`]);
    }
    expect(b.foreignHostProblems("f", "WSS://PR-3.SPENDWRIT-PV-BUYER.PAGES.DEV", b.DEFAULT_SITE_ORIGIN)).toEqual([`f names the preview host pr-3.spendwrit-pv-buyer.pages.dev on a build for ${b.DEFAULT_SITE_ORIGIN}`]);
    expect(b.foreignHostProblems("f", `//${pv(16, "supplier-a").slice(8)} HTTPS://PR-16.SPENDWRIT-PV-VERIFIER.PAGES.DEV`, BUYER_PV(16))).toEqual([]);
    expect(b.foreignHostProblems("f", "https://spendwrit-supplier-a.pages.dev //spendwrit-verifier.pages.dev", b.DEFAULT_SITE_ORIGIN)).toEqual([]);
    expect(b.foreignHostProblems("f", "https://tiktoken.pages.dev/x https://spendwrit-supplier-z.pages.dev", BUYER_PV(16))).toEqual([]);
  });

  it("rewrites an origin only with a URL edge on both sides", async () => {
    const b = await build();
    const peers = b.peerOrigins(BUYER_PV(16), undefined, "preview");
    const a = "https://spendwrit-supplier-a.pages.dev";
    for (const t of [`${a}@evil.test`, `${a}_x`, `${a}%2e`, `${a}.evil.test`, `${a}:8443`, `x${a}`, `@${a}`, `/${a}`]) expect(b.rewritePeerText(t, peers), t).toBe(t);
    const ok = [`"${a}"`, `'${a}/x'`, `(${a})`, `<${a}>`, `[${a}]`, `${a}?q`, `${a}#f`, `href=${a}/`, `${a},${a}`, ` ${a}\n`];
    for (const t of ok) expect(b.rewritePeerText(t, peers), t).toBe(t.replaceAll(a, pv(16, "supplier-a")));
    // Not rewritten means refused on a preview, wherever it sits.
    const html = committed("index.html").replace("</body>", `<a href="${a}@evil.test/">x</a></body>`);
    const { problems } = await b.buildOriginFiles(BUYER_PV(16), "preview", (f: string) => (f === "index.html" ? html : committed(f)));
    expect(problems).toContain(`index.html names the production host spendwrit-supplier-a.pages.dev on a preview build for ${BUYER_PV(16)}`);
  });

  it("scans every served file, not only the rewritten ones", async () => {
    const b = await build();
    const names: string[] = b.publicFileNames();
    expect(names).toEqual(expect.arrayContaining(["lab.js", "guided-demo.js", "settings.js", "bridge/action-bridge.html", ...FILES]));
    expect(names.some((f) => /^(runtime|actions|consent)\/|^site-actions\.js$/.test(f))).toBe(false);
    const served: Map<string, string> = b.servedFiles((await b.buildOriginFiles(BUYER_PV(16), "preview")).files, contract, committed);
    expect([...served.keys()]).toEqual(expect.arrayContaining([...names, "runtime/generated/agent-runner.bundle.js", "actions/dispatch.js", "site-actions.js"]));
    expect([...served.keys()].some((f) => f.startsWith("consent/"))).toBe(true);
    const cases: [string, string, string, string, string][] = [
      [BUYER_PV(16), "preview", "lab.js", `const u = "https://spendwrit-supplier-b.pages.dev/x";\n`, `lab.js names the production host spendwrit-supplier-b.pages.dev on a preview build for ${BUYER_PV(16)}`],
      [BUYER_PV(16), "preview", "guided-demo.js", `// see //pr-9.spendwrit-pv-supplier-c.pages.dev\n`, `guided-demo.js names pr-9.spendwrit-pv-supplier-c.pages.dev, not PR 16's own host, on a preview build for ${BUYER_PV(16)}`],
      [BUYER_PV(16), "preview", "bridge/new.html", `<iframe src="https://spendwrit-verifier.pages.dev/"></iframe>`, `bridge/new.html names the production host spendwrit-verifier.pages.dev on a preview build for ${BUYER_PV(16)}`],
      [b.DEFAULT_SITE_ORIGIN, "", "lab.js", `fetch("https://pr-4.spendwrit-pv-supplier-a.pages.dev")`, `lab.js names the preview host pr-4.spendwrit-pv-supplier-a.pages.dev on a build for ${b.DEFAULT_SITE_ORIGIN}`],
    ];
    for (const [origin, deploy, file, text, want] of cases) {
      const extra = names.includes(file) ? names : [...names, file];
      const read = (f: string) => (f === file ? (names.includes(file) ? committed(f) : "") + text : committed(f));
      const { problems } = await b.buildOriginFiles(origin, deploy, read, extra);
      expect(problems, file).toContain(want);
    }
  });

  it("frame-src bridges come from peerOrigins: one mapping for links, network and frames", async () => {
    const b = await build();
    for (const origin of [b.DEFAULT_SITE_ORIGIN, BUYER_PV(16), BUYER_PV(42)]) {
      const peers = b.peerOrigins(origin);
      const frames: string[] = b.bridgeFrameSources(origin, b.bridgeInputs());
      expect(frames.map((u) => new URL(u).origin)).toEqual(["supplier-a", "supplier-b", "supplier-c"].map((s) => peers.get(`https://spendwrit-${s}.pages.dev`)));
    }
    const { targets, bridges } = b.bridgeInputs();
    const noC = { ...targets, pages: targets.pages.filter((p: Any) => p.id !== "supplier-c") };
    expect(() => b.bridgeFrameSources(b.DEFAULT_SITE_ORIGIN, { targets: noC, bridges })).toThrow(/supplier-c/);
    expect(() => b.bridgeFrameSources("http://127.0.0.1:8788", { targets, bridges }, "preview")).toThrow(/a preview build needs SITE_ORIGIN/);
  });
});
