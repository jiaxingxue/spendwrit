#!/usr/bin/env node
// secret-scan, part 2 (gitleaks is part 1): grep the lines a PR or push ADDS
// for the key shapes this project handles. Findings are printed redacted.
//
// Usage: node scan-secrets.mjs <base-sha> <head-sha>
//   Scans `git diff <base>...<head>` (added lines only).
// Allowlist: .github/secret-scan-allowlist.txt (gitignore-style paths, read
// from the checkout; it lives under .github/, so changing it is Tier B/C).
// Use it only for obviously fake fixtures; prefer generating test keys at test
// time instead of committing them.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parsePatterns, matchingPatterns } from "./lib/globs.mjs";
import { isMain, summary } from "./lib/actions.mjs";
import { md } from "./lib/classify.mjs";

export const RULES = [
  { id: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-style-key", re: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/, needsDigit: true },
  { id: "slack-token", re: /\bxox[abposre]-[A-Za-z0-9-]{10,}/ },
  { id: "stripe-restricted-key", re: /\brk_(?:test|live)_[A-Za-z0-9]{10,}/ },
  { id: "stripe-secret-key", re: /\bsk_(?:test|live)_[A-Za-z0-9]{10,}/ },
  { id: "stripe-webhook-secret", re: /\bwhsec_[A-Za-z0-9+/=]{10,}/ },
  { id: "pem-private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  // A JWK private member: "d": "<base64url>" (JSON) or d: "<base64url>" (JS).
  { id: "jwk-private-d", re: /(?:"d"|(?<![\w$])d)\s*:\s*["'][A-Za-z0-9_-]{32,}["']/ }
];

/**
 * Scan one line. Returns the ids of the rules that hit.
 * @param {string} line
 */
export function scanLine(line) {
  const hits = [];
  for (const rule of RULES) {
    const m = rule.re.exec(line);
    if (!m) continue;
    if (rule.needsDigit && !/\d/.test(m[0])) continue;
    hits.push({ rule: rule.id, redacted: `${m[0].slice(0, 6)}...(${m[0].length} chars)` });
  }
  return hits;
}

/**
 * Parse a unified diff and return added lines with their file and line number.
 * @param {string} diff
 */
export function addedLines(diff) {
  const out = [];
  let file = null;
  let lineNo = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4);
      file = name === "/dev/null" ? null : name.replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (file === null) continue;
    if (line.startsWith("+")) {
      out.push({ file, line: lineNo, text: line.slice(1) });
      lineNo += 1;
    } else if (line.startsWith(" ")) {
      lineNo += 1;
    }
  }
  return out;
}

/**
 * @param {string} diff
 * @param {string} [allowlistText]
 */
export function scanDiff(diff, allowlistText = "") {
  const allow = parsePatterns(allowlistText);
  const findings = [];
  const allowed = [];
  for (const a of addedLines(diff)) {
    for (const hit of scanLine(a.text)) {
      const record = { file: a.file, line: a.line, ...hit };
      if (matchingPatterns(allow, a.file).length > 0) allowed.push(record);
      else findings.push(record);
    }
  }
  return { findings, allowed };
}

if (isMain(import.meta.url)) {
  const [base, head] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}$/.test(base ?? "") || !/^[0-9a-f]{40}$/.test(head ?? "")) {
    console.error("usage: scan-secrets.mjs <base-sha> <head-sha> (full SHAs)");
    process.exit(2);
  }
  const diff = execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "-U0", "--src-prefix=a/", "--dst-prefix=b/", `${base}...${head}`], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024
  });
  const allowFile = ".github/secret-scan-allowlist.txt";
  const { findings, allowed } = scanDiff(diff, existsSync(allowFile) ? readFileSync(allowFile, "utf8") : "");
  const lines = ["## secret-scan: key-pattern grep", ""];
  if (findings.length === 0) lines.push("No key-shaped strings in the added lines.");
  for (const f of findings) lines.push(`- **${f.rule}** in \`${md(f.file)}\` line ${f.line} (${md(f.redacted)})`);
  if (allowed.length > 0) {
    lines.push("", `Allowed by ${allowFile}:`);
    for (const f of allowed) lines.push(`- ${f.rule} in \`${md(f.file)}\` line ${f.line}`);
  }
  if (findings.length > 0) {
    lines.push("", "Remove the value, rewrite the branch history so it is gone, and rotate the key if it was ever real. Generate test keys at test time instead of committing them.");
  }
  summary(lines.join("\n"));
  for (const f of findings) console.error(`${f.file}:${f.line}: ${f.rule} ${f.redacted}`);
  process.exit(findings.length > 0 ? 1 : 0);
}
