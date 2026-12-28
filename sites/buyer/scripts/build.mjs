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
// 6. Names each peer site (supplier-a/b/c and the Verifier) on the origin this build is for
//    (peerOrigins): production's https://<project>.pages.dev, or on a buyer preview for PR <N>
//    that PR's https://pr-<N>.<previewProject>.pages.dev, in the network (supplier tools and
//    link_labels), allowed_peers, links.json and index.html (the Verifier link). Production
//    output is byte-identical to the committed files; a build is refused if any file it serves
//    from public/ (not only the rewritten ones) names a host it must not (foreignHostProblems:
//    on a preview, production or another PR's), or if the frame-src bridges are not on exactly
//    the supplier origins links.json names. After a local
//    preview build, `git checkout sites/buyer/public/` restores the committed files.
// Plain Node 22, no dependencies, no network, no secrets.
/* global process, console, URL */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
 * supplier's base), on the origin peerOrigins names for that supplier (its production origin,
 * or the same PR's preview origin for a buyer preview), so the network, links.json and
 * frame-src share one mapping. `deploy` is SPENDWRIT_DEPLOY: "preview" requires a preview origin.
 */
export function bridgeFrameSources(origin, { targets, bridges }, deploy = "") {
  const peers = peerOrigins(origin, targets, deploy);
  return BRIDGE_SUPPLIERS.map((id) => {
    const base = peers.get(`https://${pageTarget(targets, id).project}.pages.dev`);
    if (!base) throw new Error(`targets.json names no peer site ${id}`);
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

/**
 * The peer sites the Buyer Desk names (every targets.json page but the buyer: the three
 * suppliers and the Verifier), as a Map from each production origin to the origin this build
 * names in its place. Production and local builds map each origin to itself; a buyer preview
 * built for https://pr-<N>.<buyer previewProject>.pages.dev maps it to the same PR's
 * https://pr-<N>.<previewProject>.pages.dev, so a preview never calls production suppliers.
 * `deploy` is SPENDWRIT_DEPLOY: "preview" requires a preview origin.
 */
export function peerOrigins(origin = DEFAULT_SITE_ORIGIN, targets = readJson(TARGETS), deploy = "") {
  const pr = previewNumber(origin, targets);
  if (deploy === "preview" && !pr) throw new Error(`a preview build needs SITE_ORIGIN https://pr-<N>.${pageTarget(targets, "buyer").previewProject}.pages.dev, not ${origin}`);
  const peers = (targets.pages || []).filter((p) => p.id !== "buyer").map((p) => pageTarget(targets, p.id));
  return new Map(peers.map((p) => [`https://${p.project}.pages.dev`, pr ? `https://pr-${pr}.${p.previewProject}.pages.dev` : `https://${p.project}.pages.dev`]));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Characters that may sit right before or after a whole URL (quotes, space, brackets, separators). */
const URL_EDGE = String.raw`\s"'\`()<>\[\]{},;=`;

/**
 * `text` with each production peer origin (a key of `peers`) replaced by the origin this build
 * names. Only the exact origin, with a URL edge on both sides, is replaced: before it the start
 * of the text, a quote, space, bracket, "=" or ","; after it the end, "/", "?", "#" or one of
 * those. Nothing followed by more host characters, a port, "@", "_" or "%"
 * (https://spendwrit-supplier-a.pages.dev.evil.test and ...pages.dev@evil.test stay as they
 * are), nor preceded by anything else. Whatever is not rewritten is then refused on a preview
 * by foreignHostProblems. A map of identities
 * returns `text` unchanged, so production output is byte-identical to the committed files.
 */
export function rewritePeerText(text, peers) {
  let out = text;
  for (const [from, to] of peers) if (from !== to) out = out.replace(new RegExp(`(?<![^${URL_EDGE}])${escapeRe(from)}(?![^/?#${URL_EDGE}])`, "g"), to);
  return out;
}

/**
 * Every SpendWrit Pages host named in `text` that a build for `origin` must not name: on a
 * buyer preview for PR N, any production project host (<project>.pages.dev or a subdomain,
 * the buyer included) and any preview host but pr-N's; on any other build, any preview host.
 * It matches the host names themselves, case-insensitively, whatever comes before them (any
 * scheme or none, "//", userinfo "u@", JSON-escaped "https:\/\/"), with any subdomain labels
 * in front. Comment lines ("#" first) of _headers are skipped by the caller. [] = good.
 */
export function foreignHostProblems(name, text, origin = DEFAULT_SITE_ORIGIN, targets = readJson(TARGETS)) {
  const pr = previewNumber(origin, targets);
  const pages = (targets.pages || []).map((p) => pageTarget(targets, p.id));
  const names = pages.flatMap((p) => [p.project, p.previewProject]).sort((a, b) => b.length - a.length).map(escapeRe);
  const problems = [];
  for (const [host] of text.matchAll(new RegExp(`(?:[a-z0-9-]+\\.)*(?:${names.join("|")})\\.pages\\.dev`, "gi"))) {
    const h = host.toLowerCase();
    for (const p of pages) {
      if (h === `${p.project}.pages.dev` || h.endsWith(`.${p.project}.pages.dev`)) {
        if (pr) problems.push(`${name} names the production host ${h} on a preview build for ${origin}`);
      } else if (h === `${p.previewProject}.pages.dev` || h.endsWith(`.${p.previewProject}.pages.dev`)) {
        if (!pr) problems.push(`${name} names the preview host ${h} on a build for ${origin}`);
        else if (h !== `pr-${pr}.${p.previewProject}.pages.dev`) problems.push(`${name} names ${h}, not PR ${pr}'s own host, on a preview build for ${origin}`);
      }
    }
  }
  return [...new Set(problems)];
}

/** The committed public files the build rewrites for its origin (relative to public/). */
export const ORIGIN_FILES = [`${NETWORK}.network.json`, "agent-manifest.json", "_headers", "links.json", "index.html"];
/** Build output under public/ (git-ignored), written from sources by main: never read from public/. */
const GENERATED = ["runtime", "actions", "consent", "site-actions.js"];

/** Every file under `dir`, as paths relative to it with "/" separators, sorted. */
function walk(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = `${prefix}${e.name}`;
    return e.isDirectory() ? walk(join(dir, e.name), `${rel}/`) : [rel];
  }).sort();
}

/** The files under public/ the build does not generate (all of them are served as they are). */
export function publicFileNames() {
  return walk(PUBLIC).filter((f) => !GENERATED.includes(f.split("/")[0]));
}

/**
 * Every file the deploy serves from public/, as built: `files` (ORIGIN_FILES, as built for the
 * origin), each other public file as `read` gives it, and the generated runtime/, actions/,
 * consent/ and site-actions.js from their sources, exactly as main writes them.
 */
export function servedFiles(files, contract, read, names = publicFileNames()) {
  const served = new Map();
  for (const f of names) if (!GENERATED.includes(f.split("/")[0])) served.set(f, files[f] ?? read(f));
  for (const f of ORIGIN_FILES) served.set(f, files[f]);
  const copy = (src, to) => { for (const f of walk(src)) served.set(`${to}/${f}`, readFileSync(join(src, f), "utf8")); };
  copy(join(SITE, "runtime/vendor"), "runtime");
  served.set("actions/dispatch.js", readFileSync(join(SITE, "src/actions/dispatch.js"), "utf8"));
  copy(join(SITE, "src/consent"), "consent");
  served.set("site-actions.js", siteActionsModule(contract));
  return served;
}

/**
 * The public files as built for `origin` ({ problems, files }: files maps each ORIGIN_FILES
 * name to its text). The network's /mcp and the manifest's own origin follow SITE_ORIGIN
 * (compileNetwork, manifestForOrigin); every supplier and Verifier origin in the network
 * (tools, link_labels), allowed_peers, links.json and index.html becomes peerOrigins'; the
 * frame-src bridges in _headers come from bridgeFrameSources (itself from peerOrigins) via
 * headersWithFrameSources. All of networkProblems' checks run on the result, plus: no foreign
 * host (foreignHostProblems) in any served file (servedFiles: these, every other public file
 * and the generated ones; only _headers comment lines are skipped), and the frame-src bridges
 * sit on exactly the origins links.json names. `names` lists the non-generated public files.
 */
export async function buildOriginFiles(origin = DEFAULT_SITE_ORIGIN, deploy = "", read = (f) => readFileSync(join(PUBLIC, f), "utf8"), names = publicFileNames()) {
  const problems = [];
  const { targets, bridges } = bridgeInputs();
  let peers = new Map();
  try { peers = peerOrigins(origin, targets, deploy); } catch (e) { problems.push(e.message); }
  const contract = readJson(CONTRACT);
  const committedManifest = read("agent-manifest.json");
  const ownManifest = manifestForOrigin(JSON.parse(committedManifest), origin);
  const manifestText = JSON.stringify(ownManifest) === JSON.stringify(JSON.parse(committedManifest)) ? committedManifest : `${JSON.stringify(ownManifest, null, 2)}\n`;
  const files = {
    [`${NETWORK}.network.json`]: rewritePeerText(await compileNetwork(readFileSync(join(SITE, "network", `${NETWORK}.hocon`), "utf8"), origin), peers),
    "agent-manifest.json": rewritePeerText(manifestText, peers),
    "links.json": rewritePeerText(read("links.json"), peers),
    "index.html": rewritePeerText(read("index.html"), peers),
  };
  files._headers = read("_headers");
  let frames = [];
  try {
    frames = bridgeFrameSources(origin, { targets, bridges }, deploy);
    files._headers = headersWithFrameSources(files._headers, frames);
  } catch (e) { problems.push(e.message); }
  problems.push(...await networkProblems(JSON.parse(files[`${NETWORK}.network.json`]), JSON.parse(files["agent-manifest.json"]), contract, origin));
  for (const [name, text] of servedFiles(files, contract, read, names)) {
    const body = name === "_headers" ? text.split("\n").filter((l) => !l.startsWith("#")).join("\n") : text;
    problems.push(...foreignHostProblems(name, body, origin, targets));
  }
  const linked = Object.values(JSON.parse(files["links.json"]).networks?.[NETWORK] || {}).map((u) => new URL(u).origin).sort();
  const framed = frames.map((u) => new URL(u).origin).sort();
  if (frames.length && JSON.stringify(linked) !== JSON.stringify(framed)) problems.push(`frame-src bridges are on ${framed.join(", ")}, but links.json names ${linked.join(", ")}`);
  return { problems: [...new Set(problems)], files };
}

/** public/site-actions.js: the actions module the manifest names. */
export function siteActionsModule(contract) {
  return [
    "// GENERATED by sites/buyer/scripts/build.mjs from packages/contracts/site-actions/buyer-actions.json",
    "// (frozen contract) and src/actions/dispatch.js. Do not edit; synthetic data only.",
    'import { registerContractActions } from "./actions/dispatch.js";',
    'import { DEMO_TEST_HEADER, pageTests } from "./demo-test.js";',
    'import { explain } from "./reasons.js";',
    "",
    `const CONTRACT = ${JSON.stringify({ actions: contract.actions, definitions: contract.definitions })};`,
    "",
    "export async function registerActions(actions) {",
    "  registerContractActions(actions, CONTRACT, undefined, explain, { tests: pageTests, header: DEMO_TEST_HEADER });",
    "}",
    "",
  ].join("\n");
}

async function main(argv, env) {
  const check = argv.includes("--check");
  const origin = check ? DEFAULT_SITE_ORIGIN : siteOrigin(env.SITE_ORIGIN || DEFAULT_SITE_ORIGIN);
  const contract = readJson(CONTRACT);
  const read = (f) => readFileSync(join(PUBLIC, f), "utf8");
  const { problems, files } = await buildOriginFiles(origin, check ? "" : env.SPENDWRIT_DEPLOY || "", read);
  const out = join(PUBLIC, `${NETWORK}.network.json`);
  if (check && files._headers !== read("_headers")) problems.push("public/_headers frame-src is not the production supplier bridges: run npm run build --workspace sites/buyer");
  if (check && (!existsSync(out) || read(`${NETWORK}.network.json`) !== files[`${NETWORK}.network.json`])) problems.push(`public/${NETWORK}.network.json is out of date: run npm run build --workspace sites/buyer`);
  for (const f of ["agent-manifest.json", "links.json", "index.html"]) {
    if (check && files[f] !== read(f)) problems.push(`public/${f} is not the production build`);
  }
  if (problems.length) {
    for (const p of problems) console.error(`error: ${p}`);
    process.exit(1);
  }
  if (check) {
    console.log(`ok: ${NETWORK} network, manifest and actions are consistent`);
    return;
  }
  writeFileSync(out, files[`${NETWORK}.network.json`]);
  for (const f of ["agent-manifest.json", "_headers", "links.json", "index.html"]) if (files[f] !== read(f)) writeFileSync(join(PUBLIC, f), files[f]);
  rmSync(join(PUBLIC, "runtime"), { recursive: true, force: true });
  cpSync(join(SITE, "runtime/vendor"), join(PUBLIC, "runtime"), { recursive: true });
  mkdirSync(join(PUBLIC, "actions"), { recursive: true });
  cpSync(join(SITE, "src/actions/dispatch.js"), join(PUBLIC, "actions/dispatch.js"));
  rmSync(join(PUBLIC, "consent"), { recursive: true, force: true });
  cpSync(join(SITE, "src/consent"), join(PUBLIC, "consent"), { recursive: true });
  writeFileSync(join(PUBLIC, "site-actions.js"), siteActionsModule(contract));
  const peers = [...peerOrigins(origin, bridgeInputs().targets).values()];
  console.log(`built (MCP at ${origin}/mcp, own origin in allowed_peers, peers ${peers.join(" ")}, frame-src ${bridgeFrameSources(origin, bridgeInputs()).join(" ")}): public/${NETWORK}.network.json, public/agent-manifest.json, public/_headers, public/links.json, public/index.html, public/runtime/, public/actions/dispatch.js, public/consent/, public/site-actions.js`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), process.env);
}
