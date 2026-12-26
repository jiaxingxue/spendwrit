// MVP Profile 0.3 public-file/network MUSTs and SpendWrit design rows. Each check returns
// problems ([] = conforming); proven against fixtures by tests/conformance/support.test.ts.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { envVar, ORIGINS, type OriginName } from "./origins";
import buyerActions from "../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };
import expected from "../conformance/fixtures/expected.json" with { type: "json" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
export type Res = { status: number; headers: Headers; text: string; url: string; json: J };
export type Net = { entry: J; url: string; res: Res };
export type Site = { origin: OriginName; base: string; dir?: string; manifestRes: Res; m: J; nets: Net[]; links: Res };
export async function get(url: string): Promise<Res> {
  const r = await fetch(url, { redirect: "follow", credentials: "omit" });
  const text = await r.text();
  let json: J;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, headers: r.headers, text, url: r.url, json };
}
export async function loadSite(origin: OriginName, base: string, dir?: string): Promise<Site> {
  const manifestRes = await get(new URL("agent-manifest.json", base).href);
  const m = manifestRes.json ?? {};
  const entries: J[] = Array.isArray(m.networks) ? m.networks : [];
  const nets = await Promise.all(entries.map(async (entry) => {
    const url = new URL(String(entry?.hocon ?? ""), base).href;
    return { entry, url, res: await get(url) };
  }));
  return { origin, base, dir, manifestRes, m, nets, links: await get(new URL("links.json", base).href) };
}
const isObj = (v: unknown): v is Record<string, J> => typeof v === "object" && v !== null && !Array.isArray(v);
const isLoopback = (u: URL) => ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
const isOrigin = (s: unknown) => typeof s === "string" && /^https?:\/\/[^/]+$/.test(s);
/** Origins a SpendWrit site may have: production pages.dev plus any env-configured URL. */
export function spendwritOrigins(o: OriginName, env = process.env): string[] {
  const out = [`https://spendwrit-${o}.pages.dev`];
  if (env[envVar(o)]) out.push(new URL(env[envVar(o)] as string).origin);
  return out;
}
/** Exact configured SpendWrit origins (the site under test plus every configured origin). */
const ours = (u: URL, base: string, env = process.env) =>
  [new URL(base).origin, ...ORIGINS.flatMap((o) => spendwritOrigins(o, env))].includes(u.origin);
export function checkManifest(s: Site): string[] {
  const p: string[] = [];
  const base = new URL(s.base);
  if (base.protocol !== "https:" && !isLoopback(base)) p.push(`served over ${base.protocol}, not HTTPS`);
  if (s.manifestRes.status !== 200 || !isObj(s.manifestRes.json)) return [...p, `agent-manifest.json: status ${s.manifestRes.status}, not a JSON object`];
  if (new URL(s.manifestRes.url).protocol !== base.protocol) p.push("manifest redirected to another scheme");
  if (!s.nets.length) p.push("networks[] is empty");
  for (const [i, n] of s.nets.entries()) {
    for (const f of ["name", "front_man", "hocon"]) if (typeof n.entry?.[f] !== "string" || !n.entry[f]) p.push(`networks[${i}].${f} missing`);
  }
  if (!isObj(s.m.llm_router)) p.push("llm_router missing");
  if (!Array.isArray(s.m.allowed_peers) || !s.m.allowed_peers.every(isOrigin)) p.push("allowed_peers is not a list of origins");
  if (s.m.peer_policy?.mode !== "closed") p.push(`peer_policy.mode is ${JSON.stringify(s.m.peer_policy?.mode)}, not "closed"`);
  const a = s.m.actions;
  if (!isObj(a) || typeof a.module !== "string" || typeof a.bridge !== "string" || !Array.isArray(a.agentTools)) p.push("actions block needs module, bridge and agentTools");
  return p;
}
export async function checkNoActionsJson(s: Site): Promise<string[]> {
  const p: string[] = [];
  const dirs = ["./", ...[s.m.actions?.module, s.m.actions?.bridge].filter((x) => typeof x === "string").map((x) => new URL(".", new URL(x, s.base)).href)];
  for (const d of new Set(dirs.map((d) => new URL(d, s.base).href))) {
    const r = await get(new URL("actions.json", d).href);
    if (r.status === 200 && r.json !== undefined) p.push(`${r.url} is served`);
  }
  if (s.dir) {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : e.name === "actions.json" ? [join(d, e.name)] : []);
    p.push(...walk(s.dir).map((f) => `${f} exists`));
  }
  return p;
}
/** Neuro SAN data model rules for a resolved, data-only network (§2, §2.2, §3.1). */
export function networkProblems(net: J, frontMan: string, agentTools: string[]): string[] {
  if (!isObj(net) || !Array.isArray(net.tools) || !net.tools.length) return ["not a JSON object with a non-empty tools list"];
  const p: string[] = [];
  const tools: J[] = net.tools;
  const names = tools.map((t) => t?.name);
  // As the official checker's network.front_agent: front_man names an agent, not a coded or toolbox tool.
  const front = tools.find((t) => t?.name === frontMan);
  if (!front || "class" in front || front.toolbox !== undefined) p.push(`front_man ${frontMan} is not an agent in the network`);
  else if (!front.instructions) p.push("front agent has no instructions");
  for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i))) p.push(`duplicate name ${n}`);
  for (const t of tools) {
    if (typeof t?.name !== "string") { p.push("entry without a name"); continue; }
    if ("class" in t) p.push(`${t.name} is a coded (class) tool`);
    if (t.toolbox !== undefined) {
      if (!t.name.startsWith("website_") || !agentTools.includes(t.name.slice(8))) p.push(`${t.name} is a toolbox entry that is not a declared site action`);
      continue;
    }
    // The checker's isDescribed: function.description, or a top-level description with no stray top-level parameters.
    if (!(t.function?.description ?? (("parameters" in t) ? "" : t.description))) p.push(`${t.name} has no function.description`);
    if ("parameters" in t) p.push(`${t.name} has top-level parameters outside function`);
    if (!isObj(t.function?.parameters)) p.push(`${t.name} has no function.parameters`);
    for (const ref of Array.isArray(t.tools) ? t.tools : []) {
      const ok = typeof ref === "string"
        ? names.includes(ref) || /^https?:\/\//.test(ref) || (ref.startsWith("website_") && agentTools.includes(ref.slice(8)))
        : isObj(ref) && typeof ref.url === "string";
      if (!ok) p.push(`${t.name} references unknown tool ${JSON.stringify(ref)}`);
    }
  }
  const walk = (v: J, path: string): void => {
    if (typeof v === "string" && v.includes("${")) p.push(`${path} has an unresolved substitution`);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
      if (k === "include" || k.startsWith("include ")) p.push(`${path}.${k} is an include`);
      walk(x, `${path}.${k}`);
    }
  };
  walk(net, "$");
  return p;
}
/** SpendWrit design §2.2 (not a spec MUST; the reference runtime starts at the first agent): front agent first. */
export const checkFrontFirst = (s: Site): string[] => s.nets.flatMap((n) =>
  n.res.json?.tools?.[0]?.name === n.entry.front_man ? [] : [`${n.entry.name}: first agent is ${n.res.json?.tools?.[0]?.name}, not front_man ${n.entry.front_man}`]);
export function checkNetworks(s: Site): string[] {
  return s.nets.flatMap((n) => {
    if (n.res.status !== 200) return [`${n.url}: status ${n.res.status}`];
    return networkProblems(n.res.json, n.entry.front_man, s.m.actions?.agentTools ?? []).map((x) => `${n.entry.name}: ${x}`);
  });
}
export function checkLinks(s: Site): string[] {
  const j = s.links.json;
  if (s.links.status !== 200 || !isObj(j) || j.version !== 1 || !isObj(j.networks)) return ["links.json is not {version: 1, networks: {...}}"];
  const p: string[] = [];
  for (const n of s.nets) if (!isObj(j.networks[n.entry.name])) p.push(`links.json has no entry for ${n.entry.name}`);
  for (const [net, map] of Object.entries(j.networks)) {
    if (!s.nets.some((n) => n.entry.name === net)) p.push(`links.json names unknown network ${net}`);
    for (const [k, v] of Object.entries(isObj(map) ? map : {})) {
      // §3.3: a concrete peer-network URL (full http(s), as the checker's peerProblem; http only on loopback).
      let u: URL | undefined;
      try { u = new URL(String(v)); } catch { /* not absolute */ }
      if (typeof v !== "string" || !u || !(u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u)))) p.push(`links.json ${net}.${k} is not a peer-network URL`);
    }
  }
  return p;
}
/** Design §2.2: one network name in file name, manifest, URL and links.json. */
export function checkNames(s: Site): string[] {
  const p: string[] = [];
  for (const n of s.nets) {
    const name = n.entry.name;
    if (!/^[a-z0-9_]+$/.test(String(name))) p.push(`network name ${name} is not snake_case`);
    if (!n.url.endsWith(`/${name}.network.json`)) p.push(`${name} is published at ${n.url}, not ${name}.network.json`);
    if (!isObj(s.links.json?.networks?.[name])) p.push(`${name} missing from links.json`);
    for (const e of s.m.linking?.exports ?? []) {
      if (e.front_man === n.entry.front_man && (e.network !== name || e.url !== name)) p.push(`linking.exports for ${name} names ${e.network}/${e.url}`);
    }
  }
  return p;
}
const bridgeUrl = (s: Site) => new URL(String(s.m.actions?.bridge ?? "bridge/action-bridge.html"), s.base).href;
const htmlUrls = (s: Site) => [s.base, bridgeUrl(s)];
export async function checkBridge(s: Site): Promise<string[]> {
  const r = await get(bridgeUrl(s));
  return r.status === 200 && /text\/html/.test(r.headers.get("content-type") ?? "") ? [] : [`bridge page: status ${r.status}`];
}
/** §3.3/§3.4: CORS on public agent files only, never on HTML or business endpoints. */
export async function checkCors(s: Site): Promise<string[]> {
  const p: string[] = [];
  const acao = (r: Res) => r.headers.get("access-control-allow-origin");
  const pub = [s.manifestRes, s.links, ...s.nets.map((n) => n.res)];
  for (const f of ["agent-mcp.json", ".well-known/nsdeploy.json", ".well-known/nsdeploy-agent.json", ".well-known/agent-card.json"]) {
    const r = await get(new URL(f, s.base).href);
    if (r.status === 200) pub.push(r);
  }
  for (const r of pub) if (acao(r) !== "*") p.push(`${r.url} lacks Access-Control-Allow-Origin: *`);
  for (const u of [...htmlUrls(s), new URL("api/requests/00000000-0000-4000-8000-000000000000/status", s.base).href]) {
    const r = await get(u);
    if (acao(r) !== null) p.push(`${u} sends Access-Control-Allow-Origin: ${acao(r)}`);
  }
  return p;
}
const SAFE_SCRIPT = /^('self'|'none'|'strict-dynamic'|'wasm-unsafe-eval'|'nonce-[^']+'|'sha(256|384|512)-[^']+')$/;
/** §4 threat boundary, design §4: strict CSP on HTML, no third-party script sources. */
export async function checkCsp(s: Site): Promise<string[]> {
  const p: string[] = [];
  for (const u of htmlUrls(s)) {
    const csp = (await get(u)).headers.get("content-security-policy");
    if (!csp) { p.push(`${u} has no Content-Security-Policy header`); continue; }
    const d = new Map(csp.split(";").map((x) => x.trim().split(/\s+/)).filter((x) => x[0]).map(([k, ...v]) => [k!.toLowerCase(), v]));
    const script = d.get("script-src") ?? d.get("default-src");
    if (!script) p.push(`${u}: no script-src or default-src`);
    for (const [name, list, extra] of [["script-src", script, null], ["script-src-elem", d.get("script-src-elem"), null], ["worker-src", d.get("worker-src"), "blob:"]] as const) {
      for (const t of list ?? []) if (!SAFE_SCRIPT.test(t) && t !== extra) p.push(`${u}: ${name} allows ${t}`);
    }
    if ((d.get("object-src") ?? d.get("default-src"))?.join(" ") !== "'none'") p.push(`${u}: object-src is not 'none'`);
  }
  return p;
}
/** Design §2.2: published instructions and descriptions carry no budgets, limits or approver identities. */
export function checkInstructions(s: Site): string[] {
  const p: string[] = [];
  const bad = expected.forbiddenText.map((x) => new RegExp(x[0]!, x[1]));
  const scan = (text: unknown, who: string) => {
    for (const re of bad) if (typeof text === "string" && re.test(text)) p.push(`${who}: "${text.match(re)?.[0]}"`);
  };
  const walk = (v: J, path: string, prose: boolean): void => {
    if (prose) scan(v, path);
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, false));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, /description|instructions|replacement_strings/.test(k) || path.endsWith("replacement_strings"));
  };
  for (const n of s.nets) { scan(n.entry.description, `manifest ${n.entry.name}.description`); walk(n.res.json, n.entry.name, false); }
  return p;
}
/** Design §2.2: spendwrit_buyer = front_desk + four internal agents with their actions. */
export function checkBuyerNetwork(s: Site): string[] {
  const n = s.nets.find((x) => x.entry.name === "spendwrit_buyer");
  if (!n || n.entry.front_man !== "front_desk") return ["no network spendwrit_buyer with front_man front_desk"];
  const by = new Map<string, J>((n.res.json?.tools ?? []).map((t: J) => [t?.name, t]));
  return Object.entries(expected.buyerGraph).flatMap(([a, refs]) =>
    !by.has(a) ? [`agent ${a} missing`] : refs.filter((r) => !(by.get(a).tools ?? []).includes(r)).map((r) => `${a} does not call ${r}`));
}
export function checkBuyerActions(s: Site): string[] {
  return JSON.stringify(s.m.actions) === JSON.stringify(buyerActions.actions) ? [] : ["manifest actions differ from packages/contracts/site-actions/buyer-actions.json"];
}
/** Design §3 (default inference, BYOK, peers). */
export function checkBuyerRouterAndPeers(s: Site, env = process.env): string[] {
  const p: string[] = [];
  const r = s.m.llm_router ?? {};
  const origin = new URL(s.base).origin;
  if (typeof r.base_url !== "string" || new URL(r.base_url, s.base).href !== `${origin}/llm/default`) p.push(`llm_router.base_url ${r.base_url} is not same-origin /llm/default`);
  if (r.publisher_funded !== true) p.push("llm_router.publisher_funded is not true");
  let byok: URL | undefined;
  try { byok = new URL(r.byok_router); } catch { p.push("llm_router.byok_router is not an absolute URL"); }
  if (byok && (byok.protocol !== "https:" || ours(byok, s.base, env))) p.push(`byok_router ${byok.href} is not a third-party HTTPS router`);
  const peers: string[] = Array.isArray(s.m.allowed_peers) ? s.m.allowed_peers : [];
  for (const sup of ["supplier-a", "supplier-b", "supplier-c"] as const) {
    if (!peers.some((x) => spendwritOrigins(sup, env).includes(x))) p.push(`allowed_peers lacks ${sup}`);
  }
  const known = (["supplier-a", "supplier-b", "supplier-c", "verifier"] as const).flatMap((o) => spendwritOrigins(o, env));
  // P-WS7-1 (approved by Chris, 24 Dec): the buyer's own origin, for its same-origin MCP 2026-07-28
  // server, may be listed once, as an exact string match; anything else (or a second own entry)
  // stays unexpected. A deployed site (preview or production) must list exactly the origin it is
  // served from, once; a missing own entry fails too. Each deploy builds with SITE_ORIGIN = that
  // origin (.github/scripts/deploy.mjs), so a preview listing production is refused. Local dev only: a loopback site serves the
  // committed default build, which names the production origin (or the configured buyer URL)
  // because a 127.0.0.1 port is not a deploy origin, so those are accepted there as well.
  const own = isLoopback(new URL(s.base)) ? [origin, ...spendwritOrigins("buyer", env)] : [origin];
  let ownSeen = false;
  for (const x of peers) {
    if (known.includes(x)) continue;
    if (own.includes(x) && !ownSeen) ownSeen = true;
    else p.push(`allowed_peers has unexpected ${x}`);
  }
  // Exactly once, not at most once: the site's MCP server needs its own origin listed.
  if (!ownSeen) p.push(`allowed_peers lacks the site's own origin ${isLoopback(new URL(s.base)) ? `(one of ${own.join(", ")})` : origin}`);
  return p;
}
/** Design §3 BYOK row: Supplier B's manifest names a router that is not ours. */
export function checkForeignRouter(s: Site, env = process.env): string[] {
  try {
    const u = new URL(s.m.llm_router?.base_url, s.base);
    return u.protocol === "https:" && !ours(u, s.base, env) ? [] : [`llm_router.base_url ${u.href} is not a foreign router`];
  } catch { return ["llm_router.base_url missing"]; }
}

type Check = (s: Site) => string[] | Promise<string[]>;
/** Every per-origin check: [title naming the spec or design row, check, the one origin it applies to (all if omitted)]. */
export const CHECKS: [string, Check, OriginName?][] = [
  ["§3.3 agent-manifest.json: HTTPS, networks[] name/front_man/hocon, llm_router, allowed_peers, peer_policy closed, actions block", checkManifest],
  ["design §3 Files row: no actions.json anywhere (actions live in the manifest)", checkNoActionsJson],
  ["§2, §2.2, §3.1 resolved network JSON follows the Neuro SAN data model (front_man is an agent, unique names, references exist, no class tools, no includes)", checkNetworks],
  ["SpendWrit design §2.2 (not a spec MUST): the front agent is listed first", checkFrontFirst],
  ["§3.3 links.json is the publisher's peer-network link map", checkLinks],
  ["design §2.2 network name identical in file name, manifest, URL and links.json", checkNames],
  ["design §3 Every origin row: action bridge page is served", checkBridge],
  ["§3.3, §3.4 Access-Control-Allow-Origin: * on public agent files only, never on HTML or /api", checkCors],
  ["§4 threat boundary, design §4: strict CSP on HTML with no third-party script sources", checkCsp],
  ["design §2.2 network spendwrit_buyer: front_desk + requisition_agent, quote_collector, policy_explainer, receipt_explainer", checkBuyerNetwork, "buyer"],
  ["design §2.2 agent instructions and descriptions hold no dollar amounts, limits or approver identities", checkInstructions, "buyer"],
  ["design §3 Site actions row: manifest actions equal packages/contracts/site-actions/buyer-actions.json", checkBuyerActions, "buyer"],
  ["design §3 Default inference/BYOK/Peers rows: same-origin /llm/default, publisher_funded, third-party byok_router, allowed_peers = suppliers (+ verifier, + its own origin once, P-WS7-1)", (s) => checkBuyerRouterAndPeers(s), "buyer"],
  ["design §3 BYOK row, §4 router-only disclosure: Supplier B's manifest names a foreign router", (s) => checkForeignRouter(s), "supplier-b"],
];
