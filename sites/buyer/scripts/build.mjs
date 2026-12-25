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
  rmSync(join(PUBLIC, "runtime"), { recursive: true, force: true });
  cpSync(join(SITE, "runtime/vendor"), join(PUBLIC, "runtime"), { recursive: true });
  mkdirSync(join(PUBLIC, "actions"), { recursive: true });
  cpSync(join(SITE, "src/actions/dispatch.js"), join(PUBLIC, "actions/dispatch.js"));
  rmSync(join(PUBLIC, "consent"), { recursive: true, force: true });
  cpSync(join(SITE, "src/consent"), join(PUBLIC, "consent"), { recursive: true });
  writeFileSync(join(PUBLIC, "site-actions.js"), siteActionsModule(contract));
  console.log(`built (MCP at ${origin}/mcp, own origin in allowed_peers): public/${NETWORK}.network.json, public/agent-manifest.json, public/runtime/, public/actions/dispatch.js, public/consent/, public/site-actions.js`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), process.env);
}
