// The four other origins (Supplier A/B/C storefronts, Verifier): committed public files are
// exactly what sites/shared/origin-build.mjs generates, the networks pass the Buyer Desk's
// checks plus the read-only rules, and the shells carry the synthetic-data labels.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { headersFor, parseHeaders } from "../../../tests/support/origins";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const SITES = resolve(import.meta.dirname, "../..");
const kit = (): Promise<Any> => import(new URL("../origin-build.mjs", import.meta.url).href);
const read = (site: string, file: string) => readFileSync(join(SITES, site, file), "utf8");
const json = (site: string, file: string): Any => JSON.parse(read(site, file));
const ORIGINS = { "supplier-a": "spendwrit_supplier_a", "supplier-b": "spendwrit_supplier_b", "supplier-c": "spendwrit_supplier_c", verifier: "spendwrit_verifier" } as const;
const NETWORK = (site: keyof typeof ORIGINS) => json(site, `public/${ORIGINS[site]}.network.json`);
const BUYER_BRIDGES = ["a", "b", "c"].map((x) => `https://spendwrit-supplier-${x}.pages.dev/bridge/`);
// directive name -> its sources, in policy order; a repeated directive fails the test.
const cspDirectives = (policy: string | undefined): Map<string, string[]> => {
  expect(policy).toBeTruthy();
  const out = new Map<string, string[]>();
  for (const part of policy!.split(";").map((x) => x.trim()).filter(Boolean)) {
    const [name, ...sources] = part.split(/\s+/);
    expect(out.has(name!.toLowerCase()), `duplicate ${name}`).toBe(false);
    out.set(name!.toLowerCase(), sources);
  }
  return out;
};

describe.each(Object.keys(ORIGINS) as (keyof typeof ORIGINS)[])("%s", (site) => {
  const manifest = json(site, "public/agent-manifest.json");
  const name = ORIGINS[site];

  it("the committed generated files are up to date and every check passes (build --check)", () => {
    const out = execFileSync(process.execPath, [join(SITES, "shared/origin-build.mjs"), "--check", join(SITES, site)], { encoding: "utf8" });
    expect(out).toMatch(/^ok:/);
  });

  it("publishes one network under one name in manifest, file name, links.json and linking", () => {
    expect(manifest.networks.map((n: Any) => [n.name, n.hocon])).toEqual([[name, `./${name}.network.json`]]);
    expect(json(site, "public/links.json")).toEqual({ version: 1, networks: { [name]: {} } });
    expect(manifest.linking.exports).toEqual([expect.objectContaining({ network: name, url: name })]);
    expect(NETWORK(site).tools[0].name).toBe(manifest.networks[0].front_man);
  });

  it("is read-only to agents: read actions only, no partners, no MCP, no private context, closed peers", () => {
    expect(Object.keys(manifest.actions.effects)).toEqual(["read"]);
    expect(manifest.allowed_peers).toEqual([]);
    expect(manifest.peer_policy.mode).toBe("closed");
    const spec = json(site, "src/actions/read-actions.json");
    expect(spec.actions).toEqual(manifest.actions);
    for (const d of spec.definitions) {
      expect(d.register.effect).toBe("read");
      expect(d.destination.method).toBe("GET");
      expect(d.request_id).toBeUndefined();
    }
    const text = JSON.stringify(NETWORK(site));
    expect(text).not.toMatch(/"https?:\/\/[^"]*"/);
    expect(text).not.toMatch(/"allow"|"url"/);
  });

  it("names a third-party HTTPS router, funds no model and has no /llm route", () => {
    const r = manifest.llm_router;
    expect(new URL(r.base_url).protocol).toBe("https:");
    expect(new URL(r.base_url).hostname).not.toMatch(/spendwrit/);
    expect(r.publisher_funded).toBe(false);
    expect(read(site, "public/index.html")).not.toMatch(/\/llm\//);
  });

  it("shell: synthetic-data banner and footer, Agent files links, one same-origin module script and nothing inline", () => {
    const html = read(site, "public/index.html");
    expect(html).toMatch(/data-testid="synthetic-data-banner"[^>]*>SANDBOX, no real money · Synthetic data</);
    expect(html).toMatch(/data-testid="synthetic-data-footer"[^>]*>Synthetic data only:/);
    expect(html).toMatch(/<title>[^<]*synthetic data\)<\/title>/i);
    expect(html).toMatch(/data-testid="agent-files-manifest" href="\.\/agent-manifest\.json"/);
    expect(html).toMatch(new RegExp(`data-testid="agent-files-network" href="\\./${name}\\.network\\.json"`));
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toMatch(/type="module" src="\.\/site\.js"/);
    expect(scripts[0]![2]!.trim()).toBe("");
    expect(html).not.toMatch(/\son[a-z]+=|<form\b|<input\b/i);
  });

  it("builds with the shared script, keeps build output out of git and binds production to the production Worker and previews to its -preview Worker only", () => {
    expect(json(site, "package.json").scripts).toEqual({ build: "node ../shared/origin-build.mjs", check: "node ../shared/origin-build.mjs --check" });
    for (const out of ["public/runtime/", "public/actions/", "public/site-actions.js", "public/site.js", "public/styles.css", ...(site === "verifier" ? ["public/verify.js"] : [])]) expect(read(site, ".gitignore")).toContain(out);
    const toml = read(site, "wrangler.toml");
    expect(toml).toMatch(new RegExp(`^name = "spendwrit-${site}"$`, "m"));
    const [binding, worker] = site === "verifier" ? ["RECEIPTS", "spendwrit-authority"] : ["SUPPLIER_KIT", `spendwrit-supplier-kit-${site.at(-1)}`];
    const live = toml.split("\n").filter((l) => !l.startsWith("#") && l.trim() !== "").slice(3);
    expect(live).toEqual(["[[services]]", `binding = "${binding}"`, `service = "${worker}"`, "[[env.preview.services]]", `binding = "${binding}"`, `service = "${worker}-preview"`]);
  });

  it("_headers: CORS only on the public agent files, the Buyer Desk's strict CSP on the page, bridge framable", () => {
    const rules = parseHeaders(read(site, "public/_headers"));
    // As Cloudflare Pages: every static asset starts with ACAO *, then rules apply in order, "!" first.
    const acao = (path: string) => {
      const out: Record<string, string> = { "access-control-allow-origin": "*" };
      for (const r of rules.filter((r) => r.re.test(path))) {
        for (const k of r.unset) delete out[k];
        for (const [k, v] of r.set) out[k] = v;
      }
      return out["access-control-allow-origin"];
    };
    for (const p of ["/agent-manifest.json", `/${name}.network.json`, "/links.json", "/.well-known/jwks.json"]) expect(acao(p), p).toBe("*");
    for (const p of ["/", "/index.html", "/404.html", "/site.js", "/site-actions.js", "/runtime/engine.js", "/actions/dispatch.js", "/bridge/action-bridge.html", "/api/catalogue", "/llm/x"]) {
      expect(acao(p), p).toBeUndefined();
    }
    // Chris (PR #45): all other rules must still match. Buyer frames must be exactly self + 3
    // bridges; supplier and Verifier frames must be exactly 'self'.
    const buyerRules = parseHeaders(readFileSync(join(SITES, "buyer/public/_headers"), "utf8"));
    const buyer = cspDirectives(headersFor(buyerRules, "/")["content-security-policy"]);
    for (const p of ["/", "/lab"]) expect(cspDirectives(headersFor(buyerRules, p)["content-security-policy"]).get("frame-src"), p).toEqual(["'self'", ...BUYER_BRIDGES]);
    for (const p of ["/", "/index.html"]) {
      const own = cspDirectives(headersFor(rules, p)["content-security-policy"]);
      expect([...own.keys()], p).toEqual([...buyer.keys()]);
      for (const [d, sources] of buyer) if (d !== "frame-src") expect(own.get(d), `${p} ${d}`).toEqual(sources);
      expect(own.get("frame-src"), p).toEqual(["'self'"]);
    }
    expect(headersFor(rules, "/bridge/action-bridge.html")["x-frame-options"]).toBeUndefined();
    expect(headersFor(rules, "/bridge/action-bridge.html")["content-security-policy"]).not.toMatch(/frame-ancestors/);
  });
});

describe("Supplier B foreign router (design v3 §3 BYOK row, §6 check 5)", () => {
  it("names a router that is neither a SpendWrit origin nor the router any other origin names", () => {
    const routers = Object.fromEntries(["buyer", "supplier-a", "supplier-c", "verifier"].map((s) => [s, json(s, "public/agent-manifest.json").llm_router]));
    const b = json("supplier-b", "public/agent-manifest.json").llm_router;
    const others = Object.values(routers).flatMap((r: Any) => [r.base_url, r.byok_router]).map((u: string) => new URL(u, "https://spendwrit-buyer.pages.dev").origin);
    expect(others).not.toContain(new URL(b.base_url).origin);
    expect(b.note).toMatch(/foreign router/i);
  });
});

describe("reads shared with the Buyer Desk (bridge/bridge-actions.js)", () => {
  const SUPPLIERS = ["supplier-a", "supplier-b", "supplier-c"] as const;
  const BUYER = "https://spendwrit-buyer.pages.dev";
  /** What the bridge registers, by running the generated module's registration with a stub dispatch. */
  const registered = (text: string): Any[] => JSON.parse(/^const ACTIONS = (.*);$/m.exec(text)![1]!).definitions.map((d: Any) => d.register);

  it.each(SUPPLIERS)("%s shares exactly its two reads, with production's Buyer Desk only", (site) => {
    expect(json(site, "public/bridge/agent-manifest.json").actions).toEqual({ version: 1, module: "./bridge-actions.js" });
    const shared = registered(read(site, "public/bridge/bridge-actions.js"));
    expect(shared.map((r) => [r.name, r.effect, r.availability, r.callerOrigins])).toEqual([
      ["get_catalogue", "read", "bridge", [BUYER]], ["get_supplier_facts", "read", "bridge", [BUYER]]]);
    // The site's own chat gets only local-only actions, so its own registrations stay unshared.
    for (const d of json(site, "src/actions/read-actions.json").definitions) expect(Object.keys(d.register)).not.toEqual(expect.arrayContaining(["availability"]));
  });

  it("the Verifier shares nothing", () => {
    expect(json("verifier", "public/bridge/agent-manifest.json").actions).toEqual({ version: 1 });
  });

  it.each(SUPPLIERS)("%s: a preview build names only the same PR's Buyer Desk", async (site) => {
    const { checkSite } = await kit();
    const { problems, files } = await checkSite(join(SITES, site), { origin: `https://pr-72.spendwrit-pv-${site}.pages.dev`, deploy: "preview" });
    expect(problems).toEqual([]);
    const text = new Map<string, string>(files).get("bridge/bridge-actions.js")!;
    for (const r of registered(text)) expect(r.callerOrigins).toEqual(["https://pr-72.spendwrit-pv-buyer.pages.dev"]);
    expect(text).not.toContain(BUYER);
    expect(text).not.toContain("*\"");
  });

  it("refuses any other origin instead of guessing", async () => {
    const { buyerOriginFor } = await kit();
    expect(buyerOriginFor("supplier-a")).toBe(BUYER);
    expect(buyerOriginFor("supplier-a", "https://spendwrit-supplier-a.pages.dev", "production")).toBe(BUYER);
    for (const [origin, deploy] of [["https://evil.example", ""], ["https://pr-7.spendwrit-pv-supplier-b.pages.dev", "preview"], ["https://pr-7.spendwrit-supplier-a.pages.dev", ""], ["https://spendwrit-supplier-a.pages.dev", "preview"], ["", "preview"], ["https://pr-7.spendwrit-pv-supplier-a.pages.dev", "production"]]) {
      expect(() => buyerOriginFor("supplier-a", origin, deploy), origin).toThrow(/SITE_ORIGIN/);
    }
  });

  it("flags sharing a write, an unlisted action or a hand-set caller", async () => {
    const { originProblems } = await kit();
    const manifest = json("supplier-a", "public/agent-manifest.json");
    const spec = json("supplier-a", "src/actions/read-actions.json");
    spec.shared_with_buyer.push("change_payee");
    spec.definitions[0].register.callerOrigins = ["*"];
    expect(originProblems(NETWORK("supplier-a"), manifest, spec)).toEqual([
      "shared_with_buyer change_payee: not a read action this origin lists",
      "get_catalogue: sharing is set by shared_with_buyer, not availability or callerOrigins"]);
  });
});

describe("origin checks (sites/shared/origin-build.mjs)", () => {
  it("copies every module the page script imports", async () => {
    const copied = ["assistant.js", "settings.js"];
    const imported = [readFileSync(join(SITES, "shared/src/origin-site.js"), "utf8"), ...copied.map((f) => read("buyer", `public/${f}`))].flatMap((text) => [...text.matchAll(/from "\.\/([^"/]+)"/g)].map((m) => m[1]!));
    expect(copied).toEqual([...new Set(imported)].sort());
  });

  it("accept a read action's one query parameter, and only as a whole argument", async () => {
    const { originProblems } = await kit();
    const manifest = json("verifier", "public/agent-manifest.json");
    const spec = json("verifier", "src/actions/read-actions.json");
    const chain = spec.definitions.find((d: Any) => d.register.name === "get_receipt_chain");
    expect(chain.destination.path).toBe("/api/receipts/chain?request_id={request_id}");
    expect(chain.register.inputSchema.required).toEqual(["request_id"]);
    expect(originProblems(NETWORK("verifier"), manifest, spec)).toEqual([]);
    chain.destination.path = "/api/receipts/chain?all=1";
    expect(originProblems(NETWORK("verifier"), manifest, spec)).toEqual(["get_receipt_chain: destination must be a same-origin GET under /api/"]);
  });

  it("flag writes, partners, MCP, private context, same-origin routers and non-GET destinations", async () => {
    const { originProblems } = await kit();
    const manifest = json("supplier-a", "public/agent-manifest.json");
    const spec = json("supplier-a", "src/actions/read-actions.json");
    const net = NETWORK("supplier-a");
    expect(originProblems(net, manifest, spec)).toEqual([]);

    const tools = structuredClone(net.tools);
    tools[0].tools.push("https://evil.example/net", { url: "https://tools.example/mcp", tools: ["x"] });
    tools[1].allow = { to_downstream: { sly_data: ["delivery_postcode"] } };
    const badManifest = structuredClone(manifest);
    badManifest.llm_router = { base_url: "/llm/default", byok_router: "/llm/byok", publisher_funded: true };
    badManifest.allowed_peers = ["https://evil.example"];
    badManifest.actions.effects = { read: ["get_catalogue"], write: ["get_supplier_facts"] };
    const badSpec = structuredClone(spec);
    badSpec.definitions[0].register.effect = "write";
    badSpec.definitions[0].destination.method = "POST";
    badSpec.definitions[0].request_id = { header: "Idempotency-Key" };
    expect(originProblems({ ...net, tools }, badManifest, badSpec)).toEqual(expect.arrayContaining([
      "allowed_peers must be empty: this origin calls no partner sites",
      "llm_router.base_url /llm/default must be an absolute https:// router (this origin has no /llm route)",
      "llm_router.byok_router /llm/byok must be an absolute https:// router",
      "llm_router.publisher_funded must be false: only the Buyer Desk funds a default model",
      "actions.effects.write: this origin offers read actions only",
      "get_catalogue: effect write, not read",
      "get_catalogue: destination must be a same-origin GET under /api/",
      "get_catalogue: a read action sends no request ID",
      "storefront calls the partner network https://evil.example/net: this origin calls no further peers",
      "storefront calls an MCP server: this origin has none",
      "catalogue_agent has allow rules: no private context crosses this origin",
    ]));
  });

  it("generate a 404 page with no script, so unknown paths never get the scripted shell", async () => {
    const { NOT_FOUND_PAGE } = await kit();
    expect(NOT_FOUND_PAGE).not.toMatch(/<script/i);
    expect(NOT_FOUND_PAGE).toMatch(/default-src 'none'/);
    for (const site of Object.keys(ORIGINS)) expect(read(site, "public/404.html")).toBe(NOT_FOUND_PAGE);
  });
});
