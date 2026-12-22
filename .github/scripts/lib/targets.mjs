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
    if (!/^SPENDWRIT_[A-Z0-9_]+_URL$/.test(p.urlEnv ?? "")) fail(`bad urlEnv for ${p.id}`);
    if (!Array.isArray(p.sources) || p.sources.length === 0) fail(`${p.id} has no sources`);
    for (const s of p.sources) {
      if (!REL.test(s.dir ?? "") || !REL.test(s.output ?? "") || !REL.test(s.publicDir ?? "")) fail(`bad source paths for ${p.id}`);
      if (s.config !== undefined && !/^[a-z0-9-]+$/.test(s.config)) fail(`bad config for ${p.id}`);
    }
  }
  const names = new Set();
  for (const w of t.workers) {
    if (!NAME.test(w.name ?? "") || names.has(w.name)) fail(`bad or duplicate worker name ${w.name}`);
    names.add(w.name);
    if (!Array.isArray(w.sources) || w.sources.length === 0) fail(`${w.name} has no sources`);
    for (const s of w.sources) if (!REL.test(s.dir ?? "") || !REL.test(s.config ?? "")) fail(`bad source paths for ${w.name}`);
    for (const s of w.runtimeSecrets ?? []) if (!SECRET.test(s)) fail(`bad secret name ${s}`);
    if (w.previewSecrets !== undefined && !Array.isArray(w.previewSecrets)) fail(`previewSecrets of ${w.name} must be a list`);
    for (const s of w.previewSecrets ?? []) if (!PREVIEW_SECRET_ALLOWLIST.includes(s)) fail(`${s} may not be pushed into a preview Worker (allowed: ${PREVIEW_SECRET_ALLOWLIST.join(", ")})`);
    for (const k of w.keys ?? []) {
      if (!SECRET.test(k.secret ?? "")) fail(`bad key secret ${k.secret}`);
      if (!["ES256", "Ed25519"].includes(k.alg)) fail(`bad key alg ${k.alg}`);
      if (!NAME.test(k.purpose ?? "")) fail(`bad key purpose ${k.purpose}`);
      if (!ids.has(k.publish?.site) || !REL.test(k.publish?.file ?? "")) fail(`bad publish target for ${k.purpose}`);
    }
  }
}

/**
 * Which targets exist in the tree at root.
 * @returns {{
 *   pages: { id, project, urlEnv, source: { dir, config?, output, publicDir } }[],
 *   workers: { name, dir, config, runtimeSecrets, previewSecrets, keys, hasPreviewEnv, preview: { ok, reason } }[],
 *   unlisted: { name: null, dir, config, hasPreviewEnv, preview: { ok, reason } }[],
 *   missingPages: string[], missingWorkers: string[]
 * }}
 */
export function resolveTargets(targets, root = ".") {
  const pages = [];
  const missingPages = [];
  for (const p of targets.pages) {
    const source = p.sources.find((s) => isDir(path.join(root, s.dir)));
    if (source) pages.push({ id: p.id, project: p.project, urlEnv: p.urlEnv, source });
    else missingPages.push(p.id);
  }
  const workers = [];
  const missingWorkers = [];
  const referenced = new Set();
  const productionWorkers = new Set(targets.workers.map((w) => w.name));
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
        hasPreviewEnv: hasPreviewEnv(path.join(root, source.dir, source.config)),
        preview: previewSafetyOfFile(path.join(root, source.dir, source.config), productionWorkers)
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
          hasPreviewEnv: hasPreviewEnv(path.join(root, rel)),
          preview: previewSafetyOfFile(path.join(root, rel), productionWorkers)
        });
      }
    }
  }
  return { pages, workers, unlisted, missingPages, missingWorkers };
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
