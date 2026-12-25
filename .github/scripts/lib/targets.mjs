// Resolve .github/deploy/targets.json against the repository tree.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { previewSafetyOfFile } from "./wrangler-config.mjs";

export const TARGETS_FILE = ".github/deploy/targets.json";

const NAME = /^[a-z0-9][a-z0-9-]{0,57}$/;
const SECRET = /^[A-Z][A-Z0-9_]*$/;
/**
 * The only secrets a preview Worker may receive (previewSecrets in targets.json). Previews run on
 * mocks, so integration keys never qualify; adding a name here is a Tier C change.
 */
export const PREVIEW_SECRET_ALLOWLIST = Object.freeze(["SESSION_HMAC_KEY"]);
/**
 * The only secrets a Pages project may receive (runtimeSecrets of a page in targets.json), in its
 * production environment only: the site key for /llm/default (sites/buyer/functions/llm/). Pages
 * never get integration keys (those stay in Workers); adding a name here is a Tier C change.
 */
export const PAGES_SECRET_ALLOWLIST = Object.freeze(["LLM_DEFAULT_KEY", "LLM_DEFAULT_BASE_URL"]);
/** Names that never go into any preview, whatever an allowlist says: the site's model key and router. */
const NEVER_IN_PREVIEW = /^LLM_/;

/** Whether a secret name may never reach a preview (checked again where preview secrets are pushed). */
export function neverInPreview(name) {
  return NEVER_IN_PREVIEW.test(name);
}
const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REL = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/;

function isDir(p) {
  return existsSync(p) && statSync(p).isDirectory();
}

/** Load and validate targets.json. Throws on anything unexpected. */
export function loadTargets(root = ".") {
  const raw = JSON.parse(readFileSync(path.join(root, TARGETS_FILE), "utf8"));
  validateTargets(raw);
  return raw;
}

export function validateTargets(t) {
  const fail = (msg) => {
    throw new Error(`targets.json: ${msg}`);
  };
  if (!t || !Array.isArray(t.pages) || !Array.isArray(t.workers)) fail("needs pages[] and workers[]");
  const ids = new Set();
  for (const p of t.pages) {
    if (!NAME.test(p.id ?? "") || ids.has(p.id)) fail(`bad or duplicate page id ${p.id}`);
    ids.add(p.id);
    if (!NAME.test(p.project ?? "")) fail(`bad project name for ${p.id}`);
    if (!NAME.test(p.previewProject ?? "")) fail(`bad previewProject name for ${p.id}`);
    if (!/^SPENDWRIT_[A-Z0-9_]+_URL$/.test(p.urlEnv ?? "")) fail(`bad urlEnv for ${p.id}`);
    if (!Array.isArray(p.sources) || p.sources.length === 0) fail(`${p.id} has no sources`);
    for (const s of p.sources) {
      if (!REL.test(s.dir ?? "") || !REL.test(s.output ?? "") || !REL.test(s.publicDir ?? "")) fail(`bad source paths for ${p.id}`);
      if (s.config !== undefined && !/^[a-z0-9-]+$/.test(s.config)) fail(`bad config for ${p.id}`);
    }
    if (p.runtimeSecrets !== undefined && !Array.isArray(p.runtimeSecrets)) fail(`runtimeSecrets of ${p.id} must be a list`);
    for (const s of p.runtimeSecrets ?? []) {
      if (!SECRET.test(s)) fail(`bad secret name ${s}`);
      if (!PAGES_SECRET_ALLOWLIST.includes(s)) fail(`${s} may not be pushed into a Pages project (allowed: ${PAGES_SECRET_ALLOWLIST.join(", ")})`);
    }
    if (p.previewSecrets !== undefined) fail(`${p.id}: Pages previews get no secrets, so a page may not have previewSecrets`);
  }
  // pages.dev names are global and previews live in their own Cloudflare account, so no project
  // name may appear twice, and a previewProject may never be a production project.
  const projects = new Set();
  for (const p of t.pages)
    for (const n of [p.project, p.previewProject]) {
      if (projects.has(n)) fail(`Pages project ${n} is listed twice (previewProject must differ from every project)`);
      projects.add(n);
    }
  const names = new Set();
  for (const w of t.workers) {
    if (!NAME.test(w.name ?? "") || names.has(w.name)) fail(`bad or duplicate worker name ${w.name}`);
    names.add(w.name);
    if (!Array.isArray(w.sources) || w.sources.length === 0) fail(`${w.name} has no sources`);
    for (const s of w.sources) if (!REL.test(s.dir ?? "") || !REL.test(s.config ?? "")) fail(`bad source paths for ${w.name}`);
    for (const s of w.runtimeSecrets ?? []) if (!SECRET.test(s)) fail(`bad secret name ${s}`);
    if (w.previewSecrets !== undefined && !Array.isArray(w.previewSecrets)) fail(`previewSecrets of ${w.name} must be a list`);
    for (const s of w.previewSecrets ?? []) if (NEVER_IN_PREVIEW.test(s)) fail(`${s} may never be pushed into a preview (no LLM key in previews)`);
    for (const s of w.previewSecrets ?? []) if (!PREVIEW_SECRET_ALLOWLIST.includes(s)) fail(`${s} may not be pushed into a preview Worker (allowed: ${PREVIEW_SECRET_ALLOWLIST.join(", ")})`);
    for (const field of ["productionD1", "previewD1"]) {
      if (w[field] === undefined) continue;
      if (!Array.isArray(w[field])) fail(`${field} of ${w.name} must be a list`);
      for (const d of w[field]) if (!NAME.test(d?.database_name ?? "") || !D1_ID.test(d?.database_id ?? "")) fail(`bad ${field} entry for ${w.name}`);
    }
    for (const k of w.keys ?? []) {
      if (!SECRET.test(k.secret ?? "")) fail(`bad key secret ${k.secret}`);
      if (!["ES256", "Ed25519"].includes(k.alg)) fail(`bad key alg ${k.alg}`);
      if (!NAME.test(k.purpose ?? "")) fail(`bad key purpose ${k.purpose}`);
      if (!ids.has(k.publish?.site) || !REL.test(k.publish?.file ?? "")) fail(`bad publish target for ${k.purpose}`);
    }
  }
  const prod = productionD1Of(t);
  for (const w of t.workers)
    for (const d of w.previewD1 ?? [])
      if (prod.some((p) => p.database_name === d.database_name || p.database_id === d.database_id)) fail(`previewD1 of ${w.name} names a production D1 database`);
}

/** Every worker's productionD1 entries (repo-wide list of production D1 databases). */
export function productionD1Of(t) {
  return t.workers.flatMap((w) => w.productionD1 ?? []);
}

/**
 * Which targets exist in the tree at root.
 * @returns {{
 *   pages: { id, project, previewProject, urlEnv, runtimeSecrets, source: { dir, config?, output, publicDir } }[],
 *   workers: { name, dir, config, runtimeSecrets, previewSecrets, keys, d1Pins, hasPreviewEnv, preview: { ok, reason } }[],
 *   unlisted: { name: null, dir, config, d1Pins, hasPreviewEnv, preview: { ok, reason } }[],
 *   missingPages: string[], missingWorkers: string[]
 * }}
 */
export function resolveTargets(targets, root = ".") {
  const pages = [];
  const missingPages = [];
  for (const p of targets.pages) {
    const source = p.sources.find((s) => isDir(path.join(root, s.dir)));
    if (source) pages.push({ id: p.id, project: p.project, previewProject: p.previewProject, urlEnv: p.urlEnv, runtimeSecrets: p.runtimeSecrets ?? [], source });
    else missingPages.push(p.id);
  }
  const workers = [];
  const missingWorkers = [];
  const referenced = new Set();
  const productionWorkers = new Set(targets.workers.map((w) => w.name));
  const productionD1 = productionD1Of(targets);
  for (const w of targets.workers) {
    for (const s of w.sources) referenced.add(path.join(s.dir, s.config));
    const source = w.sources.find((s) => existsSync(path.join(root, s.dir, s.config)));
    if (source) {
      workers.push({
        name: w.name,
        dir: source.dir,
        config: source.config,
        runtimeSecrets: w.runtimeSecrets ?? [],
        previewSecrets: w.previewSecrets ?? [],
        keys: w.keys ?? [],
        d1Pins: { previewD1: w.previewD1 ?? [], productionD1 },
        hasPreviewEnv: hasPreviewEnv(path.join(root, source.dir, source.config)),
        preview: previewSafetyOfFile(path.join(root, source.dir, source.config), productionWorkers, { previewD1: w.previewD1 ?? [], productionD1 })
      });
    } else missingWorkers.push(w.name);
  }
  const unlisted = [];
  const servicesDir = path.join(root, "services");
  if (isDir(servicesDir)) {
    for (const entry of readdirSync(servicesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const rel = path.join("services", entry.name, "wrangler.toml");
      if (!referenced.has(rel) && existsSync(path.join(root, rel))) {
        unlisted.push({
          name: null,
          dir: path.join("services", entry.name),
          config: "wrangler.toml",
          d1Pins: { previewD1: [], productionD1 },
          hasPreviewEnv: hasPreviewEnv(path.join(root, rel)),
          preview: previewSafetyOfFile(path.join(root, rel), productionWorkers, { previewD1: [], productionD1 })
        });
      }
    }
  }
  return { pages, workers, unlisted, missingPages, missingWorkers };
}

/**
 * The Pages project a page deploys to: previewProject (separate preview account) for previews,
 * project for production. Throws rather than fall back to the production project.
 */
export function projectFor(page, mode) {
  if (mode === "production") return page.project;
  if (mode !== "preview") throw new Error(`unknown deploy mode ${mode}`);
  if (!NAME.test(page.previewProject ?? "")) throw new Error(`${page.id}: no valid previewProject, refusing to deploy a preview into the production project`);
  return page.previewProject;
}

/** Whether a wrangler TOML config declares an [env.preview] environment. */
export function hasPreviewEnv(configPath) {
  if (!existsSync(configPath)) return false;
  return /^\s*\[\[?\s*env\.preview\s*(?:\]|\.)/m.test(readFileSync(configPath, "utf8"));
}

/** Cloudflare Pages branch alias host label for a branch name. */
export function branchAlias(branch) {
  return branch
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28)
    .replace(/-$/, "");
}

/** The stable URL of a Pages project for a branch (production when branch is undefined). */
export function pagesUrl(project, branch) {
  return branch ? `https://${branchAlias(branch)}.${project}.pages.dev` : `https://${project}.pages.dev`;
}
