// MVP Profile 0.3 public-file/network MUSTs and SpendWrit design rows. Each check returns
// problems ([] = conforming); proven against fixtures by tests/conformance/support.test.ts.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { envVar, type OriginName } from "./origins";
import buyerActions from "../../packages/contracts/site-actions/buyer-actions.json" with { type: "json" };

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
const ours = (u: URL, base: string) =>
  u.origin === new URL(base).origin || isLoopback(u) || /(^|\.)spendwrit[-.]/.test(u.hostname);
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
  if (names[0] !== frontMan) p.push(`first agent is ${names[0]}, not front_man ${frontMan}`);
  if (!tools[0]?.instructions) p.push("front agent has no instructions");
  for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i))) p.push(`duplicate name ${n}`);
  for (const t of tools) {
    if (typeof t?.name !== "string") { p.push("entry without a name"); continue; }
    if ("class" in t) p.push(`${t.name} is a coded (class) tool`);
    if (t.toolbox !== undefined) {
      if (!t.name.startsWith("website_") || !agentTools.includes(t.name.slice(8))) p.push(`${t.name} is a toolbox entry that is not a declared site action`);
      continue;
    }
    if (!t.function?.description) p.push(`${t.name} has no function.description`);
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
      if (typeof v !== "string" || !/^https?:\/\/.+\/[a-z0-9_]+$/.test(v)) p.push(`links.json ${net}.${k} is not a peer-network URL`);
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
/** Design §2.2: published instructions carry no budgets, limits or approver identities. */
export function checkInstructions(s: Site): string[] {
  const p: string[] = [];
  const bad = [/[$€£]\s?\d/, /\b\d[\d,.]*\s?(usd|dollars?|cents?)\b/i, /\b(limit|threshold|cap)\b[^.\n]{0,20}\d/i,
    /[\w.+-]+@[\w-]+\.[\w.]+/, /\bapprov(er|ed by|es)\b[^.\n]{0,15}\b[A-Z][a-z]+ [A-Z][a-z]+/];
  for (const n of s.nets) {
    const net = n.res.json ?? {};
    const texts = [...(net.tools ?? []).map((t: J) => [t?.name, t?.instructions]), ...Object.entries(net.commondefs?.replacement_strings ?? {})];
    for (const [who, text] of texts) for (const re of bad) if (typeof text === "string" && re.test(text)) p.push(`${who}: "${text.match(re)?.[0]}"`);
  }
  return p;
}
/** Design §2.2: spendwrit_buyer = front_desk + four internal agents with their actions. */
export function checkBuyerNetwork(s: Site): string[] {
  const n = s.nets.find((x) => x.entry.name === "spendwrit_buyer");
  if (!n || n.entry.front_man !== "front_desk") return ["no network spendwrit_buyer with front_man front_desk"];
  const by = new Map<string, J>((n.res.json?.tools ?? []).map((t: J) => [t?.name, t]));
  const want: Record<string, string[]> = { front_desk: ["requisition_agent", "quote_collector", "policy_explainer", "receipt_explainer"],
    requisition_agent: ["website_create_requisition", "website_get_request_status"], quote_collector: ["website_request_quotes"],
    policy_explainer: ["website_get_decision"], receipt_explainer: [] };
  return Object.entries(want).flatMap(([a, refs]) =>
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
  if (byok && (byok.protocol !== "https:" || ours(byok, s.base))) p.push(`byok_router ${byok.href} is not a third-party HTTPS router`);
  const peers: string[] = Array.isArray(s.m.allowed_peers) ? s.m.allowed_peers : [];
  for (const sup of ["supplier-a", "supplier-b", "supplier-c"] as const) {
    if (!peers.some((x) => spendwritOrigins(sup, env).includes(x))) p.push(`allowed_peers lacks ${sup}`);
  }
  const known = (["supplier-a", "supplier-b", "supplier-c", "verifier"] as const).flatMap((o) => spendwritOrigins(o, env));
  for (const x of peers) if (!known.includes(x)) p.push(`allowed_peers has unexpected ${x}`);
  return p;
}
/** Design §3 BYOK row: Supplier B's manifest names a router that is not ours. */
export function checkForeignRouter(s: Site): string[] {
  try {
    const u = new URL(s.m.llm_router?.base_url, s.base);
    return u.protocol === "https:" && !ours(u, s.base) ? [] : [`llm_router.base_url ${u.href} is not a foreign router`];
  } catch { return ["llm_router.base_url missing"]; }
}
