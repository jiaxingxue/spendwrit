#!/usr/bin/env node
// Deploys the targets in .github/deploy/targets.json that exist in the tree.
//
//   node deploy.mjs plan                       outputs any/any_pages/any_workers, summary
//   node deploy.mjs preview --pr <N>           Pages previews (branch pr-<N>) + preview workers
//   node deploy.mjs production --phase workers wrangler deploy each existing worker
//   node deploy.mjs production --phase pages   create missing Pages projects, deploy sites
//   node deploy.mjs secret-plan                "<worker> <SECRET>" lines for runtime secrets
//   node deploy.mjs urls --mode preview --pr N | --mode production
//                                             outputs SPENDWRIT_*_URL and summary
//   add --dry-run to print the commands instead of running them.
//
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment for
// preview/production (wrangler reads them). It never prints either.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMain, setOutput, summary } from "./lib/actions.mjs";
import { loadTargets, pagesUrl, resolveTargets } from "./lib/targets.mjs";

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

/** A command runner; in dry-run mode it records instead of running. */
export function makeRunner({ dryRun = false, log = [] } = {}) {
  return {
    log,
    run(cmd, args, { cwd, env, allowFail = false, capture = false } = {}) {
      log.push({ cwd: cwd ?? ".", cmd, args, env: env ? Object.keys(env) : [] });
      if (dryRun) return { status: 0, stdout: "", stderr: "" };
      const res = spawnSync(cmd, args, {
        cwd,
        env: { ...process.env, ...(env ?? {}) },
        encoding: "utf8",
        stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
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
  const start = stdout.indexOf("[");
  if (start < 0) return names;
  try {
    const visit = (v) => {
      if (typeof v === "string") names.add(v.trim());
      else if (v && typeof v === "object") Object.values(v).forEach(visit);
    };
    visit(JSON.parse(stdout.slice(start)));
  } catch {
    // unreadable list: fall back to create-and-tolerate "already exists"
  }
  return names;
}

/** Create any missing Pages projects (production branch main). */
export function ensurePagesProjects(runner, root, pages) {
  const wrangler = wranglerBin(root);
  const list = runner.run(wrangler, ["pages", "project", "list", "--json"], { cwd: root, capture: true, allowFail: true });
  const existing = list.status === 0 ? projectNames(list.stdout ?? "") : new Set();
  const created = [];
  for (const p of pages) {
    if (existing.has(p.project)) continue;
    const res = runner.run(wrangler, ["pages", "project", "create", p.project, "--production-branch", "main"], { cwd: root, capture: true, allowFail: true });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (res.status !== 0 && !/already exists|8000002/i.test(out)) {
      throw new Error(`could not create Pages project ${p.project}:\n${out}`);
    }
    if (res.status === 0) created.push(p.project);
  }
  return created;
}

/** Build (if the workspace has a build script) and deploy one Pages target. */
export function deployPages(runner, root, page, { branch, mode }) {
  const { dir, config, output } = page.source;
  const env = { SPENDWRIT_DEPLOY: mode };
  if (config) env.SPENDWRIT_SITE_CONFIG = config;
  if (hasBuildScript(root, dir)) runner.run("npm", ["run", "build", "--workspace", dir], { cwd: root, env });
  runner.run(wranglerBin(root), ["pages", "deploy", output, "--project-name", page.project, "--branch", branch, "--commit-dirty=true"], {
    cwd: path.join(root, dir),
    env
  });
}

/** Deploy one worker. In preview mode only workers with [env.preview]. */
export function deployWorker(runner, root, worker, { mode }) {
  const args = ["deploy", "--config", worker.config];
  if (mode === "preview") {
    if (!worker.hasPreviewEnv) return { skipped: "no [env.preview] in its wrangler config, so a preview would overwrite production" };
    args.push("--env", "preview");
  }
  runner.run(wranglerBin(root), args, { cwd: path.join(root, worker.dir) });
  return { skipped: null };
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
  for (const p of resolved.pages) lines.push(`| ${p.id} (Pages) | \`${p.source.dir}\`${p.source.config ? ` config ${p.source.config}` : ""} | ${p.project} |`);
  for (const w of resolved.workers) lines.push(`| Worker | \`${w.dir}/${w.config}\` | ${w.name} |`);
  for (const w of resolved.unlisted) lines.push(`| Worker (not in targets.json) | \`${w.dir}/${w.config}\` | name from its config |`);
  if (resolved.missingPages.length + resolved.missingWorkers.length > 0) {
    lines.push("", `Not built yet: ${[...resolved.missingPages, ...resolved.missingWorkers].join(", ")}.`);
  }
  return lines.join("\n");
}

export function urlsFor(resolved, { mode, pr }) {
  const branch = mode === "preview" ? `pr-${pr}` : undefined;
  return resolved.pages.map((p) => ({ id: p.id, urlEnv: p.urlEnv, url: pagesUrl(p.project, branch) }));
}

export async function main(argv = process.argv.slice(2), env = process.env, root = ".") {
  const args = parseArgs(argv);
  const command = args._[0];
  const resolved = resolveTargets(loadTargets(root), root);
  const runner = makeRunner({ dryRun: Boolean(args.dryRun) });

  if (command === "plan") {
    setOutput("any", anyTargets(resolved));
    setOutput("any_pages", resolved.pages.length > 0);
    setOutput("any_workers", resolved.workers.length + resolved.unlisted.length > 0);
    summary(`## Deploy plan\n\n${planSummary(resolved)}`);
    return { resolved, runner };
  }

  if (command === "secret-plan") {
    const lines = [];
    for (const w of resolved.workers) for (const s of w.runtimeSecrets) lines.push(`${w.name} ${s}`);
    process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "");
    return { resolved, runner, lines };
  }

  if (command === "urls") {
    const mode = args.mode;
    if (mode === "preview" && !/^\d+$/.test(args.pr ?? "")) throw new Error("--pr <number> is required for preview URLs");
    const urls = urlsFor(resolved, { mode, pr: args.pr });
    for (const u of urls) setOutput(u.urlEnv, u.url);
    setOutput("sites", JSON.stringify(urls.map((u) => u.id)));
    return { resolved, runner, urls };
  }

  if (command === "preview") {
    if (!/^\d+$/.test(args.pr ?? "")) throw new Error("--pr <number> is required");
    if (!anyTargets(resolved)) {
      summary("## Preview deploy\n\nNothing to deploy yet: no sites/ or services/ targets exist.");
      return { resolved, runner };
    }
    if (!args.dryRun) requireCloudflare(env);
    const notes = [];
    for (const w of [...resolved.workers, ...resolved.unlisted]) {
      const { skipped } = deployWorker(runner, root, w, { mode: "preview" });
      notes.push(`- Worker \`${w.dir}/${w.config}\`: ${skipped ? `not deployed (${skipped})` : `deployed as ${w.name ?? "its config name"}-preview`}`);
    }
    if (resolved.pages.length > 0) ensurePagesProjects(runner, root, resolved.pages);
    const urls = [];
    for (const p of resolved.pages) {
      deployPages(runner, root, p, { branch: `pr-${args.pr}`, mode: "preview" });
      const url = pagesUrl(p.project, `pr-${args.pr}`);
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
    if (args.phase === "workers") {
      for (const w of [...resolved.workers, ...resolved.unlisted]) {
        deployWorker(runner, root, w, { mode: "production" });
        lines.push(`- Worker ${w.name ?? `from ${w.dir}/${w.config} (not in targets.json)`} deployed`);
      }
      setOutput("workers", JSON.stringify(resolved.workers.map((w) => w.name)));
    } else if (args.phase === "pages") {
      const created = resolved.pages.length > 0 ? ensurePagesProjects(runner, root, resolved.pages) : [];
      for (const c of created) lines.push(`- Created Pages project ${c}`);
      for (const p of resolved.pages) {
        deployPages(runner, root, p, { branch: "main", mode: "production" });
        lines.push(`- ${p.id}: ${pagesUrl(p.project)}`);
      }
    } else {
      throw new Error("--phase workers|pages is required");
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
