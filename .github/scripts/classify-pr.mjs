#!/usr/bin/env node
// tier-b-approval classifier. Runs on pull_request_target from a checkout of
// main ONLY: it never checks out, installs or runs PR code. It reads the PR's
// changed files, package.json and package-lock.json texts through the REST
// API as data (JSON.parse only).
//
// Env (all set by the workflow from the event payload, never inlined):
//   GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL (optional)
//   PR_NUMBER, BASE_SHA, HEAD_SHA, HEAD_REPO (may be empty), PR_LABELS (JSON array)
//   PROTECTED_PATHS_FILE (default .github/protected-paths.txt, read from main)
// Outputs: tier (A|B), matched (JSON), reasons (JSON)

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { classify, summaryMarkdown } from "./lib/classify.mjs";
import { workspaceNamesFrom } from "./lib/deps.mjs";
import { envJsonArray, isMain, requireEnv, setOutput, summary } from "./lib/actions.mjs";

export const PER_PAGE = 100;
export const MAX_PAGES = 30; // GitHub's pulls/files endpoint stops at 3000 files.

/** A minimal GitHub REST client over fetch. */
export function restClient({ token, apiUrl = "https://api.github.com", fetchImpl = globalThis.fetch }) {
  const headers = {
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "spendwrit-tier-b-approval"
  };
  return {
    async json(route) {
      const res = await fetchImpl(`${apiUrl}/${route}`, { headers: { ...headers, accept: "application/vnd.github+json" } });
      if (!res.ok) throw new Error(`GET ${route}: HTTP ${res.status}`);
      return res.json();
    },
    /** Raw file text, or null on 404. */
    async raw(route) {
      const res = await fetchImpl(`${apiUrl}/${route}`, { headers: { ...headers, accept: "application/vnd.github.raw+json" } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GET ${route}: HTTP ${res.status}`);
      return res.text();
    }
  };
}

/**
 * List a PR's changed files, page by page until an empty or short page.
 * @returns {Promise<{ files: object[], incomplete: boolean }>}
 */
export async function listPullFiles(client, repo, number) {
  const files = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await client.json(`repos/${repo}/pulls/${number}/files?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("unexpected pulls/files response");
    if (batch.length === 0) return { files, incomplete: false };
    for (const f of batch) {
      files.push({ filename: f.filename, status: f.status, previous_filename: f.previous_filename });
    }
    if (batch.length < PER_PAGE) return { files, incomplete: false };
  }
  return { files, incomplete: true };
}

function encodePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

/**
 * Read a file at a commit through the contents API (as text; never executed).
 * Tries each repo in turn (base repo, then the fork) on an error OR a 404, so
 * a fork commit the base repo can't see is still read. Returns null only when
 * every repo answered 404; throws if any repo failed otherwise.
 */
export function contentsReader(client, repos, sha) {
  return async (filePath) => {
    let lastError;
    for (const repo of repos) {
      try {
        const text = await client.raw(`repos/${repo}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(sha)}`);
        if (text !== null && text !== undefined) return text;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError) throw lastError;
    return null;
  };
}

/** Every package.json text in a checked-out tree (main), skipping node_modules and .git. */
export function packageJsonTexts(root) {
  const texts = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === "package.json") texts.push(readFileSync(full, "utf8"));
    }
  };
  walk(root);
  return texts;
}

export async function main(env = process.env) {
  const repo = requireEnv("GITHUB_REPOSITORY");
  const number = requireEnv("PR_NUMBER");
  const baseSha = requireEnv("BASE_SHA");
  const headSha = requireEnv("HEAD_SHA");
  if (!/^\d+$/.test(number)) throw new Error("PR_NUMBER is not a number");
  if (!/^[0-9a-f]{40}$/.test(baseSha) || !/^[0-9a-f]{40}$/.test(headSha)) throw new Error("BASE_SHA/HEAD_SHA are not full SHAs");
  const headRepo = env.HEAD_REPO && /^[\w.-]+\/[\w.-]+$/.test(env.HEAD_REPO) ? env.HEAD_REPO : repo;
  const client = restClient({ token: requireEnv("GITHUB_TOKEN"), apiUrl: env.GITHUB_API_URL || "https://api.github.com" });

  const ppFile = env.PROTECTED_PATHS_FILE || ".github/protected-paths.txt";
  const protectedPathsText = existsSync(ppFile) ? readFileSync(ppFile, "utf8") : null;

  const { files, incomplete } = await listPullFiles(client, repo, number);
  const result = await classify({
    files,
    labels: envJsonArray("PR_LABELS"),
    protectedPathsText,
    readBase: contentsReader(client, [repo], baseSha),
    readHead: contentsReader(client, headRepo === repo ? [repo] : [repo, headRepo], headSha),
    workspaceNames: workspaceNamesFrom(packageJsonTexts(".")),
    incomplete
  });

  summary(`## tier-b-approval: classify\n\n${files.length} changed file(s) read from the API at \`${headSha.slice(0, 12)}\`.\n\n${summaryMarkdown(result)}`);
  setOutput("tier", result.tier);
  setOutput("matched", JSON.stringify(result.matched.slice(0, 200)));
  setOutput("reasons", JSON.stringify(result.reasons));
  return result;
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    // Fail closed: the workflow treats a failed classify as Tier B.
    console.error(`classify failed: ${err.message}`);
    try {
      summary(`## tier-b-approval: classify failed\n\n${String(err.message).replace(/[<>`|]/g, "")}\n\nTreated as Tier B.`);
    } catch {
      // ignore
    }
    process.exit(1);
  });
}
