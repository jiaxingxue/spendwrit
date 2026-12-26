// Reads a wrangler config (TOML, JSON or JSONC) as data and decides whether its
// [env.preview] is safe to deploy with the preview token. Nothing is executed.
//
// The TOML reader covers what wrangler configs use: [tables], [[array
// tables]], dotted and quoted keys, basic and literal strings, numbers,
// booleans, inline arrays and inline tables. Anything else throws, and a
// config that can't be read is never deployed as a preview (fail closed).

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Binding tables whose identity says which data or route a Worker uses. */
export const BINDING_KINDS = {
  d1_databases: ["database_id", "database_name"],
  kv_namespaces: ["id"],
  r2_buckets: ["bucket_name"],
  durable_objects: ["script_name"],
  queues: ["queue"],
  vectorize: ["index_name"],
  hyperdrive: ["id"],
  analytics_engine_datasets: ["dataset"]
};

function fail(msg, lineNo) {
  throw new Error(`TOML line ${lineNo}: ${msg}`);
}

class Cursor {
  constructor(text, lineNo) {
    this.s = text;
    this.i = 0;
    this.lineNo = lineNo;
  }
  ws() {
    while (this.i < this.s.length && /[ \t]/.test(this.s[this.i])) this.i += 1;
  }
  peek() {
    return this.s[this.i];
  }
  eat(ch) {
    this.ws();
    if (this.s[this.i] !== ch) fail(`expected "${ch}"`, this.lineNo);
    this.i += 1;
  }
  rest() {
    return this.s.slice(this.i);
  }
}

function parseString(c) {
  const q = c.peek();
  if (c.s.startsWith(q.repeat(3), c.i)) fail("multi-line strings are not supported", c.lineNo);
  c.i += 1;
  let out = "";
  while (c.i < c.s.length) {
    const ch = c.s[c.i];
    if (ch === q) {
      c.i += 1;
      return out;
    }
    if (ch === "\\" && q === '"') {
      const n = c.s[c.i + 1];
      const map = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", b: "\b", f: "\f" };
      if (n in map) {
        out += map[n];
        c.i += 2;
        continue;
      }
      if (n === "u" || n === "U") {
        const len = n === "u" ? 4 : 8;
        const hex = c.s.slice(c.i + 2, c.i + 2 + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) fail("bad unicode escape", c.lineNo);
        out += String.fromCodePoint(parseInt(hex, 16));
        c.i += 2 + len;
        continue;
      }
      fail("bad escape", c.lineNo);
    }
    out += ch;
    c.i += 1;
  }
  return fail("unterminated string", c.lineNo);
}

function parseKey(c) {
  const parts = [];
  for (;;) {
    c.ws();
    const ch = c.peek();
    if (ch === '"' || ch === "'") parts.push(parseString(c));
    else {
      const m = /^[A-Za-z0-9_-]+/.exec(c.rest());
      if (!m) fail("bad key", c.lineNo);
      parts.push(m[0]);
      c.i += m[0].length;
    }
    c.ws();
    if (c.peek() !== ".") return parts;
    c.i += 1;
  }
}

function parseValue(c) {
  c.ws();
  const ch = c.peek();
  if (ch === '"' || ch === "'") return parseString(c);
  if (ch === "[") {
    c.i += 1;
    const arr = [];
    for (;;) {
      skipBlank(c);
      if (c.peek() === "]") {
        c.i += 1;
        return arr;
      }
      arr.push(parseValue(c));
      skipBlank(c);
      if (c.peek() === ",") c.i += 1;
      else if (c.peek() !== "]") fail("expected , or ] in array", c.lineNo);
    }
  }
  if (ch === "{") {
    c.i += 1;
    const obj = {};
    c.ws();
    if (c.peek() === "}") {
      c.i += 1;
      return obj;
    }
    for (;;) {
      const key = parseKey(c);
      c.eat("=");
      setPath(obj, key, parseValue(c), c.lineNo);
      c.ws();
      if (c.peek() === ",") c.i += 1;
      else if (c.peek() === "}") {
        c.i += 1;
        return obj;
      } else fail("expected , or } in inline table", c.lineNo);
    }
  }
  const m = /^(true|false|[+-]?(?:\d[\d_]*)(?:\.\d+)?(?:[eE][+-]?\d+)?|\d{4}-\d{2}-\d{2}[^\s,\]}#]*)/.exec(c.rest());
  if (!m) fail("unsupported value", c.lineNo);
  c.i += m[0].length;
  if (m[0] === "true") return true;
  if (m[0] === "false") return false;
  if (/^\d{4}-\d{2}-\d{2}/.test(m[0])) return m[0];
  return Number(m[0].replace(/_/g, ""));
}

// Multi-line arrays: the caller joins lines before parsing, so blanks here are
// spaces, tabs, newlines and comments.
function skipBlank(c) {
  for (;;) {
    while (c.i < c.s.length && /[ \t\r\n]/.test(c.s[c.i])) c.i += 1;
    if (c.peek() === "#") {
      while (c.i < c.s.length && c.s[c.i] !== "\n") c.i += 1;
    } else return;
  }
}

function setPath(obj, keys, value, lineNo) {
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (o[k] === undefined) o[k] = {};
    if (typeof o[k] !== "object" || Array.isArray(o[k])) fail(`key ${keys.join(".")} conflicts`, lineNo);
    o = o[k];
  }
  const last = keys[keys.length - 1];
  if (Object.prototype.hasOwnProperty.call(o, last)) fail(`duplicate key ${keys.join(".")}`, lineNo);
  o[last] = value;
}

function tableAt(root, keys, isArray, lineNo) {
  let o = root;
  keys.forEach((k, idx) => {
    const lastKey = idx === keys.length - 1;
    if (lastKey && isArray) {
      if (o[k] === undefined) o[k] = [];
      if (!Array.isArray(o[k])) fail(`${keys.join(".")} is not an array of tables`, lineNo);
      o[k].push({});
      o = o[k][o[k].length - 1];
      return;
    }
    if (o[k] === undefined) o[k] = {};
    if (Array.isArray(o[k])) o = o[k][o[k].length - 1];
    else if (typeof o[k] === "object") o = o[k];
    else fail(`${keys.join(".")} is not a table`, lineNo);
  });
  return o;
}

/** Brackets still open (outside strings and comments) in a line. */
function openBrackets(line) {
  let depth = 0;
  let q = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (q) {
      if (ch === "\\" && q === '"') i += 1;
      else if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === "#") {
      while (i + 1 < line.length && line[i + 1] !== "\n") i += 1;
    } else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

/** Parse the TOML subset wrangler configs use. Throws on anything else. */
export function parseToml(text) {
  const root = {};
  let current = root;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let n = 0; n < lines.length; n += 1) {
    const lineNo = n + 1;
    let line = lines[n];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^\[\[/.test(trimmed) || /^\[/.test(trimmed)) {
      const isArray = trimmed.startsWith("[[");
      const c = new Cursor(trimmed, lineNo);
      c.i = isArray ? 2 : 1;
      const keys = parseKey(c);
      c.eat("]");
      if (isArray) c.eat("]");
      c.ws();
      if (c.i < c.s.length && c.peek() !== "#") fail("text after table header", lineNo);
      current = tableAt(root, keys, isArray, lineNo);
      continue;
    }
    // A value may span lines (multi-line arrays / inline tables).
    let depth = openBrackets(line);
    while (depth > 0 && n + 1 < lines.length) {
      n += 1;
      line += `\n${lines[n]}`;
      depth = openBrackets(line);
    }
    const c = new Cursor(line, lineNo);
    const key = parseKey(c);
    c.eat("=");
    const value = parseValue(c);
    skipBlank(c);
    if (c.i < c.s.length) fail("text after value", lineNo);
    setPath(current, key, value, lineNo);
  }
  return root;
}

/** Strip // and /* *\/ comments and trailing commas from JSONC, respecting strings. */
export function stripJsonc(text) {
  let out = "";
  let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (ch === '"') q = false;
    } else if (ch === '"') {
      q = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated comment");
      i = end + 1;
    } else out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Parse a wrangler config by file name. */
export function parseWranglerConfig(text, fileName) {
  if (/\.jsonc?$/.test(fileName)) {
    const v = JSON.parse(stripJsonc(text));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("config is not an object");
    return v;
  }
  return parseToml(text);
}

function routeKeys(cfg) {
  const out = new Set();
  const add = (r) => {
    if (typeof r === "string") out.add(r);
    else if (r && typeof r === "object" && typeof r.pattern === "string") out.add(r.pattern);
  };
  add(cfg.route);
  for (const r of Array.isArray(cfg.routes) ? cfg.routes : []) add(r);
  return out;
}

/** "kind field=value" strings identifying the data each binding points at. */
function bindingIdentities(cfg) {
  const out = new Set();
  for (const [kind, fields] of Object.entries(BINDING_KINDS)) {
    const list = kind === "durable_objects" ? cfg.durable_objects?.bindings : cfg[kind];
    if (!Array.isArray(list)) continue;
    for (const b of list) {
      for (const f of fields) if (b && typeof b[f] === "string" && b[f] !== "") out.add(`${kind} ${f}=${b[f]}`);
    }
  }
  return out;
}

function bindingKinds(cfg) {
  return Object.keys(BINDING_KINDS).filter((kind) => {
    const list = kind === "durable_objects" ? cfg.durable_objects?.bindings : cfg[kind];
    return Array.isArray(list) && list.length > 0;
  });
}

/**
 * Whether [env.preview] may be deployed with the preview token.
 * Wrangler does not inherit bindings into an environment, so a preview has
 * only the bindings [env.preview] declares. Rules:
 *   - [env.preview] must exist;
 *   - every binding kind the top level declares (D1, KV, R2, Durable Objects,
 *     queues, ...) must be declared again under [env.preview];
 *   - if production pins a D1 database_id, every preview D1 pins its own;
 *   - no preview binding may point at the same data as production (same D1
 *     database_id/name, KV id, R2 bucket, queue, ...), and no Durable Object
 *     may name a production Worker as its script_name;
 *   - no service binding may point at a production Worker;
 *   - no preview route may equal a production route.
 * @param {Record<string, any>} cfg  parsed config
 * @param {Set<string>} [productionWorkers]  production Worker names (targets.json)
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function previewSafety(cfg, productionWorkers = new Set()) {
  const preview = cfg?.env?.preview;
  if (!preview || typeof preview !== "object") return { ok: false, reason: "no [env.preview] in its wrangler config, so a preview would overwrite production" };
  const missing = bindingKinds(cfg).filter((k) => !bindingKinds(preview).includes(k));
  if (missing.length > 0) return { ok: false, reason: `[env.preview] does not declare its own ${missing.join(", ")}` };
  // A production D1 pinned by database_id needs a preview D1 pinned by its own database_id, so
  // the preview never resolves a database by name alone.
  const prodD1Ids = (Array.isArray(cfg.d1_databases) ? cfg.d1_databases : []).some((d) => typeof d?.database_id === "string" && d.database_id !== "");
  const unpinned = (Array.isArray(preview.d1_databases) ? preview.d1_databases : []).filter((d) => !(typeof d?.database_id === "string" && d.database_id !== ""));
  if (prodD1Ids && unpinned.length > 0) return { ok: false, reason: `[env.preview] D1 ${unpinned.map((d) => d?.binding).join(", ")} has no database_id of its own` };
  const prod = bindingIdentities(cfg);
  const shared = [...bindingIdentities(preview)].filter((id) => prod.has(id));
  if (shared.length > 0) return { ok: false, reason: `[env.preview] shares production data: ${shared.join("; ")}` };
  const prodScripts = new Set([...productionWorkers, ...(typeof cfg.name === "string" ? [cfg.name] : [])]);
  if (preview.name !== undefined && (typeof preview.name !== "string" || prodScripts.has(preview.name) || !preview.name.endsWith("-preview")))
    return { ok: false, reason: `[env.preview] name ${JSON.stringify(preview.name)} must end in -preview and must not be a production Worker` };
  const doScripts = (preview.durable_objects?.bindings ?? []).map((b) => b?.script_name).filter((s) => typeof s === "string" && prodScripts.has(s));
  if (doScripts.length > 0) return { ok: false, reason: `[env.preview] Durable Objects use production Worker ${doScripts.join(", ")}` };
  const services = (Array.isArray(preview.services) ? preview.services : []).map((b) => b?.service).filter((s) => typeof s === "string" && prodScripts.has(s));
  if (services.length > 0) return { ok: false, reason: `[env.preview] service binding points at production Worker ${services.join(", ")} (use <name>-preview)` };
  const prodRoutes = routeKeys(cfg);
  const sameRoutes = [...routeKeys(preview)].filter((r) => prodRoutes.has(r));
  if (sameRoutes.length > 0) return { ok: false, reason: `[env.preview] reuses production route ${sameRoutes.join(", ")}` };
  return { ok: true, reason: null };
}

const nonEmpty = (v) => typeof v === "string" && v !== "";

/**
 * Whether every [env.preview] D1 binding is a pinned preview database (targets.json).
 * Fail closed: each binding needs a database_name and database_id, the pair must equal one of
 * previewD1 exactly, and neither may equal any production D1 name or ID, from productionD1
 * (repo-wide) or the config's own top level. No pins means no preview D1 is accepted.
 * @param {Record<string, any>} cfg  parsed config
 * @param {{ previewD1?: { database_name: string, database_id: string }[], productionD1?: { database_name: string, database_id: string }[] }} [pins]
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function previewD1Pinned(cfg, pins = {}) {
  const list = cfg?.env?.preview?.d1_databases;
  if (list === undefined) return { ok: true, reason: null };
  if (!Array.isArray(list)) return { ok: false, reason: "[env.preview] d1_databases is not a list" };
  const prodNames = new Set();
  const prodIds = new Set();
  for (const d of [...(pins.productionD1 ?? []), ...(Array.isArray(cfg.d1_databases) ? cfg.d1_databases : [])]) {
    if (nonEmpty(d?.database_name)) prodNames.add(d.database_name);
    if (nonEmpty(d?.database_id)) prodIds.add(d.database_id);
  }
  const allowed = pins.previewD1 ?? [];
  for (const d of list) {
    const label = `[env.preview] D1 ${d?.binding ?? "(no binding)"}`;
    if (!nonEmpty(d?.database_name) || !nonEmpty(d?.database_id)) return { ok: false, reason: `${label} must set both database_name and database_id` };
    if (prodNames.has(d.database_name) || prodIds.has(d.database_id)) return { ok: false, reason: `${label} is a production D1 database (${d.database_name} ${d.database_id})` };
    if (!allowed.some((a) => a.database_name === d.database_name && a.database_id === d.database_id))
      return { ok: false, reason: `${label} (${d.database_name} ${d.database_id}) is not a pinned preview database (previewD1 in targets.json)` };
  }
  return { ok: true, reason: null };
}

/**
 * previewSafety and previewD1Pinned for a config file; unreadable or unparseable configs are
 * refused.
 */
export function previewSafetyOfFile(configPath, productionWorkers, d1Pins = {}) {
  if (!existsSync(configPath)) return { ok: false, reason: "config file missing" };
  try {
    const cfg = parseWranglerConfig(readFileSync(configPath, "utf8"), configPath);
    const safety = previewSafety(cfg, productionWorkers);
    return safety.ok ? previewD1Pinned(cfg, d1Pins) : safety;
  } catch (err) {
    return { ok: false, reason: `config could not be read (${err.message}), so no preview` };
  }
}

/** The wrangler config files a Pages site may carry, in the order wrangler reads them. */
export const PAGES_CONFIG_FILES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"];

function serviceList(v, where) {
  if (v === undefined) return { list: undefined, reason: null };
  if (!Array.isArray(v)) return { list: null, reason: `${where} services is not a list` };
  for (const b of v) {
    if (!b || typeof b !== "object" || !nonEmpty(b.binding) || !nonEmpty(b.service)) return { list: null, reason: `${where} has a service binding without a binding and service name` };
    if (b.environment !== undefined) return { list: null, reason: `${where} service binding ${b.binding} sets "environment"; name the Worker itself instead` };
  }
  return { list: v, reason: null };
}

/**
 * A Pages config's Durable Object bindings at one level, as { binding, service } pairs (service =
 * script_name) so they go through the same rules as service bindings. Fail closed: Pages can't
 * host a Durable Object class (Cloudflare, "Pages Functions: Configuration"), so every binding
 * must name the Worker that exports it in script_name; "environment" is refused as for services.
 */
function durableObjectList(v, where) {
  if (v === undefined) return { list: undefined, reason: null };
  if (!v || typeof v !== "object" || Array.isArray(v)) return { list: null, reason: `${where} durable_objects is not a table` };
  if (v.bindings === undefined) return { list: undefined, reason: null };
  if (!Array.isArray(v.bindings)) return { list: null, reason: `${where} durable_objects.bindings is not a list` };
  const list = [];
  for (const b of v.bindings) {
    if (!b || typeof b !== "object" || !nonEmpty(b.name) || !nonEmpty(b.class_name)) return { list: null, reason: `${where} has a Durable Object binding without a name and class_name` };
    if (!nonEmpty(b.script_name)) return { list: null, reason: `${where} Durable Object binding ${b.name} has no script_name; a Pages project can't host the class, so name the Worker that exports it` };
    if (b.environment !== undefined) return { list: null, reason: `${where} Durable Object binding ${b.name} sets "environment"; name the Worker itself instead` };
    list.push({ binding: b.name, service: b.script_name });
  }
  return { list, reason: null };
}

/**
 * The bindings-to-Workers rules for one binding kind (service bindings or Durable Object
 * script_names), given its top-level, [env.production] and [env.preview] lists.
 */
function workerBindingSafety(kind, top, prodEnv, prevEnv, mode, productionWorkers, previewWorkers) {
  const label = kind === "services" ? "service binding" : "Durable Object binding";
  const envKey = kind === "services" ? "[[env.preview.services]]" : "[[env.preview.durable_objects.bindings]]";
  const what = kind === "services" ? "service bindings" : "Durable Object bindings";
  for (const s of [top, prodEnv, prevEnv]) if (s.reason) return { ok: false, reason: s.reason };
  if (mode === "production") {
    const named = [...(top.list ?? []), ...(prodEnv.list ?? [])].filter((b) => b.service.endsWith("-preview"));
    if (named.length > 0) return { ok: false, reason: `production ${label} ${named.map((b) => `${b.binding} -> ${b.service}`).join(", ")} names a -preview Worker` };
    const used = prodEnv.list ?? top.list ?? [];
    const unknown = used.filter((b) => !productionWorkers.has(b.service));
    if (unknown.length > 0) return { ok: false, reason: `production ${label} ${unknown.map((b) => `${b.binding} -> ${b.service}`).join(", ")} is not a production Worker in targets.json` };
    return { ok: true, reason: null };
  }
  if (prevEnv.list === undefined && top.list !== undefined && top.list.length > 0)
    return { ok: false, reason: `the top-level ${what} would apply to previews too; declare ${envKey} bound to <name>-preview` };
  const allowed = new Set([...productionWorkers].map((w) => `${w}-preview`));
  const bad = (prevEnv.list ?? []).filter((b) => productionWorkers.has(b.service) || !allowed.has(b.service));
  if (bad.length > 0) return { ok: false, reason: `[env.preview] ${label} ${bad.map((b) => `${b.binding} -> ${b.service}`).join(", ")} must name <production Worker>-preview` };
  const notDeployed = previewWorkers ? (prevEnv.list ?? []).filter((b) => !previewWorkers.has(b.service)) : [];
  if (notDeployed.length > 0) return { ok: false, reason: `[env.preview] ${label} ${notDeployed.map((b) => `${b.binding} -> ${b.service}`).join(", ")} names a Worker this preview does not deploy` };
  return { ok: true, reason: null };
}

/**
 * Whether a Pages site's bindings to Workers are safe for one deploy mode: service bindings
 * (`services`) and Durable Object bindings (`durable_objects.bindings`, by script_name). Fail
 * closed. Pages has only two environments: [env.production] / [env.preview] override the top
 * level, and without an override the top level applies to both (Cloudflare, "Pages Functions:
 * Configuration"). For each kind on its own:
 *   - production: the bindings production uses ([env.production], else the top level) must each
 *     name a production Worker (targets.json); no name in the top level or [env.production] may
 *     end in -preview;
 *   - preview: the bindings previews use ([env.preview], else the top level, which is then
 *     refused) must each name <production Worker>-preview, never a production Worker.
 * A Durable Object binding without script_name is refused (Pages can't host the class).
 * @param {Record<string, any>} cfg  parsed Pages config
 * @param {"preview" | "production"} mode
 * @param {Set<string>} productionWorkers  production Worker names (targets.json)
 * @param {Set<string>} [previewWorkers]  preview only: the <name>-preview Workers this preview
 *   deploys; when given, every preview binding must name one of them
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function pagesServiceSafety(cfg, mode, productionWorkers = new Set(), previewWorkers) {
  if (mode !== "production" && mode !== "preview") return { ok: false, reason: `unknown deploy mode ${mode}` };
  const services = workerBindingSafety(
    "services",
    serviceList(cfg?.services, "the top level"),
    serviceList(cfg?.env?.production?.services, "[env.production]"),
    serviceList(cfg?.env?.preview?.services, "[env.preview]"),
    mode, productionWorkers, previewWorkers,
  );
  if (!services.ok) return services;
  return workerBindingSafety(
    "durable_objects",
    durableObjectList(cfg?.durable_objects, "the top level"),
    durableObjectList(cfg?.env?.production?.durable_objects, "[env.production]"),
    durableObjectList(cfg?.env?.preview?.durable_objects, "[env.preview]"),
    mode, productionWorkers, previewWorkers,
  );
}

/**
 * Wrangler's redirected config, relative to a directory. `wrangler pages deploy` looks for it in
 * its working directory and every parent and, if found, uses the config it points to instead of
 * wrangler.{json,jsonc,toml} (wrangler 4.176.0, findRedirectedWranglerConfig). Pages refuses
 * `--config`, so the only safe answer is to refuse any redirect at all.
 */
export const REDIRECT_CONFIG = ".wrangler/deploy/config.json";

/** dir and each parent up to the filesystem root, the way wrangler walks them. */
function selfAndParents(dir) {
  const out = [];
  for (let d = path.resolve(dir); ; ) {
    out.push(d);
    const up = path.dirname(d);
    if (up === d) return out;
    d = up;
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Every REDIRECT_CONFIG in dir or a parent of it (anything at that path counts, file or not). */
export function redirectsAbove(dir) {
  return selfAndParents(dir)
    .map((d) => path.join(d, REDIRECT_CONFIG))
    .filter((p) => existsSync(p));
}

/** Every REDIRECT_CONFIG at any depth under dir (symlinked directories are checked, not entered). */
export function redirectsBelow(dir) {
  const found = [];
  const visit = (d) => {
    if (existsSync(path.join(d, REDIRECT_CONFIG))) found.push(path.join(d, REDIRECT_CONFIG));
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !lstatSync(path.join(d, e.name)).isSymbolicLink()) visit(path.join(d, e.name));
  };
  if (existsSync(dir)) visit(path.resolve(dir));
  return found;
}

/**
 * The config `wrangler pages deploy` reads from cwd `dir` when no redirect exists: for each name
 * in PAGES_CONFIG_FILES order, dir and then every parent (so a wrangler.json in a parent wins over
 * a wrangler.toml in dir, as in wrangler). Undefined when there is none.
 */
export function pagesConfigFor(dir) {
  for (const name of PAGES_CONFIG_FILES) for (const d of selfAndParents(dir)) if (isFile(path.join(d, name))) return path.join(d, name);
  return undefined;
}

/**
 * pagesServiceSafety for a Pages site directory, checking exactly the config wrangler will use
 * when deploying from it. Fail closed: a redirected config (REDIRECT_CONFIG) in the directory or
 * any parent, more than one config file in the directory, or a config that can't be read is
 * refused. A config in a parent directory is checked like the site's own. No config anywhere:
 * nothing is bound, safe.
 */
export function pagesServiceSafetyOfDir(siteDir, mode, productionWorkers, previewWorkers) {
  const redirects = redirectsAbove(siteDir);
  if (redirects.length > 0)
    return { ok: false, reason: `wrangler would follow a redirected config (${redirects.map((r) => path.relative(siteDir, r) || r).join(", ")}) instead of the one checked here; remove it` };
  const local = PAGES_CONFIG_FILES.filter((f) => existsSync(path.join(siteDir, f)));
  if (local.length > 1) return { ok: false, reason: `more than one wrangler config (${local.join(", ")})` };
  const configPath = pagesConfigFor(siteDir);
  if (configPath === undefined) return { ok: true, reason: null };
  const inDir = path.dirname(configPath) === path.resolve(siteDir);
  const label = inDir ? path.basename(configPath) : `parent-directory config ${path.relative(siteDir, configPath)}`;
  try {
    const res = pagesServiceSafety(parseWranglerConfig(readFileSync(configPath, "utf8"), configPath), mode, productionWorkers, previewWorkers);
    return res.ok || inDir ? res : { ok: false, reason: `${label}: ${res.reason}` };
  } catch (err) {
    return { ok: false, reason: `${label} could not be read (${err.message})` };
  }
}
