// Tier classification shared by tier-b-approval (REST, never checks out PR
// code) and size-check (git). Fails closed: anything it cannot decide is Tier B.

import { parsePatterns, matchPaths } from "./globs.mjs";
import { isMigration, migrationProblems } from "./migrations.mjs";
import { isLockfile, isPackageJson, lockfileChanges, newDependencies } from "./deps.mjs";

export const TIER_B_LABEL = "tier-b";

/**
 * @typedef {{ filename: string, status?: string, previous_filename?: string }} ChangedFile
 * @typedef {{
 *   tier: "A" | "B",
 *   reasons: string[],
 *   matched: { path: string, patterns: string[] }[],
 *   newDependencies: { file: string, added: string[], nonRegistry: string[], fields: string[] }[],
 *   lockfiles: { file: string, added: string[], changed: string[] }[],
 *   migrations: { file: string, problems: string[] }[],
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
 * @param {Set<string>} [args.workspaceNames]  workspace package names on main (local code, not new dependencies)
 * @param {boolean} [args.incomplete]  the file list may be truncated
 * @returns {Promise<Classification>}
 */
export async function classify({ files, labels, protectedPathsText, readBase, readHead, workspaceNames = new Set(), incomplete = false }) {
  const reasons = [];
  const errors = [];
  let matched = [];
  const deps = [];
  const locks = [];
  const migrations = [];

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

  // package.json and lockfiles are read through readBase/readHead as text and
  // parsed as JSON data. Nothing is installed or executed. A file the PR does
  // not remove must be readable at head; otherwise this fails closed.
  for (const f of files) {
    const pkgJson = isPackageJson(f.filename);
    const lock = isLockfile(f.filename);
    if ((!pkgJson && !lock) || f.status === "removed") continue;
    const sameKind = (p) => (pkgJson ? isPackageJson(p) : isLockfile(p));
    const basePath = f.previous_filename && sameKind(f.previous_filename) ? f.previous_filename : f.filename;
    try {
      const [baseText, headText] = await Promise.all([
        f.status === "added" || (f.previous_filename && !sameKind(f.previous_filename)) ? Promise.resolve(null) : readBase(basePath),
        readHead(f.filename)
      ]);
      if (headText === null || headText === undefined) throw new Error("not readable at the head commit (and the PR does not remove it)");
      if (pkgJson) {
        const { added, nonRegistry, fields } = newDependencies({ baseText, headText, workspaceNames });
        if (added.length > 0 || nonRegistry.length > 0 || fields.length > 0) deps.push({ file: f.filename, added, nonRegistry, fields });
      } else {
        const { added, changed } = lockfileChanges({ baseText, headText });
        if (added.length > 0 || changed.length > 0) locks.push({ file: f.filename, added, changed });
      }
    } catch (err) {
      errors.push(`${f.filename}: ${err.message}`);
      reasons.push(`${f.filename} could not be compared, so this PR is Tier B`);
    }
  }

  // Migrations are read as text too, never run. Only a new file that just adds is Tier A.
  for (const f of files) {
    if (!isMigration(f.filename) && !(f.previous_filename && isMigration(f.previous_filename))) continue;
    try {
      const problems = f.status === "added" ? migrationProblems(f.filename, await readHead(f.filename)) : [`an existing migration file is ${f.status ?? "changed"}`];
      if (problems.length > 0) {
        migrations.push({ file: f.filename, problems });
        reasons.push(`${f.filename} does more than add: ${problems.join("; ")}`);
      }
    } catch (err) {
      errors.push(`${f.filename}: ${err.message}`);
      reasons.push(`${f.filename} could not be read, so this PR is Tier B`);
    }
  }
  const names = deps.flatMap((d) => [...d.added, ...d.nonRegistry]);
  if (names.length > 0) reasons.push(`new dependencies: ${names.join(", ")}`);
  for (const d of deps) {
    if (d.fields.length > 0) reasons.push(`${d.file} changes ${d.fields.map((x) => `"${x}"`).join(", ")}`);
  }
  for (const l of locks) {
    const parts = [];
    if (l.added.length > 0) parts.push(`${l.added.length} new package(s)`);
    if (l.changed.length > 0) parts.push(`${l.changed.length} changed resolved host / integrity`);
    reasons.push(`${l.file}: ${parts.join(", ")}`);
  }

  const tier = label || incomplete || errors.length > 0 || matched.length > 0 || deps.length > 0 || locks.length > 0 || migrations.length > 0 ? "B" : "A";
  return { tier, reasons, matched, newDependencies: deps, lockfiles: locks, migrations, label, errors };
}

/** Escape text for a Markdown table cell or inline code. */
export function md(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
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
    lines.push("No protected path, no new dependency, no package.json script/workspace/override change, no lockfile package or source change, no migration that does more than add and no `tier-b` label: Tier A, no approval needed.");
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
    lines.push("", "| package.json | New dependency names | Changed fields |", "|---|---|---|");
    for (const d of result.newDependencies) {
      const names = [...d.added, ...d.nonRegistry].map((n) => `\`${md(n)}\``).join(", ");
      lines.push(`| \`${md(d.file)}\` | ${names} | ${(d.fields ?? []).map((n) => `\`${md(n)}\``).join(", ")} |`);
    }
  }
  for (const l of result.lockfiles ?? []) {
    lines.push("", `Lockfile \`${md(l.file)}\`:`);
    for (const a of l.added.slice(0, limit)) lines.push(`- new: \`${md(a)}\``);
    for (const c of l.changed.slice(0, limit)) lines.push(`- changed: \`${md(c)}\``);
    if (l.added.length + l.changed.length > 2 * limit) lines.push("- ...");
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
