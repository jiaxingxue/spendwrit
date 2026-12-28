#!/usr/bin/env node
// size-check: a Tier A PR may change at most 1,500 lines, not counting
// fixtures and package-lock.json files (build plan: only those two are left
// out). A binary file counts as BINARY_LINES lines. Tier B PRs (a protected
// path, a new dependency, a package.json script/workspace/override change, a
// lockfile package or source change, a migration that does more than add, or the
// "tier-b" label) may be larger, because Chris reviews them anyway (DECISIONS.md D7, D31).
//
// Env: EVENT_NAME, BASE_SHA, HEAD_SHA, PR_LABELS (JSON array). Needs full
// history (actions/checkout fetch-depth: 0).

import { execFileSync } from "node:child_process";
import { classify, md, summaryMarkdown } from "./lib/classify.mjs";
import { isPackageJson, workspaceNamesFrom } from "./lib/deps.mjs";
import { parsePatterns, matchingPatterns } from "./lib/globs.mjs";
import { envJsonArray, isMain, setOutput, summary } from "./lib/actions.mjs";

export const LIMIT = 1500;

/** Not counted towards the limit (gitignore-style, see lib/globs.mjs). */
export const EXCLUDED = ["**/fixtures/**", "**/package-lock.json"];

/** Lines a changed binary file counts as (git reports no line counts for it). */
export const BINARY_LINES = 1;

/**
 * Parse `git diff --numstat -z -M` output.
 * @returns {{ path: string, oldPath?: string, added: number, deleted: number, binary: boolean }[]}
 */
export function parseNumstatZ(out) {
  const parts = out.split("\0");
  const entries = [];
  let i = 0;
  while (i < parts.length) {
    const head = parts[i];
    if (head === "" || head === undefined) {
      i += 1;
      continue;
    }
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) throw new Error(`unexpected numstat record: ${JSON.stringify(head.slice(0, 80))}`);
    const binary = m[1] === "-" || m[2] === "-";
    const added = binary ? 0 : Number(m[1]);
    const deleted = binary ? 0 : Number(m[2]);
    if (m[3] === "") {
      // rename/copy: old and new path follow as separate fields
      entries.push({ oldPath: parts[i + 1], path: parts[i + 2], added, deleted, binary });
      i += 3;
    } else {
      entries.push({ path: m[3], added, deleted, binary });
      i += 1;
    }
  }
  return entries;
}

/**
 * Parse `git diff --name-status -z -M` output into changed-file records.
 * @returns {{ filename: string, status: string, previous_filename?: string }[]}
 */
export function parseNameStatusZ(out) {
  const parts = out.split("\0");
  const files = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i];
    if (!code) {
      i += 1;
      continue;
    }
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      files.push({ filename: parts[i + 2], previous_filename: letter === "R" ? parts[i + 1] : undefined, status: letter === "R" ? "renamed" : "added" });
      i += 3;
    } else {
      const status = letter === "A" ? "added" : letter === "D" ? "removed" : "modified";
      files.push({ filename: parts[i + 1], status });
      i += 2;
    }
  }
  return files;
}

/**
 * Count changed lines, leaving out excluded paths.
 * @param {ReturnType<typeof parseNumstatZ>} entries
 */
export function countChangedLines(entries, excluded = EXCLUDED) {
  const patterns = parsePatterns(excluded.join("\n"));
  let total = 0;
  const counted = [];
  const skipped = [];
  for (const e of entries) {
    const isExcluded = matchingPatterns(patterns, e.path).length > 0 && (!e.oldPath || matchingPatterns(patterns, e.oldPath).length > 0);
    const lines = e.binary ? BINARY_LINES : e.added + e.deleted;
    if (isExcluded) skipped.push({ ...e, lines });
    else {
      counted.push({ ...e, lines });
      total += lines;
    }
  }
  counted.sort((a, b) => b.lines - a.lines);
  return { total, counted, skipped };
}

/** The size verdict. */
export function verdict({ total, tier, limit = LIMIT }) {
  if (total <= limit) return { pass: true, message: `${total} changed line(s), within the ${limit}-line Tier A limit.` };
  if (tier === "B") return { pass: true, message: `${total} changed line(s), over ${limit}, allowed because this PR is Tier B (Chris reviews it).` };
  return {
    pass: false,
    message:
      `${total} changed line(s) is over the ${limit}-line limit for a Tier A PR. ` +
      "Split it into smaller PRs (one deliverable each; fixtures and lockfiles don't count), " +
      "or, if Chris should review it as one piece, add the label `tier-b` (that also makes tier-b-approval wait for him)."
  };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function gitShow(sha, filePath) {
  try {
    return execFileSync("git", ["show", `${sha}:${filePath}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

export async function main(env = process.env) {
  if (env.EVENT_NAME !== "pull_request") {
    summary("## size-check\n\nNot a pull request (push to main): nothing to check.");
    return { pass: true };
  }
  const base = env.BASE_SHA;
  const head = env.HEAD_SHA;
  if (!/^[0-9a-f]{40}$/.test(base ?? "") || !/^[0-9a-f]{40}$/.test(head ?? "")) throw new Error("BASE_SHA/HEAD_SHA must be full SHAs");

  const range = `${base}...${head}`;
  const { total, counted, skipped } = countChangedLines(parseNumstatZ(git(["diff", "--numstat", "-z", "-M", range])));
  const files = parseNameStatusZ(git(["diff", "--name-status", "-z", "-M", range]));

  // Only main's copy counts. If main has none, classify() makes the PR Tier B
  // (never the PR's own copy: a PR must not choose its own protection).
  const protectedPathsText = gitShow(base, ".github/protected-paths.txt");
  const mainPkgs = git(["ls-tree", "-r", "-z", "--name-only", base])
    .split("\0")
    .filter((p) => p && isPackageJson(p))
    .map((p) => gitShow(base, p))
    .filter((t) => t !== null);

  const result = await classify({
    files,
    labels: envJsonArray("PR_LABELS"),
    protectedPathsText,
    readBase: async (p) => gitShow(base, p),
    readHead: async (p) => gitShow(head, p),
    workspaceNames: workspaceNamesFrom(mainPkgs)
  });
  const v = verdict({ total, tier: result.tier });

  const lines = [`## size-check: ${v.pass ? "pass" : "FAIL"}`, "", v.message, ""];
  const binaries = counted.filter((c) => c.binary);
  lines.push(`Counted ${counted.length} file(s); left out ${skipped.length} (fixtures, lockfiles).`, "");
  if (binaries.length > 0) lines.push(`${binaries.length} binary file(s) counted as ${BINARY_LINES} line each: ${binaries.slice(0, 15).map((b) => `\`${md(b.path)}\``).join(", ")}${binaries.length > 15 ? ", ..." : ""}.`, "");
  if (counted.length > 0) {
    lines.push("| File | Lines |", "|---|---|");
    for (const c of counted.slice(0, 15)) lines.push(`| \`${md(c.path)}\` | ${c.lines} |`);
    if (counted.length > 15) lines.push(`| ... ${counted.length - 15} more | |`);
    lines.push("");
  }
  lines.push(summaryMarkdown(result));
  summary(lines.join("\n"));
  setOutput("lines", total);
  setOutput("tier", result.tier);
  return v;
}

if (isMain(import.meta.url)) {
  main()
    .then((v) => {
      if (!v.pass) {
        console.error(v.message);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(`size-check failed: ${err.message}`);
      process.exit(1);
    });
}
