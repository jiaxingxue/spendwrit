#!/usr/bin/env node
// mandate-must-reject, before packages/mandates exists: check the frozen F2
// must-reject fixtures are present and parse. Once packages/mandates exists
// the workflow runs its `test:must-reject` script instead.
//
// Usage: node check-must-reject.mjs [dir]   (default packages/contracts/fixtures/must-reject)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isMain, summary } from "./lib/actions.mjs";

export const DEFAULT_DIR = "packages/contracts/fixtures/must-reject";

/**
 * Parse every .json / .jsonl file under dir (recursively).
 * @returns {{ ok: boolean, files: { file: string, cases: number, error?: string }[], problems: string[] }}
 */
export function checkMustReject(dir) {
  const problems = [];
  const files = [];
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, files, problems: [`${dir} does not exist`] };
  }
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.jsonl?$/.test(entry.name)) files.push(parseFile(full));
    }
  };
  walk(dir);
  if (files.length === 0) problems.push(`${dir} has no .json or .jsonl files`);
  for (const f of files) if (f.error) problems.push(`${f.file}: ${f.error}`);
  const totalCases = files.reduce((n, f) => n + f.cases, 0);
  if (files.length > 0 && totalCases === 0) problems.push("the must-reject fixtures hold no cases");
  return { ok: problems.length === 0, files, problems };
}

function parseFile(file) {
  const text = readFileSync(file, "utf8");
  try {
    if (file.endsWith(".jsonl")) {
      const rows = text.split(/\r?\n/).filter((l) => l.trim() !== "");
      rows.forEach((row, i) => {
        try {
          JSON.parse(row);
        } catch (err) {
          throw new Error(`line ${i + 1}: ${err.message}`, { cause: err });
        }
      });
      return { file, cases: rows.length };
    }
    const value = JSON.parse(text);
    let cases = 1;
    if (Array.isArray(value)) cases = value.length;
    else if (value && typeof value === "object" && Array.isArray(value.cases)) cases = value.cases.length;
    return { file, cases };
  } catch (err) {
    return { file, cases: 0, error: err.message };
  }
}

if (isMain(import.meta.url)) {
  const dir = process.argv[2] || DEFAULT_DIR;
  const result = checkMustReject(dir);
  const lines = ["## mandate-must-reject", "", "packages/mandates not built yet: checked only that the must-reject fixtures are present and parse.", ""];
  for (const f of result.files) lines.push(`- \`${f.file}\`: ${f.error ? `does not parse (${f.error})` : `${f.cases} case(s)`}`);
  if (!result.ok) {
    lines.push("", "**FAIL**");
    for (const p of result.problems) lines.push(`- ${p}`);
  }
  summary(lines.join("\n"));
  if (!result.ok) {
    console.error(result.problems.join("\n"));
    process.exit(1);
  }
}
