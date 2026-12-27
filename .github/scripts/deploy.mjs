#!/usr/bin/env node
// Deploys the targets in .github/deploy/targets.json that exist in the tree.
//
//   node deploy.mjs plan                       outputs any/any_pages/any_workers, summary
//   node deploy.mjs build --mode preview|production --out <dir>
//                                             build each site (NO secrets allowed in
//                                             the environment) and copy its output
//                                             to <dir>/<page id>/
//   node deploy.mjs preview --pr <N> --prebuilt <dir>
//                                             Pages previews (previewProject, branch pr-<N>) + preview workers
//   node deploy.mjs production --phase workers wrangler deploy each existing worker
//   node deploy.mjs production --phase pages-projects
//                                             create missing Pages projects only (so their
//                                             runtime secrets can be set before the sites deploy)
//   node deploy.mjs production --phase pages --prebuilt <dir>
//                                             create missing Pages projects, deploy sites
//   node deploy.mjs secret-plan                "worker <name> <SECRET>" and "pages <project> <SECRET>"
//                                             lines for production runtime secrets
//   node deploy.mjs check-runtime-secrets      refuse a production deploy whose
//                                             SIM_NETWORK_WEBHOOK_SECRET is missing (for a
//                                             Worker in simulated mode) or unusable
//   node deploy.mjs urls --mode preview --pr N | --mode production
//                                             outputs SPENDWRIT_*_URL and summary
//   add --dry-run to print the commands instead of running them.
//
// Workers whose config has [[d1_databases]] with migrations_dir get
// `wrangler d1 migrations apply <database_name> --remote` right before their
// deploy (previews: --env preview, and only databases pinned as previewD1 in
// targets.json that differ from every production one). Preview workers also get the previewSecrets listed in
// targets.json (only names in PREVIEW_SECRET_ALLOWLIST), value on stdin.
// Pages runtimeSecrets (only names in PAGES_SECRET_ALLOWLIST) are production
// only; Pages previews get no secrets, and no LLM_* name reaches any preview.
//
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment for
// preview/production (wrangler reads them). It never prints either. Previews
// run with the `preview` environment's token and account ID: a separate
// Cloudflare account that holds only previewProject Pages projects,
// <name>-preview Workers and the preview D1 (SETUP.md, "Preview account").
//
// Security: site build scripts, bundler configs and dependencies can be
// changed by a Tier A PR, so they never run where a secret is present. The
// workflows run `build` in a job with no secrets and pass the output as an
// artifact; `build` refuses to start if a Cloudflare variable is set, and
// runs each build with secret-looking variables stripped anyway. The deploy
// jobs only run wrangler (installed with npm ci --ignore-scripts). Every
// child process (wrangler included) gets an environment with each
// runtimeSecrets/previewSecrets name from targets.json removed; a secret is
// passed only on stdin to the one `wrangler secret put` that stores it.
// Every Worker command passes --config, so wrangler never follows a redirected
// config (.wrangler/deploy/config.json); Pages can't take --config, so a
// redirect in a site directory, its parents or the prebuilt output is refused.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractJsonArray, isMain, setOutput, summary } from "./lib/actions.mjs";
import { loadTargets, neverInPreview, pagesUrl, PREVIEW_SECRET_ALLOWLIST, projectFor, resolveTargets } from "./lib/targets.mjs";
import { pagesServiceSafetyOfDir, parseWranglerConfig, previewD1Pinned, REDIRECT_CONFIG, redirectsBelow } from "./lib/wrangler-config.mjs";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a.startsWith("--")) {
      args[a.slice(2)] = argv[i + 1];
      i += 1;
    } else args._.push(a);
  }
  return args;
}

function wranglerBin(root) {
  return path.resolve(root, "node_modules/.bin/wrangler");
}

/**
 * Every runtimeSecrets and previewSecrets name in targets.json (workers and
 * pages). The runner strips these from every child's environment: a secret
 * reaches wrangler only as stdin `input` to the one `secret put` that needs it.
 */
export function secretNamesOf(targets) {
  const names = new Set();
  for (const p of targets?.pages ?? []) for (const s of p.runtimeSecrets ?? []) names.add(s);
  for (const w of targets?.workers ?? []) for (const s of [...(w.runtimeSecrets ?? []), ...(w.previewSecrets ?? [])]) names.add(s);
  return names;
}

/** The secret names from this repository's own targets.json (next to this script). */
function defaultStripNames() {
  return secretNamesOf(loadTargets(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")));
}

/** A copy of env without the given names. */
export function withoutNames(env, names) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && !names.has(k)));
}

/**
 * A command runner; in dry-run mode it records instead of running. `strip`
 * (default: every runtimeSecrets/previewSecrets name in targets.json) is
 * removed from every child's environment, whatever `env`/`cleanEnv` say.
 */
export function makeRunner({ dryRun = false, log = [], strip } = {}) {
  const stripNames = strip ?? defaultStripNames();
  return {
    log,
    dryRun,
    stripNames,
    /**
     * `env` adds to process.env; `cleanEnv` replaces it entirely. `input` is
     * written to stdin and never logged (the log only records that there was one).
     * Names in `stripNames` never reach the child: pass a secret as `input`.
     */
    run(cmd, args, { cwd, env, cleanEnv, allowFail = false, capture = false, input } = {}) {
      const fullEnv = withoutNames(cleanEnv ?? { ...process.env, ...(env ?? {}) }, stripNames);
      const entry = { cwd: cwd ?? ".", cmd, args, env: cleanEnv ? Object.keys(cleanEnv) : env ? Object.keys(env) : [] };
      if (input !== undefined) entry.stdin = true;
      log.push(entry);
      if (dryRun) return { status: 0, stdout: "", stderr: "" };
      const stdin = input !== undefined ? "pipe" : "ignore";
      const res = spawnSync(cmd, args, {
        cwd,
        env: fullEnv,
        encoding: "utf8",
        input,
        stdio: capture ? [stdin, "pipe", "pipe"] : [stdin, "inherit", "inherit"],
        maxBuffer: 64 * 1024 * 1024
      });
      if (res.error) throw res.error;
      if (res.status !== 0 && !allowFail) {
        const detail = capture ? `\n${res.stdout ?? ""}${res.stderr ?? ""}` : "";
        throw new Error(`${path.basename(cmd)} ${args.join(" ")} failed (exit ${res.status})${detail}`);
      }
      return res;
    }
  };
}

function hasBuildScript(root, dir) {
  const pkg = path.join(root, dir, "package.json");
  if (!existsSync(pkg)) return false;
  try {
    return typeof JSON.parse(readFileSync(pkg, "utf8")).scripts?.build === "string";
  } catch {
    return false;
  }
}

function requireCloudflare(env) {
  if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
    throw new Error(
      "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set in this environment. " +
        "Add both as environment secrets (Settings > Environments) before anything under sites/ or services/ can deploy."
    );
  }
}

/** Every string value in `wrangler pages project list --json` output. */
export function projectNames(stdout) {
  const names = new Set();
  const visit = (v) => {
    if (typeof v === "string") names.add(v.trim());
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  // Unreadable list: empty set, so we fall back to create-and-tolerate "already exists".
  visit(extractJsonArray(stdout) ?? []);
  return names;
}

/**
 * Create any missing Pages projects (production branch main): project in production,
 * previewProject in preview mode (the preview account).
 */
export function ensurePagesProjects(runner, root, pages, mode) {
  const wrangler = wranglerBin(root);
  const list = runner.run(wrangler, ["pages", "project", "list", "--json"], { cwd: root, capture: true, allowFail: true });
  const existing = list.status === 0 ? projectNames(list.stdout ?? "") : new Set();
  const created = [];
  for (const p of pages) {
    const project = projectFor(p, mode);
    if (existing.has(project)) continue;
    const res = runner.run(wrangler, ["pages", "project", "create", project, "--production-branch", "main"], { cwd: root, capture: true, allowFail: true });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (res.status !== 0 && !/already exists|8000002/i.test(out)) {
      throw new Error(`could not create Pages project ${project}:\n${out}`);
    }
    if (res.status === 0) created.push(project);
  }
  return created;
}

/** Variable names that may hold a credential; never passed to a build. */
const SECRET_NAME = /^(CLOUDFLARE_|ACTIONS_ID_TOKEN_REQUEST_|ACTIONS_RUNTIME_)|(TOKEN|SECRET|PASSWORD|PRIVATE|CREDENTIALS?|_KEY|_JWK)(_|$)/i;

/** A copy of env without anything that looks like a credential. */
export function scrubEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === "string" && !SECRET_NAME.test(k)));
}

/** Pages branches previews may use. Production ("main") and anything else are refused. */
export function assertPreviewBranch(branch) {
  if (!/^pr-\d+$/.test(branch ?? "")) throw new Error(`refusing to deploy a preview to branch "${branch}": previews go to pr-<N> only, never main or another production branch`);
}

/**
 * The origin a page is served from: https://pr-<N>.<previewProject>.pages.dev for a preview,
 * https://<project>.pages.dev for production. The build gets it as SITE_ORIGIN and urlsFor
 * reports it, so a site's absolute URLs (the buyer's /mcp peer and allowed_peers) name the
 * origin it is actually deployed to.
 */
export function originFor(page, { mode, pr }) {
  if (mode === "preview" && !/^\d+$/.test(String(pr ?? ""))) throw new Error("--pr <number> is required for a preview: each site is built for its own pr-<N> origin");
  return pagesUrl(projectFor(page, mode), mode === "preview" ? `pr-${pr}` : undefined);
}

/**
 * Build every Pages target that has a build script, with no secrets in the
 * environment, and copy each output dir to <out>/<page id>/. Each build gets
 * SITE_ORIGIN = that site's own origin (originFor), replacing any inherited value.
 */
export function buildPages(runner, root, pages, { mode, out, pr, env = process.env }) {
  const present = Object.keys(env).filter((k) => /^CLOUDFLARE_/.test(k) && env[k]);
  if (present.length > 0) throw new Error(`refusing to build with ${present.join(", ")} set: builds run PR-changeable code and must not see secrets`);
  const origins = new Map(pages.map((page) => [page.id, originFor(page, { mode, pr })]));
  const outAbs = path.resolve(out);
  mkdirSync(outAbs, { recursive: true });
  const built = [];
  for (const page of pages) {
    const { dir, config, output } = page.source;
    const buildEnv = { ...scrubEnv(env), SPENDWRIT_DEPLOY: mode, SITE_ORIGIN: origins.get(page.id) };
    if (config) buildEnv.SPENDWRIT_SITE_CONFIG = config;
    else delete buildEnv.SPENDWRIT_SITE_CONFIG;
    if (hasBuildScript(root, dir)) runner.run("npm", ["run", "build", "--workspace", dir], { cwd: root, cleanEnv: buildEnv });
    const src = path.join(root, dir, output);
    const dest = path.join(outAbs, page.id);
    if (!runner.dryRun) {
      if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`${page.id}: output ${dir}/${output} does not exist after the build`);
      cpSync(src, dest, { recursive: true });
    }
    built.push(page.id);
  }
  writeFileSync(path.join(outAbs, "manifest.json"), `${JSON.stringify({ mode, pages: built }, null, 2)}\n`);
  return built;
}

/**
 * Refuse unless every Pages site's service bindings are safe for mode (pagesServiceSafety):
 * production binds only production Workers and never a -preview name; previews bind only
 * <production Worker>-preview (and, given previewWorkers, only ones this preview deploys).
 * Checked before anything deploys.
 */
export function assertPagesServices(root, pages, mode, productionWorkers, previewWorkers) {
  for (const p of pages) {
    const res = pagesServiceSafetyOfDir(path.join(root, p.source.dir), mode, productionWorkers, previewWorkers);
    if (!res.ok) throw new Error(`refusing to deploy ${p.id} (${mode}): ${p.source.dir}: ${res.reason}`);
  }
}

/**
 * Refuse if the prebuilt output holds a wrangler redirected config (REDIRECT_CONFIG) at any depth.
 * Wrangler does not read it from there today, but a build must never be able to plant one.
 * (Worker deploys always pass an explicit --config, which makes wrangler skip the redirect;
 * `wrangler pages deploy` refuses --config, so Pages sites rely on pagesServiceSafetyOfDir
 * refusing any redirect in the site directory or its parents.)
 */
export function assertNoRedirectedConfig(prebuilt) {
  if (!prebuilt) return;
  const found = redirectsBelow(prebuilt);
  if (found.length > 0) throw new Error(`refusing to deploy: the prebuilt output contains a wrangler redirected config (${REDIRECT_CONFIG}): ${found.map((f) => path.relative(prebuilt, f)).join(", ")}`);
}

/** Deploy one Pages target from its prebuilt output (never builds here); previews go to previewProject. */
export function deployPages(runner, root, page, { branch, mode, prebuilt, productionWorkers = new Set() }) {
  if (mode === "preview") assertPreviewBranch(branch);
  assertPagesServices(root, [page], mode, productionWorkers);
  if (!prebuilt) throw new Error("--prebuilt <dir> is required: sites are built in a job without secrets");
  assertNoRedirectedConfig(prebuilt);
  const out = path.resolve(prebuilt, page.id);
  if (!runner.dryRun && !(existsSync(out) && statSync(out).isDirectory())) throw new Error(`${page.id}: no prebuilt output at ${out}`);
  // From inside the site dir so its functions/ and wrangler.toml apply.
  runner.run(wranglerBin(root), ["pages", "deploy", out, "--project-name", projectFor(page, mode), "--branch", branch, "--commit-dirty=true"], {
    cwd: path.join(root, page.source.dir),
    env: { SPENDWRIT_DEPLOY: mode }
  });
}

function d1List(cfg) {
  return Array.isArray(cfg?.d1_databases) ? cfg.d1_databases : [];
}

/**
 * wrangler argument lists that apply D1 migrations for one worker config, one
 * per [[d1_databases]] entry with a migrations_dir. Preview mode reads only
 * [env.preview], refuses any database whose name or ID is a production one, and
 * refuses unless every preview D1 binding is pinned in d1Pins.previewD1 (targets.json;
 * no pins: any preview D1 is refused).
 * @param {Record<string, any>} cfg  parsed wrangler config
 * @param {{ mode: "preview" | "production", configFile: string, d1Pins?: { previewD1?: object[], productionD1?: object[] } }} opts
 * @returns {string[][]}
 */
export function d1MigrationCommands(cfg, { mode, configFile, d1Pins = {} }) {
  const prod = d1List(cfg);
  const dbs = mode === "preview" ? d1List(cfg?.env?.preview) : prod;
  const out = [];
  for (const db of dbs) {
    if (!db || typeof db.migrations_dir !== "string" || db.migrations_dir === "") continue;
    const target = typeof db.database_name === "string" && db.database_name !== "" ? db.database_name : db.binding;
    if (typeof target !== "string" || target === "") throw new Error(`${configFile}: a D1 database with migrations_dir has no database_name or binding`);
    if (mode === "preview") {
      const clash = prod.some(
        (p) =>
          (typeof p?.database_name === "string" && p.database_name === db.database_name) ||
          (typeof p?.database_id === "string" && p.database_id !== "" && p.database_id === db.database_id) ||
          (db.database_name === undefined && p?.binding === db.binding)
      );
      if (clash) throw new Error(`${configFile}: refusing to migrate ${target} in a preview: it is (or may resolve to) a production database`);
    }
    const args = ["d1", "migrations", "apply", target, "--remote", "--config", configFile];
    if (mode === "preview") args.push("--env", "preview");
    out.push(args);
  }
  if (mode === "preview") {
    const pinned = previewD1Pinned(cfg, d1Pins);
    if (!pinned.ok) throw new Error(`${configFile}: refusing to migrate or deploy a preview: ${pinned.reason}`);
  }
  return out;
}

/** The parsed config; a config this reader can't parse is fatal only if it mentions D1 migrations. */
function readWorkerConfig(root, worker) {
  const file = path.join(root, worker.dir, worker.config);
  const text = readFileSync(file, "utf8");
  try {
    return parseWranglerConfig(text, file);
  } catch (err) {
    if (/migrations_dir/.test(text)) throw new Error(`${worker.dir}/${worker.config}: could not read its D1 migrations (${err.message})`, { cause: err });
    return {};
  }
}

/**
 * Deploy one worker, applying its D1 migrations first. In preview mode only
 * workers whose [env.preview] is safe, and only their preview databases.
 */
export function deployWorker(runner, root, worker, { mode }) {
  const args = ["deploy", "--config", worker.config];
  if (mode === "preview") {
    if (!worker.preview?.ok) return { skipped: worker.preview?.reason ?? "no [env.preview] in its wrangler config, so a preview would overwrite production" };
    args.push("--env", "preview");
  }
  const cwd = path.join(root, worker.dir);
  const migrations = d1MigrationCommands(readWorkerConfig(root, worker), { mode, configFile: worker.config, d1Pins: worker.d1Pins });
  for (const m of migrations) runner.run(wranglerBin(root), m, { cwd });
  runner.run(wranglerBin(root), args, { cwd });
  return { skipped: null, migrated: migrations.map((m) => m[3]) };
}

/**
 * Push a preview worker's previewSecrets (targets.json) into <name>-preview
 * with `wrangler secret put --env preview`. Values come from env and go on
 * stdin only: never in argv, the runner log or the output. Names outside
 * PREVIEW_SECRET_ALLOWLIST are refused; unset values are skipped.
 * @returns {string[]} summary lines (names only)
 */
export function pushPreviewSecrets(runner, root, worker, env) {
  const notes = [];
  if (!worker.preview?.ok) return notes;
  for (const name of worker.previewSecrets ?? []) {
    if (neverInPreview(name)) throw new Error(`refusing to push ${name} into a preview Worker: no LLM key or router in any preview`);
    if (!PREVIEW_SECRET_ALLOWLIST.includes(name)) throw new Error(`refusing to push ${name} into a preview Worker: not in the preview allowlist`);
    const value = env[name];
    if (typeof value !== "string" || value === "") {
      notes.push(`${name} not set in the preview environment, skipped`);
      continue;
    }
    // capture: wrangler's own output stays out of the log too.
    runner.run(wranglerBin(root), ["secret", "put", name, "--config", worker.config, "--env", "preview"], { cwd: path.join(root, worker.dir), input: value, capture: true });
    notes.push(`${name} updated`);
  }
  return notes;
}

/**
 * The public, preview-only SIM_NETWORK_WEBHOOK_SECRET in services/authority and
 * services/sim-acquirer wrangler.toml [env.preview.vars] (PREVIEW_SIM_NETWORK_SECRET in their
 * source). The production deploy refuses it, as both Workers do at run time.
 */
export const PREVIEW_SIM_NETWORK_SECRET = "preview-only-preview-only-preview-only";
export const MIN_SIM_NETWORK_SECRET_LENGTH = 32;
const SIM_SECRET = "SIM_NETWORK_WEBHOOK_SECRET";
const DECISION_KEY = "JEV_API_KEY";

/**
 * Before any production Worker is deployed: every Worker whose production [vars] sets
 * CARD_NETWORK_MODE = "simulated" must list SIM_NETWORK_WEBHOOK_SECRET in its runtimeSecrets,
 * must not carry a committed value in [vars], and the GitHub production secret must be set.
 * A set value must be at least 32 characters, differ from the public preview value and differ
 * from STRIPE_WEBHOOK_SECRET (the two networks never share a secret). Likewise a Worker with
 * JEV_MODE = "live" (the outside decision check) needs JEV_API_KEY: listed, set, not in [vars].
 * Names only in errors and notes, never a value.
 * @returns {string[]} summary lines
 */
export function checkRuntimeSecrets(root, workers, env) {
  const notes = [];
  const value = env[SIM_SECRET];
  const isSet = typeof value === "string" && value !== "";
  const wanted = workers.filter((w) => (w.runtimeSecrets ?? []).includes(SIM_SECRET));
  for (const w of workers) {
    const vars = readWorkerConfig(root, w).vars ?? {};
    if (Object.hasOwn(vars, SIM_SECRET)) throw new Error(`${w.dir}/${w.config}: ${SIM_SECRET} must not be in production [vars]; it is a Worker secret (targets.json runtimeSecrets)`);
    if (Object.hasOwn(vars, DECISION_KEY)) throw new Error(`${w.dir}/${w.config}: ${DECISION_KEY} must not be in production [vars]; it is a Worker secret (targets.json runtimeSecrets)`);
    if (vars.JEV_MODE === "live") {
      if (!(w.runtimeSecrets ?? []).includes(DECISION_KEY)) throw new Error(`${w.name}: the outside decision check is on but ${DECISION_KEY} is not in its runtimeSecrets (targets.json)`);
      if (!env[DECISION_KEY]) throw new Error(`${w.name}: the outside decision check is on but ${DECISION_KEY} is not set in the production environment; set it before deploying (gh secret set ${DECISION_KEY} --env production)`);
      if (/\s/.test(env[DECISION_KEY])) throw new Error(`${DECISION_KEY} contains a space or a line break; set it again`);
      notes.push(`- ${w.name}: outside decision check on, ${DECISION_KEY} present`);
    }
    if (vars.CARD_NETWORK_MODE !== "simulated") continue;
    if (!(w.runtimeSecrets ?? []).includes(SIM_SECRET)) throw new Error(`${w.name}: production runs the simulated card network but ${SIM_SECRET} is not in its runtimeSecrets (targets.json)`);
    if (!isSet) throw new Error(`${w.name}: production runs the simulated card network but ${SIM_SECRET} is not set in the production environment; set it before deploying (gh secret set ${SIM_SECRET} --env production)`);
    notes.push(`- ${w.name}: simulated card network, ${SIM_SECRET} present`);
  }
  if (isSet && wanted.length > 0) {
    if (value.length < MIN_SIM_NETWORK_SECRET_LENGTH) throw new Error(`${SIM_SECRET} is shorter than ${MIN_SIM_NETWORK_SECRET_LENGTH} characters; refusing to deploy it`);
    if (value === PREVIEW_SIM_NETWORK_SECRET) throw new Error(`${SIM_SECRET} is the public preview test value; refusing to deploy it to production`);
    if (typeof env.STRIPE_WEBHOOK_SECRET === "string" && env.STRIPE_WEBHOOK_SECRET !== "" && value === env.STRIPE_WEBHOOK_SECRET) throw new Error(`${SIM_SECRET} equals STRIPE_WEBHOOK_SECRET; the two card networks must not share a secret`);
  }
  return notes;
}

function anyTargets(resolved) {
  return resolved.pages.length + resolved.workers.length + resolved.unlisted.length > 0;
}

export function planSummary(resolved) {
  const lines = [];
  if (!anyTargets(resolved)) {
    lines.push("No deploy targets exist yet (no sites/<origin> directory and no services/<name>/wrangler config).");
    return lines.join("\n");
  }
  lines.push("| Target | Source | Cloudflare name |", "|---|---|---|");
  for (const p of resolved.pages) lines.push(`| ${p.id} (Pages) | \`${p.source.dir}\`${p.source.config ? ` config ${p.source.config}` : ""} | ${p.project} (previews: ${p.previewProject ?? "none"}) |`);
  for (const w of resolved.workers) lines.push(`| Worker | \`${w.dir}/${w.config}\` | ${w.name} |`);
  for (const w of resolved.unlisted) lines.push(`| Worker (not in targets.json) | \`${w.dir}/${w.config}\` | name from its config |`);
  if (resolved.missingPages.length + resolved.missingWorkers.length > 0) {
    lines.push("", `Not built yet: ${[...resolved.missingPages, ...resolved.missingWorkers].join(", ")}.`);
  }
  return lines.join("\n");
}

export function urlsFor(resolved, { mode, pr }) {
  return resolved.pages.map((p) => ({ id: p.id, urlEnv: p.urlEnv, url: originFor(p, { mode, pr }) }));
}

export async function main(argv = process.argv.slice(2), env = process.env, root = ".") {
  const args = parseArgs(argv);
  const command = args._[0];
  const targets = loadTargets(root);
  const resolved = resolveTargets(targets, root);
  const runner = makeRunner({ dryRun: Boolean(args.dryRun), strip: secretNamesOf(targets) });
  const productionWorkers = new Set(targets.workers.map((w) => w.name));

  if (command === "plan") {
    setOutput("any", anyTargets(resolved));
    setOutput("any_pages", resolved.pages.length > 0);
    setOutput("any_workers", resolved.workers.length + resolved.unlisted.length > 0);
    summary(`## Deploy plan\n\n${planSummary(resolved)}`);
    return { resolved, runner };
  }

  if (command === "secret-plan") {
    const lines = [];
    for (const w of resolved.workers) for (const s of w.runtimeSecrets) lines.push(`worker ${w.name} ${s}`);
    // Production project only (projectFor(p, "production")): previews never get Pages secrets.
    for (const p of resolved.pages) for (const s of p.runtimeSecrets) lines.push(`pages ${projectFor(p, "production")} ${s}`);
    process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "");
    return { resolved, runner, lines };
  }

  if (command === "check-runtime-secrets") {
    const notes = checkRuntimeSecrets(root, resolved.workers, env);
    summary(["## Runtime secret checks", "", ...(notes.length ? notes : ["No Worker needs a checked secret in production."])].join("\n"));
    return { resolved, runner, notes };
  }

  if (command === "urls") {
    const mode = args.mode;
    if (!["preview", "production"].includes(mode)) throw new Error("--mode preview|production is required");
    if (mode === "preview" && !/^\d+$/.test(args.pr ?? "")) throw new Error("--pr <number> is required for preview URLs");
    const urls = urlsFor(resolved, { mode, pr: args.pr });
    for (const u of urls) setOutput(u.urlEnv, u.url);
    setOutput("sites", JSON.stringify(urls.map((u) => u.id)));
    return { resolved, runner, urls };
  }

  if (command === "build") {
    if (!["preview", "production"].includes(args.mode)) throw new Error("--mode preview|production is required");
    if (!args.out) throw new Error("--out <dir> is required");
    const built = buildPages(runner, root, resolved.pages, { mode: args.mode, out: args.out, pr: args.pr, env });
    summary(`## Build (${args.mode}, no secrets)\n\n${built.length ? built.map((b) => `- ${b}`).join("\n") : "No sites to build."}`);
    return { resolved, runner, built };
  }

  if (command === "preview") {
    if (!/^\d+$/.test(args.pr ?? "")) throw new Error("--pr <number> is required");
    const branch = args.branch ?? `pr-${args.pr}`;
    assertPreviewBranch(branch);
    if (!anyTargets(resolved)) {
      summary("## Preview deploy\n\nNothing to deploy yet: no sites/ or services/ targets exist.");
      return { resolved, runner };
    }
    if (!args.dryRun) requireCloudflare(env);
    // Workers first, then Pages, so each Pages service binding finds its <name>-preview Worker.
    const previewWorkers = new Set(resolved.workers.filter((w) => w.preview?.ok).map((w) => `${w.name}-preview`));
    assertPagesServices(root, resolved.pages, "preview", productionWorkers, previewWorkers);
    if (resolved.pages.length > 0) assertNoRedirectedConfig(args.prebuilt);
    const notes = [];
    for (const w of [...resolved.workers, ...resolved.unlisted]) {
      const { skipped, migrated } = deployWorker(runner, root, w, { mode: "preview" });
      const secrets = skipped ? [] : pushPreviewSecrets(runner, root, w, env);
      const extra = [...(migrated?.length ? [`D1 migrations applied to ${migrated.join(", ")}`] : []), ...secrets];
      notes.push(`- Worker \`${w.dir}/${w.config}\`: ${skipped ? `not deployed (${skipped})` : `deployed as ${w.name ?? "its config name"}-preview`}${extra.length ? `; ${extra.join("; ")}` : ""}`);
    }
    if (resolved.pages.length > 0) ensurePagesProjects(runner, root, resolved.pages, "preview");
    const urls = [];
    for (const p of resolved.pages) {
      deployPages(runner, root, p, { branch, mode: "preview", prebuilt: args.prebuilt, productionWorkers });
      const url = pagesUrl(projectFor(p, "preview"), branch);
      urls.push(`- ${p.id}: ${url}`);
      setOutput(p.urlEnv, url);
    }
    setOutput("sites", JSON.stringify(resolved.pages.map((p) => p.id)));
    summary(["## Preview deploy (mocks only, no integration keys)", "", ...urls, "", ...notes].join("\n"));
    return { resolved, runner };
  }

  if (command === "production") {
    if (!args.dryRun) requireCloudflare(env);
    const lines = [];
    // The workflow runs --phase workers before --phase pages, so a site's service bindings find
    // their Workers; both phases refuse a site whose production bindings are unsafe.
    if (args.phase === "workers" || args.phase === "pages") assertPagesServices(root, resolved.pages, "production", productionWorkers);
    if (args.phase === "pages") assertNoRedirectedConfig(args.prebuilt);
    if (args.phase === "workers") {
      for (const w of [...resolved.workers, ...resolved.unlisted]) {
        const { migrated } = deployWorker(runner, root, w, { mode: "production" });
        lines.push(`- Worker ${w.name ?? `from ${w.dir}/${w.config} (not in targets.json)`} deployed${migrated.length ? ` (D1 migrations applied to ${migrated.join(", ")})` : ""}`);
      }
      setOutput("workers", JSON.stringify(resolved.workers.map((w) => w.name)));
    } else if (args.phase === "pages-projects") {
      const created = resolved.pages.length > 0 ? ensurePagesProjects(runner, root, resolved.pages, "production") : [];
      for (const c of created) lines.push(`- Created Pages project ${c}`);
    } else if (args.phase === "pages") {
      const created = resolved.pages.length > 0 ? ensurePagesProjects(runner, root, resolved.pages, "production") : [];
      for (const c of created) lines.push(`- Created Pages project ${c}`);
      for (const p of resolved.pages) {
        deployPages(runner, root, p, { branch: "main", mode: "production", prebuilt: args.prebuilt, productionWorkers });
        lines.push(`- ${p.id}: ${pagesUrl(projectFor(p, "production"))}`);
      }
    } else {
      throw new Error("--phase workers|pages-projects|pages is required");
    }
    summary([`## Production deploy: ${args.phase}`, "", ...(lines.length ? lines : ["Nothing to deploy in this phase."])].join("\n"));
    return { resolved, runner };
  }

  throw new Error(`unknown command ${command ?? "(none)"}`);
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
