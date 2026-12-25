// Build the Buyer Desk's public bundle (Cloudflare Pages output: sites/buyer/public).
//
//   node sites/buyer/scripts/build.mjs           compile the network and assemble public/
//   node sites/buyer/scripts/build.mjs --check   verify only: exit 1 if the committed
//                                                network JSON is stale or any check fails
//
// 1. Compiles network/spendwrit_buyer.hocon to public/spendwrit_buyer.network.json with the
//    pinned runtime's own HOCON parser, so the file is exactly what the browser loads, and
//    validates it with the runtime's validator (which carries the duplicate-name patch)
//    plus SpendWrit checks against agent-manifest.json and the frozen site-action contract.
// 2. Copies the pinned, patched runtime (runtime/vendor/) to public/runtime/ and the action
//    dispatch (src/actions/dispatch.js) to public/actions/, the consent card (src/consent/)
//    to public/consent/, and writes public/site-actions.js from
//    packages/contracts/site-actions/buyer-actions.json. These four are build output
//    (git-ignored): the protected sources stay the only copy in git.
// 3. Writes every same-origin MCP reference ("/mcp" in the HOCON) as the absolute
//    `${SITE_ORIGIN}/mcp`: the runtime's peer gate and MCP client need an absolute URL.
//    SITE_ORIGIN comes from the build environment (each preview or production deploy sets
//    its own); without it the production origin below is used. --check always compares
//    against the default, so the committed network JSON stays deterministic.
// 4. Lists the site's own origin in agent-manifest.json allowed_peers (P-WS7-1, approved by
//    Chris 24 Dec): the pinned runtime runs every MCP server reference through the per-hop
//    peer gate, and the upstream skill says to list an MCP server's origin there. The
//    committed manifest names the production origin; a build with another SITE_ORIGIN
//    writes that origin in its place, so each deploy lists only its own. (Deploys build a
//    fresh checkout; after a local build with another SITE_ORIGIN, restore the manifest
//    with `git checkout sites/buyer/public/agent-manifest.json`.)
// 5. Writes frame-src on the HTML pages (/, /index.html, /lab, /lab.html) in public/_headers
//    as 'self' plus exactly the three supplier bridge folders (Chris's choice on the PR #34
//    review): the pinned runtime frames each peer's actions.bridge after consent
//    (runtime/action-transport.js registerRemoteActions). Production names
//    https://<project>.pages.dev/bridge/ for supplier-a/b/c; a buyer preview built for
//    https://pr-<N>.<buyer previewProject>.pages.dev names that same PR's
//    https://pr-<N>.<supplier previewProject>.pages.dev/bridge/ instead, never production.
//    Projects come from .github/deploy/targets.json and the folder from each supplier
//    manifest's actions.bridge. No wildcards. The committed _headers is the production
//    build (--check keeps it so); after a local preview build, restore it with
//    `git checkout sites/buyer/public/_headers`.
// Plain Node 22, no dependencies, no network, no secrets.
/* global process, console, URL */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(SITE, "../..");
const PUBLIC = join(SITE, "public");
const NETWORK = "spendwrit_buyer";
const CONTRACT = join(ROOT, "packages/contracts/site-actions/buyer-actions.json");
const TARGETS = join(ROOT, ".github/deploy/targets.json");
const HEADERS = join(PUBLIC, "_headers");
/** The supplier origins whose action bridge the Buyer Desk's pages may frame. */
export const BRIDGE_SUPPLIERS = ["supplier-a", "supplier-b", "supplier-c"];
/** The HTML pages that run the runtime and so frame the bridges (bridge/* keeps 'self'). */
export const FRAMING_PAGES = ["/", "/index.html", "/lab", "/lab.html"];
export const DEFAULT_SITE_ORIGIN = "https://spendwrit-buyer.pages.dev";
const SAME_ORIGIN_MCP = "/mcp";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const runtimeModule = (name) => import(pathToFileURL(join(SITE, "runtime/vendor", name)).href);

/**
 * The site's origin from SITE_ORIGIN (default: production). It must be a bare HTTPS origin
 * (http only for loopback), with no path, query, fragment or credentials.
 */
export function siteOrigin(value = DEFAULT_SITE_ORIGIN) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`SITE_ORIGIN ${JSON.stringify(value)} is not an absolute URL`); }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error(`SITE_ORIGIN ${JSON.stringify(value)} must be a bare https:// origin`);
  }
  return url.origin;
}

/** Each MCP tool reference ({ url, tools }) in the network. */
const mcpRefs = (config) => (Array.isArray(config.tools) ? config.tools : [])
  .flatMap((t) => (Array.isArray(t.tools) ? t.tools.map((ref) => ({ agent: t.name, ref })) : []))
  .filter(({ ref }) => ref && typeof ref === "object" && typeof ref.url === "string");

/** Parse and serialize the HOCON source as the browser runtime reads it, with absolute /mcp URLs. */
export async function compileNetwork(text, origin = DEFAULT_SITE_ORIGIN) {
  const { parseHocon } = await runtimeModule("hocon.js");
  const config = parseHocon(text);
  const base = siteOrigin(origin);
  for (const { ref } of mcpRefs(config)) if (ref.url === SAME_ORIGIN_MCP) ref.url = `${base}${SAME_ORIGIN_MCP}`;
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The manifest as served from `origin`: the committed production own-origin entry in
 * allowed_peers becomes `origin`. Nothing else changes; a manifest without that entry is
 * returned as is (networkProblems then reports the missing own origin).
 */
export function manifestForOrigin(manifest, origin = DEFAULT_SITE_ORIGIN) {
  const own = siteOrigin(origin);
  if (!Array.isArray(manifest.allowed_peers)) return manifest;
  return { ...manifest, allowed_peers: manifest.allowed_peers.map((x) => (x === DEFAULT_SITE_ORIGIN ? own : x)) };
}

/**
 * Every problem with the compiled network, the manifest and the contract ([] = good).
 * `name` lets the other origins (sites/shared/origin-build.mjs) run the same checks on
 * their own network, with their own actions block as the contract.
 */
export async function networkProblems(config, manifest, contract, origin = DEFAULT_SITE_ORIGIN, name = NETWORK) {
  const { AgentNetwork, validateNetwork } = await runtimeModule("kernel.js");
  const problems = [];
  const entry = (manifest.networks || []).find((n) => n.name === name);
  if (!entry) return [`agent-manifest.json lists no network ${name}`];
  if (entry.hocon !== `./${name}.network.json`) problems.push(`manifest hocon is ${entry.hocon}, not ./${name}.network.json`);
  const network = new AgentNetwork(config, name);
  problems.push(...validateNetwork(network).errors);
  const tools = Array.isArray(config.tools) ? config.tools : [];
  if (tools[0]?.name !== entry.front_man) problems.push(`the first agent is ${tools[0]?.name}, not front_man ${entry.front_man}`);
  if (network.findFrontMan() !== entry.front_man) problems.push(`the runtime starts at ${network.findFrontMan()}, not ${entry.front_man}`);
  if (JSON.stringify(manifest.actions) !== JSON.stringify(contract.actions)) problems.push("manifest actions differ from the frozen contract's actions block");
  const declared = manifest.actions?.agentTools || [];
  const listed = new Set(tools.flatMap((t) => (Array.isArray(t.tools) ? t.tools : [])).filter((r) => typeof r === "string" && r.startsWith("website_")));
  for (const ref of listed) {
    if (!declared.includes(ref.slice("website_".length))) problems.push(`${ref} is not in actions.agentTools`);
    if (!tools.some((t) => t.name === ref && t.toolbox === ref)) problems.push(`${ref} has no toolbox entry`);
  }
  for (const name of declared) if (!listed.has(`website_${name}`)) problems.push(`action ${name} is declared but no agent lists website_${name}`);
  for (const t of tools) {
    if (t.toolbox !== undefined) continue;
    if ("class" in t) problems.push(`${t.name} is a coded tool (none allowed)`);
    if (!t.function?.description || !t.function?.parameters) problems.push(`${t.name} needs function.description and function.parameters`);
    if (!t.instructions) problems.push(`${t.name} has no instructions`);
  }
  const text = JSON.stringify(config);
  if (/\bTODO\b|<[a-z_]+>|demo_mode|\$\{/.test(text)) problems.push("leftover TODO, <placeholder>, demo_mode or ${substitution}");
  const peers = new Set(manifest.allowed_peers || []);
  for (const t of tools) for (const ref of Array.isArray(t.tools) ? t.tools : []) {
    if (typeof ref === "string" && /^https?:\/\//.test(ref)) {
      if (!peers.has(new URL(ref).origin)) problems.push(`${t.name} calls ${ref}, whose origin is not in allowed_peers`);
      if (!config.link_labels?.[ref]) problems.push(`${ref} has no link_labels entry for the consent card`);
    }
  }
  const own = siteOrigin(origin);
  const mcp = `${own}${SAME_ORIGIN_MCP}`;
  const ownEntries = (manifest.allowed_peers || []).filter((x) => x === own).length;
  // The buyer always serves /mcp, so its build needs its own origin exactly once (#40). Other
  // origins (sites/shared/origin-build.mjs) need it only when their network calls an MCP server.
  if ((name === NETWORK || mcpRefs(config).length) && ownEntries !== 1) problems.push(`allowed_peers lists the site's own origin ${own} ${ownEntries} times, not once (its MCP server, P-WS7-1)`);
  for (const x of manifest.allowed_peers || []) {
    if (x !== own && x === DEFAULT_SITE_ORIGIN) problems.push(`allowed_peers lists the production origin ${x} on a build for ${own}`);
  }
  for (const { agent, ref } of mcpRefs(config)) {
    if (ref.url !== mcp) problems.push(`${agent} calls MCP at ${ref.url}, not the absolute ${mcp}`);
  }
  return problems;
}

/** The deploy targets (.github/deploy/targets.json) and each bridge supplier's actions.bridge. */
export function bridgeInputs() {
  const targets = readJson(TARGETS);
  const bridges = Object.fromEntries(BRIDGE_SUPPLIERS.map((id) => [id, readJson(join(ROOT, "sites", id, "public/agent-manifest.json")).actions?.bridge]));
  return { targets, bridges };
}

const pageTarget = (targets, id) => {
  const page = (targets.pages || []).find((p) => p.id === id);
  if (!page?.project || !page?.previewProject) throw new Error(`targets.json has no project and previewProject for ${id}`);
  return page;
};

/**
 * The PR number when `origin` is a Buyer Desk preview, https://pr-<N>.<buyer previewProject>.pages.dev
 * (the origin deploy.mjs gives a preview build as SITE_ORIGIN), else null.
 */
export function previewNumber(origin, targets) {
  const host = new URL(siteOrigin(origin)).hostname;
  const m = /^pr-(\d+)\.([a-z0-9-]+)\.pages\.dev$/.exec(host);
  return m && m[2] === pageTarget(targets, "buyer").previewProject ? m[1] : null;
}

/**
 * The frame-src sources beyond 'self' for a build served from `origin`: the folder of each
 * supplier's actions.bridge, resolved the way the runtime does (sameOriginAsset on the
 * supplier's base), on that supplier's production origin, or on the same PR's preview origin
 * for a buyer preview. Any other origin (a local build) gets the production bridges, which
 * links.json names. `deploy` is SPENDWRIT_DEPLOY: "preview" requires a preview origin.
 */
export function bridgeFrameSources(origin, { targets, bridges }, deploy = "") {
  const pr = previewNumber(origin, targets);
  if (deploy === "preview" && !pr) throw new Error(`a preview build needs SITE_ORIGIN https://pr-<N>.${pageTarget(targets, "buyer").previewProject}.pages.dev, not ${origin}`);
  return BRIDGE_SUPPLIERS.map((id) => {
    const page = pageTarget(targets, id);
    const base = pr ? `https://pr-${pr}.${page.previewProject}.pages.dev` : `https://${page.project}.pages.dev`;
    if (typeof bridges[id] !== "string") throw new Error(`${id} manifest has no actions.bridge`);
    const bridge = new URL(bridges[id], `${base}/`);
    if (bridge.origin !== base || bridge.search || bridge.hash) throw new Error(`${id} actions.bridge ${bridges[id]} is not a plain path on ${base}`);
    const folder = new URL("./", bridge).href;
    if (folder === `${base}/` || /[*\s;,']/.test(folder)) throw new Error(`${id} actions.bridge ${bridges[id]} gives no narrow folder to frame`);
    return folder;
  });
}

/**
 * public/_headers with frame-src on each FRAMING_PAGES rule set to 'self' plus `sources`.
 * Nothing else changes; each of those rules must carry exactly one CSP with one frame-src.
 */
export function headersWithFrameSources(text, sources) {
  const value = ["'self'", ...sources].join(" ");
  const seen = new Map(FRAMING_PAGES.map((p) => [p, 0]));
  let rule = null;
  const lines = text.split("\n").map((line) => {
    if (/^\S/.test(line) && !line.startsWith("#")) rule = line.trim();
    if (!seen.has(rule) || !/^\s+Content-Security-Policy:/.test(line)) return line;
    const parts = line.split(/;\s*/);
    const at = parts.map((d, i) => (/^(\s+Content-Security-Policy:\s*)?frame-src(\s|$)/.test(d) ? i : -1)).filter((i) => i >= 0);
    if (at.length !== 1) throw new Error(`_headers ${rule}: ${at.length} frame-src directives, not 1`);
    const i = at[0];
    parts[i] = parts[i].replace(/frame-src(\s.*)?$/, `frame-src ${value}`);
    seen.set(rule, seen.get(rule) + 1);
    return parts.join("; ");
  });
  for (const [p, n] of seen) if (n !== 1) throw new Error(`_headers ${p}: ${n} Content-Security-Policy lines, not 1`);
  return lines.join("\n");
}

/** public/_headers as built for `origin` (the committed file is the production build). */
export function headersForOrigin(origin = DEFAULT_SITE_ORIGIN, deploy = "", text = readFileSync(HEADERS, "utf8")) {
  return headersWithFrameSources(text, bridgeFrameSources(origin, bridgeInputs(), deploy));
}

/** public/site-actions.js: the actions module the manifest names. */
export function siteActionsModule(contract) {
  return [
    "// GENERATED by sites/buyer/scripts/build.mjs from packages/contracts/site-actions/buyer-actions.json",
    "// (frozen contract) and src/actions/dispatch.js. Do not edit; synthetic data only.",
    'import { registerContractActions } from "./actions/dispatch.js";',
    "",
    `const CONTRACT = ${JSON.stringify({ actions: contract.actions, definitions: contract.definitions })};`,
    "",
    "export async function registerActions(actions) {",
    "  registerContractActions(actions, CONTRACT);",
    "}",
    "",
  ].join("\n");
}

async function main(argv, env) {
  const check = argv.includes("--check");
  const origin = check ? DEFAULT_SITE_ORIGIN : siteOrigin(env.SITE_ORIGIN || DEFAULT_SITE_ORIGIN);
  const manifestFile = join(PUBLIC, "agent-manifest.json");
  const committed = readJson(manifestFile);
  const manifest = manifestForOrigin(committed, origin);
  const contract = readJson(CONTRACT);
  const json = await compileNetwork(readFileSync(join(SITE, "network", `${NETWORK}.hocon`), "utf8"), origin);
  const problems = await networkProblems(JSON.parse(json), manifest, contract, origin);
  const committedHeaders = readFileSync(HEADERS, "utf8");
  let headers = committedHeaders;
  try { headers = headersForOrigin(origin, check ? "" : env.SPENDWRIT_DEPLOY || "", committedHeaders); } catch (e) { problems.push(e.message); }
  if (check && headers !== committedHeaders) problems.push("public/_headers frame-src is not the production supplier bridges: run npm run build --workspace sites/buyer");
  const out = join(PUBLIC, `${NETWORK}.network.json`);
  if (check && (!existsSync(out) || readFileSync(out, "utf8") !== json)) problems.push(`public/${NETWORK}.network.json is out of date: run npm run build --workspace sites/buyer`);
  if (problems.length) {
    for (const p of problems) console.error(`error: ${p}`);
    process.exit(1);
  }
  if (check) {
    console.log(`ok: ${NETWORK} network, manifest and actions are consistent`);
    return;
  }
  writeFileSync(out, json);
  if (JSON.stringify(manifest) !== JSON.stringify(committed)) writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  if (headers !== committedHeaders) writeFileSync(HEADERS, headers);
  rmSync(join(PUBLIC, "runtime"), { recursive: true, force: true });
  cpSync(join(SITE, "runtime/vendor"), join(PUBLIC, "runtime"), { recursive: true });
  mkdirSync(join(PUBLIC, "actions"), { recursive: true });
  cpSync(join(SITE, "src/actions/dispatch.js"), join(PUBLIC, "actions/dispatch.js"));
  rmSync(join(PUBLIC, "consent"), { recursive: true, force: true });
  cpSync(join(SITE, "src/consent"), join(PUBLIC, "consent"), { recursive: true });
  writeFileSync(join(PUBLIC, "site-actions.js"), siteActionsModule(contract));
  console.log(`built (MCP at ${origin}/mcp, own origin in allowed_peers, frame-src ${bridgeFrameSources(origin, bridgeInputs()).join(" ")}): public/${NETWORK}.network.json, public/agent-manifest.json, public/_headers, public/runtime/, public/actions/dispatch.js, public/consent/, public/site-actions.js`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), process.env);
}
