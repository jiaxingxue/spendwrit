// Origin gating (docs/DECISIONS.md decision 5). An origin is under test when
// SPENDWRIT_<ORIGIN>_URL is set (a deployed preview or `wrangler pages dev`), or else when
// its site directory exists, in which case its built public directory is served here by a
// small static server that honours Cloudflare Pages `_headers`. The local server has no
// Pages Functions: checks that need /api, /llm or /mcp behaviour need the env URL.
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";

export const ORIGINS = ["buyer", "supplier-a", "supplier-b", "supplier-c", "verifier"] as const;
export type OriginName = (typeof ORIGINS)[number];
export const SKIP_REASON = "origin not built yet (DECISIONS #5)";
export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export type Target =
  | { origin: OriginName; mode: "url"; url: string }
  | { origin: OriginName; mode: "local"; dir: string }
  | { origin: OriginName; mode: "absent"; reason: string };
export const envVar = (o: OriginName) => `SPENDWRIT_${o.toUpperCase().replace("-", "_")}_URL`;
function siteDirs(o: OriginName): string[] {
  if (!o.startsWith("supplier-")) return [`sites/${o}`];
  const letter = o.slice("supplier-".length);
  return [`sites/supplier-${letter}`, `sites/supplier/${letter}`];
}
/** The built public directory of a site: public/, dist/ or the site directory itself. */
function publicDir(siteDir: string): string {
  for (const sub of ["public", "dist"]) {
    if (existsSync(join(siteDir, sub, "agent-manifest.json"))) return join(siteDir, sub);
  }
  return existsSync(join(siteDir, "public")) ? join(siteDir, "public") : siteDir;
}
export function resolveOrigin(o: OriginName, root = REPO_ROOT, env: NodeJS.ProcessEnv = process.env): Target {
  const url = env[envVar(o)];
  if (url) return { origin: o, mode: "url", url: url.endsWith("/") ? url : `${url}/` };
  for (const rel of siteDirs(o)) {
    const dir = join(root, rel);
    if (existsSync(dir) && statSync(dir).isDirectory()) return { origin: o, mode: "local", dir: publicDir(dir) };
  }
  return { origin: o, mode: "absent", reason: SKIP_REASON };
}
type HeaderRule = { re: RegExp; set: [string, string][]; unset: string[] };
/** Parse a Cloudflare Pages `_headers` file: a URL pattern line, then indented `Name: value` or `! Name` lines. */
export function parseHeaders(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const rule = rules.at(-1);
    if (!/^\s/.test(line)) {
      const path = line.trim().replace(/^https?:\/\/[^/]+/, "");
      const src = path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/:[A-Za-z]\w*/g, "[^/]+");
      rules.push({ re: new RegExp(`^${src}$`), set: [], unset: [] });
    } else if (rule && line.trim().startsWith("!")) rule.unset.push(line.trim().slice(1).trim().toLowerCase());
    else if (rule && line.includes(":")) {
      const i = line.indexOf(":");
      rule.set.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}
export function headersFor(rules: HeaderRule[], pathname: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rules.filter((r) => r.re.test(pathname))) {
    for (const [k, v] of r.set) out[k] = out[k] ? `${out[k]}, ${v}` : v;
    for (const k of r.unset) delete out[k];
  }
  return out;
}
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".json": "application/json",
  ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
/** Serve `dir` on 127.0.0.1. `_headers` rules apply to every response, 404s included. */
export async function serveStatic(dir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const rules = existsSync(join(dir, "_headers")) ? parseHeaders(readFileSync(join(dir, "_headers"), "utf8")) : [];
  const server: Server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    let file = join(dir, normalize(pathname).replace(/^(\.\.[/\\])+/, ""));
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    else if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
    const found = file.startsWith(dir) && existsSync(file) && !file.endsWith("_headers");
    res.writeHead(found ? 200 : 404, {
      "content-type": found ? (TYPES[extname(file)] ?? "application/octet-stream") : "text/plain",
      ...headersFor(rules, pathname),
    });
    res.end(found ? readFileSync(file) : "Not found");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((ok) => server.close(() => ok())) };
}
/** Start serving a target that is under test; returns its base URL. */
export async function startTarget(t: Target): Promise<{ url: string; close: () => Promise<void> }> {
  if (t.mode === "absent") throw new Error(t.reason);
  if (t.mode === "url") return { url: t.url, close: async () => {} };
  return serveStatic(t.dir);
}
