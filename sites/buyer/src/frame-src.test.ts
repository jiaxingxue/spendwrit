// frame-src on the Buyer Desk's pages: 'self' plus exactly the three supplier bridge folders
// (Chris's choice on the PR #34 review). The pinned runtime frames each peer's actions.bridge
// after consent (runtime/action-transport.js registerRemoteActions); production names the
// production suppliers, a preview names the same PR's preview suppliers, never both.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { headersFor, parseHeaders } from "../../../tests/support/origins";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const SITE = resolve(import.meta.dirname, "..");
const ROOT = resolve(SITE, "../..");
const build = (): Promise<Any> => import(new URL("../scripts/build.mjs", import.meta.url).href);
// The strict page CSP every SpendWrit origin shares (sites/shared/origin-build.mjs), frame-src 'self'.
const pageCsp = async (): Promise<string> => (await import(new URL("../../shared/origin-build.mjs", import.meta.url).href) as Any).PAGE_CSP;
const committed = readFileSync(join(SITE, "public/_headers"), "utf8");
const PAGES = ["/", "/index.html", "/lab", "/lab.html"];
const SUPPLIERS = ["a", "b", "c"];
const PROD = SUPPLIERS.map((x) => `https://spendwrit-supplier-${x}.pages.dev/bridge/`);
const preview = (n: number) => SUPPLIERS.map((x) => `https://pr-${n}.spendwrit-pv-supplier-${x}.pages.dev/bridge/`);
const PREVIEW_ORIGIN = "https://pr-42.spendwrit-pv-buyer.pages.dev";

const csp = (text: string, path: string): string => headersFor(parseHeaders(text), path)["content-security-policy"] ?? "";
const frameSrc = (policy: string): string[] => {
  const d = policy.split(/;\s*/).filter((x) => /^frame-src(\s|$)/.test(x));
  expect(d, policy).toHaveLength(1);
  return d[0]!.split(/\s+/).slice(1);
};
const withoutFrameSrc = (policy: string) => policy.split(/;\s*/).map((x) => (/^frame-src(\s|$)/.test(x) ? "frame-src 'self'" : x)).join("; ");
const bridgeOf = (x: string) => JSON.parse(readFileSync(join(ROOT, `sites/supplier-${x}/public/agent-manifest.json`), "utf8")).actions.bridge as string;

describe("Buyer Desk frame-src: the three supplier bridges", () => {
  it("the committed _headers is the production build: 'self' plus exactly the production bridges on every page", async () => {
    expect((await build()).headersForOrigin()).toBe(committed);
    for (const p of PAGES) expect(frameSrc(csp(committed, p)), p).toEqual(["'self'", ...PROD]);
  });

  it("a preview build for PR 42 lists exactly PR 42's preview bridges and no production one", async () => {
    const built: string = (await build()).headersForOrigin(PREVIEW_ORIGIN, "preview");
    for (const p of PAGES) {
      const src = frameSrc(csp(built, p));
      expect(src, p).toEqual(["'self'", ...preview(42)]);
      for (const u of PROD) expect(src, p).not.toContain(u);
    }
    const rules = (t: string) => t.split("\n").filter((l) => !l.startsWith("#")).join("\n");
    expect(rules(built)).not.toMatch(/https:\/\/spendwrit-supplier-[abc]\.pages\.dev/);
    expect(rules(committed)).not.toMatch(/spendwrit-pv-|https:\/\/pr-\d/);
    // Another PR gets its own hosts.
    for (const p of PAGES) expect(frameSrc(csp((await build()).headersForOrigin("https://pr-7.spendwrit-pv-buyer.pages.dev", "preview"), p))).toEqual(["'self'", ...preview(7)]);
  });

  it("a local build gets the production bridges; a preview deploy without a preview origin fails", async () => {
    const b = await build();
    for (const p of PAGES) expect(frameSrc(csp(b.headersForOrigin("http://127.0.0.1:8788"), p))).toEqual(["'self'", ...PROD]);
    expect(() => b.headersForOrigin("https://spendwrit-buyer.pages.dev", "preview")).toThrow(/preview build needs SITE_ORIGIN/);
    // A pr-N host of another project is not a buyer preview.
    expect(() => b.headersForOrigin("https://pr-42.spendwrit-pv-supplier-a.pages.dev", "preview")).toThrow(/preview build needs SITE_ORIGIN/);
  });

  it("no source has a wildcard, and each is a path-specific https folder", async () => {
    for (const text of [committed, (await build()).headersForOrigin(PREVIEW_ORIGIN, "preview")]) {
      for (const p of PAGES) {
        const src = frameSrc(csp(text, p));
        expect(src.join(" "), p).not.toContain("*");
        for (const u of src.slice(1)) {
          const url = new URL(u);
          expect(url.protocol).toBe("https:");
          expect(url.pathname).toBe("/bridge/");
          expect(u).toBe(`${url.origin}/bridge/`);
        }
      }
    }
  });

  it("each source is the folder of that supplier's actions.bridge, resolved as the runtime does", async () => {
    const { sameOriginAsset } = await import(new URL("../runtime/vendor/action-transport.js", import.meta.url).href);
    for (const [sources, host] of [[PROD, (x: string) => `spendwrit-supplier-${x}.pages.dev`], [preview(42), (x: string) => `pr-42.spendwrit-pv-supplier-${x}.pages.dev`]] as const) {
      SUPPLIERS.forEach((x, i) => {
        const framed = sameOriginAsset(`https://${host(x)}`, bridgeOf(x)) as string;
        expect(framed).toBe(`https://${host(x)}/bridge/action-bridge.html`);
        // CSP: a source ending in "/" matches every path under it.
        expect(sources[i]).toBe(new URL("./", framed).href);
        expect(framed.startsWith(sources[i]!)).toBe(true);
      });
    }
  });

  it("every other CSP directive and every other header is unchanged", async () => {
    const built: string = (await build()).headersForOrigin(PREVIEW_ORIGIN, "preview");
    const PAGE_CSP = await pageCsp();
    for (const text of [committed, built]) {
      for (const p of PAGES) expect(withoutFrameSrc(csp(text, p)), p).toBe(`${PAGE_CSP}; frame-ancestors 'none'`);
      expect(csp(text, "/bridge/action-bridge.html")).toBe(PAGE_CSP);
      expect(frameSrc(csp(text, "/bridge/action-bridge.html"))).toEqual(["'self'"]);
    }
    const strip = (t: string) => t.split("\n").map((l) => l.replace(/frame-src [^;]*/, "frame-src X"));
    expect(strip(built)).toEqual(strip(committed));
  });

  // Chris (PR #45): any other frame is refused. CSP Level 3 §6.7.2 source matching, for the source
  // forms these policies use ('self' and https host-sources with a path, no port, no wildcard).
  const allows = (sources: string[], self: string, target: string): boolean => {
    const t = new URL(target);
    return sources.some((s) => {
      if (s === "'self'") return t.origin === new URL(self).origin;
      if (s.startsWith("'")) return false;
      const src = new URL(s);
      if (src.protocol !== t.protocol || src.host !== t.host) return false;
      return src.pathname.endsWith("/") ? t.pathname.startsWith(src.pathname) : t.pathname === src.pathname;
    });
  };

  it("any other frame is refused: only 'self' and the three listed bridges match frame-src", async () => {
    const cases: [string, string, string[], number][] = [
      ["https://spendwrit-buyer.pages.dev", committed, PROD, 0],
      [PREVIEW_ORIGIN, (await build()).headersForOrigin(PREVIEW_ORIGIN, "preview"), preview(42), 42]
    ];
    for (const [self, text, bridges, pr] of cases) {
      for (const p of PAGES) {
        const src = frameSrc(csp(text, p));
        const ok = (u: string) => allows(src, self, u);
        // Allowed: the buyer's own pages and each listed supplier's bridge.
        expect(ok(`${self}/lab`), p).toBe(true);
        for (const b of bridges) expect(ok(`${b}action-bridge.html`), `${p} ${b}`).toBe(true);
        // A URL nobody listed.
        for (const u of ["https://example.com/bridge/action-bridge.html", "https://evil.pages.dev/bridge/", "https://spendwrit-verifier.pages.dev/bridge/action-bridge.html", "https://spendwrit-supplier-d.pages.dev/bridge/action-bridge.html"]) expect(ok(u), `${p} ${u}`).toBe(false);
        for (const b of bridges) {
          const { origin, host } = new URL(b);
          // Another path on a supplier origin.
          for (const path of ["/", "/index.html", "/agent-manifest.json", "/bridge", "/bridges/action-bridge.html", "/api/catalogue", "/x/bridge/action-bridge.html"]) expect(ok(`${origin}${path}`), `${p} ${origin}${path}`).toBe(false);
          // The same bridge over another scheme, port or subdomain.
          for (const u of [`http://${host}/bridge/action-bridge.html`, `https://${host}:8443/bridge/action-bridge.html`, `https://x.${host}/bridge/action-bridge.html`]) expect(ok(u), `${p} ${u}`).toBe(false);
        }
        // Another preview's hosts (and, for a preview, the production hosts).
        const others = pr === 0 ? [...preview(42), ...preview(7)] : [...preview(7), ...preview(43), ...PROD];
        for (const b of others) expect(ok(`${b}action-bridge.html`), `${p} ${b}`).toBe(false);
      }
      // The bridge page itself frames nothing but its own origin.
      expect(frameSrc(csp(text, "/bridge/action-bridge.html"))).toEqual(["'self'"]);
    }
  });
});
