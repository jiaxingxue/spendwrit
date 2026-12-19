// Tier classification shared by tier-b-approval (REST, never checks out PR
// code) and size-check (git). Fails closed: anything it cannot decide is Tier B.

import { parsePatterns, matchPaths } from "./globs.mjs";
import { isPackageJson, newDependencies } from "./deps.mjs";

export const TIER_B_LABEL = "tier-b";

/**
 * @typedef {{ filename: string, status?: string, previous_filename?: string }} ChangedFile
 * @typedef {{
 *   tier: "A" | "B",
 *   reasons: string[],
 *   matched: { path: string, patterns: string[] }[],
 *   newDependencies: { file: string, added: string[], nonRegistry: string[] }[],
 *   label: boolean,
 *   errors: string[]
 * }} Classification
 */

/**
 * Every path a change touches: the new name and, for renames, the old one.
 * @param {ChangedFile[]} files
 */
export function touchedPaths(files) {
  const out = new Set();
  for (const f of files) {
    if (f.filename) out.add(f.filename);
    if (f.previous_filename) out.add(f.previous_filename);
  }
  return [...out].sort();
}

/**
 * @param {object} args
 * @param {ChangedFile[]} args.files
 * @param {string[]} args.labels
 * @param {string | null} args.protectedPathsText  contents of protected-paths.txt from main (null if missing)
 * @param {(path: string) => Promise<string | null>} args.readBase  file text at base, null if absent
 * @param {(path: string) => Promise<string | null>} args.readHead  file text at head, null if absent
 * @param {Set<string>} args.knownNames  dependency and package names already on main
 * @param {boolean} [args.incomplete]  the file list may be truncated
 * @returns {Promise<Classification>}
 */
export async function classify({ files, labels, protectedPathsText, readBase, readHead, knownNames, incomplete = false }) {
  const reasons = [];
  const errors = [];
  let matched = [];
  const deps = [];

  const label = labels.includes(TIER_B_LABEL);
  if (label) reasons.push(`label "${TIER_B_LABEL}" is set`);

  if (incomplete) reasons.push("the changed-file list could not be read completely (GitHub lists at most 3000 files)");

  if (protectedPathsText === null) {
    errors.push(".github/protected-paths.txt is missing on main");
    reasons.push("protected-paths.txt is missing on main, so every PR is Tier B");
  } else {
    try {
      const patterns = parsePatterns(protectedPathsText);
      matched = matchPaths(patterns, touchedPaths(files));
      if (matched.length > 0) reasons.push(`${matched.length} changed path(s) match protected-paths.txt`);
    } catch (err) {
      errors.push(`protected-paths.txt: ${err.message}`);
      reasons.push("protected-paths.txt could not be parsed, so this PR is Tier B");
    }
  }

  for (const f of files) {
    if (!isPackageJson(f.filename) || f.status === "removed") continue;
    const basePath = f.previous_filename && isPackageJson(f.previous_filename) ? f.previous_filename : f.filename;
    try {
      const [baseText, headText] = await Promise.all([
        f.status === "added" ? Promise.resolve(null) : readBase(basePath),
        readHead(f.filename)
      ]);
      const { added, nonRegistry } = newDependencies({ baseText, headText, knownNames });
      if (added.length > 0 || nonRegistry.length > 0) {
        deps.push({ file: f.filename, added, nonRegistry });
      }
    } catch (err) {
      errors.push(`${f.filename}: ${err.message}`);
      reasons.push(`${f.filename} could not be compared, so this PR is Tier B`);
    }
  }
  if (deps.length > 0) {
    const names = deps.flatMap((d) => [...d.added, ...d.nonRegistry]);
    reasons.push(`new dependencies: ${names.join(", ")}`);
  }

  const tier = label || incomplete || errors.length > 0 || matched.length > 0 || deps.length > 0 ? "B" : "A";
  return { tier, reasons, matched, newDependencies: deps, label, errors };
}

/** Escape text for a Markdown table cell or inline code. */
export function md(text) {
  return String(text)
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Markdown summary for a classification.
 * @param {Classification} result
 * @param {number} [limit]
 */
export function summaryMarkdown(result, limit = 100) {
  const lines = [];
  lines.push(`### Tier ${result.tier}`);
  lines.push("");
  if (result.reasons.length === 0) {
    lines.push("No protected path, no new dependency and no `tier-b` label: Tier A, no approval needed.");
  } else {
    for (const r of result.reasons) lines.push(`- ${md(r)}`);
  }
  if (result.matched.length > 0) {
    lines.push("", "| Changed path | Protected pattern |", "|---|---|");
    for (const m of result.matched.slice(0, limit)) {
      lines.push(`| \`${md(m.path)}\` | \`${m.patterns.map(md).join("`, `")}\` |`);
    }
    if (result.matched.length > limit) lines.push(`| ... ${result.matched.length - limit} more | |`);
  }
  if (result.newDependencies.length > 0) {
    lines.push("", "| package.json | New dependency names |", "|---|---|");
    for (const d of result.newDependencies) {
      lines.push(`| \`${md(d.file)}\` | ${[...d.added, ...d.nonRegistry].map((n) => `\`${md(n)}\``).join(", ")} |`);
    }
  }
  if (result.errors.length > 0) {
    lines.push("", "Errors (fail closed to Tier B):");
    for (const e of result.errors) lines.push(`- ${md(e)}`);
  }
  if (result.tier === "B") {
    lines.push("", "Tier B: the `tier-b-approval` check waits for Chris to approve the `tier-b` environment.");
  }
  return lines.join("\n") + "\n";
}
