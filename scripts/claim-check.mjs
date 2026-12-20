#!/usr/bin/env node
// claim-check: standards-wording guard (WS12). Node 22, no dependencies.
//
// Usage: node scripts/claim-check.mjs [--root <dir>] [--json]
//   default: scan `git ls-files` of the current repo; with --root, walk that directory.
//
// Scanned files (.md .html .htm .txt): docs/ (not docs/handoff/), submission/, README.md,
// sites/**/public/**, sites/**/*.html, packages/*/README.md.
// A line containing `claim-check-ignore-line: <reason>` is skipped (a reason is required).
// Pinned data comes from docs/standards/versions.json next to this script's repo.
//
// Rules (a "sentence" is a paragraph, with hard-wrapped lines joined, split after . ! ?; HTML tags, inline code and URLs are removed first):
//   latest-version       "latest" used as the version of a protocol in versions.json
//   unpinned-version     a pinRequired protocol is mentioned in a sentence that lacks its pinned version pattern
//   banned-claim         tamper-proof, PCI compliant, production-ready payments, real money (not "no real money")
//   rfc9421-authority    RFC 9421 / Web Bot Auth sentence that says authorization/authority without a negation
//   acquiring-simulated  acquiring/acquirer in a sentence without "simulated" (sites/, submission/, README.md)
//   not-used-claimed     WebMCP, x402 or Rekor described as implemented or used, without a negation directly before the verb (<= 2 words between)
//   devpost-keyword      submission/devpost.md lacks a design section 10 keyword, "site-funded" or "rate-limited"
//   ignore-reason        ignore marker without a reason
import console from "node:console";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const asJson = args.includes("--json");
const rootIdx = args.indexOf("--root");
const rootArg = rootIdx >= 0 ? args[rootIdx + 1] : undefined;
if (rootIdx >= 0 && !rootArg) {
  console.error("claim-check: --root needs a directory");
  process.exit(2);
}

const repoRoot = resolve(here, "..");
const matrix = JSON.parse(
  readFileSync(join(repoRoot, "docs", "standards", "versions.json"), "utf8"),
);
const protocols = matrix.protocols.map((p) => ({
  ...p,
  mention: p.mentionRegexes.map((r) => new RegExp(r, p.flags ?? "")),
  pin: p.requiredVersionPattern
    ? new RegExp(p.requiredVersionPattern, "i")
    : null,
}));
const anyMention = (p, s) => p.mention.some((r) => r.test(s));

const DEVPOST_KEYWORDS = [
  "procurement",
  "purchase approval",
  "spending authority",
  "UCP checkout",
  "AP2 mandates",
  "prompt-injection defence",
  "agentic commerce",
  "audit receipts",
  "site-funded",
  "rate-limited",
];

const TEXT_EXT = /\.(md|html|htm|txt)$/i;

function inScope(rel) {
  if (!TEXT_EXT.test(rel)) return false;
  if (rel.startsWith("docs/handoff/")) return false;
  if (rel.startsWith("docs/") || rel.startsWith("submission/")) return true;
  if (rel === "README.md") return true;
  if (/^sites\/[^/]+\/public\//.test(rel)) return true;
  if (/^sites\/.+\.(html|htm)$/i.test(rel)) return true;
  if (/^packages\/[^/]+\/README\.md$/.test(rel)) return true;
  return false;
}

function walk(dir, base, out) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, base, out);
    else out.push(relative(base, full).split(sep).join("/"));
  }
}

function listFiles() {
  if (rootArg) {
    const base = resolve(rootArg);
    const out = [];
    walk(base, base, out);
    return { base, files: out };
  }
  const base = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: base,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  return { base, files: out.filter((f) => existsSync(join(base, f))) };
}

const blank = (m) => " ".repeat(m.length);
// Length-preserving cleanup so sentence offsets still map back to source lines.
function cleanKeepLength(t) {
  return t
    .replace(/<[^>]*>/g, blank)
    .replace(/`[^`]*`/g, blank)
    .replace(/https?:\/\/\S+/g, blank)
    .replace(/\]\([^)]*\)/g, (m) => "]" + blank(m).slice(1));
}

const BLOCK_START = /^\s*(?:[-*+]\s|\d+[.)]\s|#|\|)/;
const BLOCK_SINGLE = /^\s*(?:#|\|)/;

// Group hard-wrapped lines into paragraphs: [{ text, starts: [[offset, line]] }].
function paragraphsOf(lines) {
  const paras = [];
  let cur = null;
  let single = false;
  for (const { n, text } of lines) {
    if (!text.trim()) {
      cur = null;
      continue;
    }
    if (!cur || single || BLOCK_START.test(text)) {
      cur = { text: "", starts: [] };
      paras.push(cur);
    }
    single = BLOCK_SINGLE.test(text);
    if (cur.text) cur.text += " ";
    cur.starts.push([cur.text.length, n]);
    cur.text += text;
  }
  return paras;
}

// Sentences of a paragraph with the source line on which each one starts.
function sentencesOf(para) {
  const cleaned = cleanKeepLength(para.text);
  const out = [];
  const re = /(?:[^.!?]|[.!?]+(?!\s|$))*(?:[.!?]+(?=\s|$)|$)/g;
  let m;
  while ((m = re.exec(cleaned)) && m[0] !== "") {
    const lead = m[0].length - m[0].trimStart().length;
    const sentence = m[0].trim();
    if (sentence) {
      const at = m.index + lead;
      let line = para.starts[0][1];
      for (const [off, n] of para.starts) if (off <= at) line = n;
      out.push({ s: sentence, line });
    }
    if (re.lastIndex >= cleaned.length) break;
  }
  return out;
}

// A negation directly before the term: at most two non-conjunction words between.
const NEG_WORD =
  "(?:not|never|no|isn't|aren't|doesn't|don't|without|neither|nor|rather than|instead of)";
const GAP = "(?:(?!(?:and|but|yet|while|whereas)\\b)[\\w'-]+\\s+){0,2}";
const NEG_BEFORE = new RegExp(`\\b${NEG_WORD}\\s+${GAP}$`, "i");
function hasUnnegated(s, re) {
  const g = new RegExp(
    re.source,
    re.flags.includes("g") ? re.flags : re.flags + "g",
  );
  for (const m of s.matchAll(g)) {
    if (!NEG_BEFORE.test(s.slice(0, m.index))) return true;
  }
  return false;
}

const findings = [];
const add = (file, line, rule, message) =>
  findings.push({ file, line, rule, message });

function checkSentence(file, n, s, userFacing) {
  if (userFacing) {
    const l = s.replace(/sim-acquirer/gi, " ");
    if (/\bacquir(?:ing|er)\b/i.test(l) && !/simulated/i.test(l)) {
      add(
        file,
        n,
        "acquiring-simulated",
        'the acquiring leg must be called "simulated" in the same sentence',
      );
    }
  }
  for (const p of protocols) {
    for (const r of p.mentionRegexes) {
      const src = `(?:\\blatest\\s+(?:(?:version|release|revision|draft|spec)\\s+of\\s+)?(?:the\\s+)?(?:${r})|(?:${r})\\s+(?:version\\s+)?\\(?latest\\b)`;
      if (new RegExp(src, p.flags ?? "").test(s)) {
        add(
          file,
          n,
          "latest-version",
          `"latest" used as a version for ${p.name}; say ${p.version}`,
        );
        break;
      }
    }
  }
  for (const p of protocols) {
    if (p.pinRequired && p.pin && anyMention(p, s) && !p.pin.test(s)) {
      add(
        file,
        n,
        "unpinned-version",
        `${p.name} mentioned without its pinned version (${p.version}) in the same sentence`,
      );
    }
  }
  if (
    /tamper[- ]?proof/i.test(s) &&
    !/\b(not|never|no|isn't)\b[^.]{0,25}tamper[- ]?proof/i.test(s)
  ) {
    add(
      file,
      n,
      "banned-claim",
      'say "detects edits to any recorded receipt", not tamper-proof',
    );
  }
  if (
    /PCI[- ]compliant/i.test(s) &&
    !/\b(not|never|no|isn't)\b[^.]{0,25}PCI[- ]compliant/i.test(s)
  ) {
    add(file, n, "banned-claim", "PCI compliant is not claimed");
  }
  if (
    /production[- ]ready\s+payments?/i.test(s) &&
    !/\b(not|never|no|isn't)\b[^.]{0,25}production[- ]ready/i.test(s)
  ) {
    add(file, n, "banned-claim", "production-ready payments is not claimed");
  }
  if (
    /\breal[- ]money\b/i.test(s) &&
    !/\b(no|not|never|without|zero)\s+(any\s+)?real[- ]money/i.test(s)
  ) {
    add(
      file,
      n,
      "banned-claim",
      'real money claim; say "SANDBOX, no real money"',
    );
  }
  if (
    protocols.some((p) => p.identityOnly && anyMention(p, s)) &&
    hasUnnegated(s, /\b(?:authori[sz]\w*|authority|permission\w*)\b/i)
  ) {
    add(
      file,
      n,
      "rfc9421-authority",
      "RFC 9421 / Web Bot Auth is identity, not authority",
    );
  }
  for (const p of protocols.filter((x) => x.status === "not_used")) {
    if (
      anyMention(p, s) &&
      hasUnnegated(
        s,
        /\b(?:implement\w*|support\w*|uses?|using|used|built on|integrat\w*|powered by|ships?|shipped)\b/i,
      )
    ) {
      add(
        file,
        n,
        "not-used-claimed",
        `${p.name} is not used; do not claim it as implemented`,
      );
    }
  }
}

function main() {
  const { base, files } = listFiles();
  for (const rel of files.filter(inScope)) {
    const text = readFileSync(join(base, rel), "utf8");
    const userFacing =
      rel.startsWith("sites/") ||
      rel.startsWith("submission/") ||
      rel === "README.md";
    const lines = [];
    text.split(/\r?\n/).forEach((line, i) => {
      const n = i + 1;
      const m = /claim-check-ignore-line:(.*)$/.exec(line);
      if (m) {
        if (!m[1].replace(/--!?>.*$/, "").trim())
          add(
            rel,
            n,
            "ignore-reason",
            "claim-check-ignore-line needs a reason",
          );
        return;
      }
      lines.push({ n, text: line });
    });
    for (const para of paragraphsOf(lines))
      for (const { s, line } of sentencesOf(para))
        checkSentence(rel, line, s, userFacing);
  }
  if (files.includes("submission/devpost.md")) {
    const text = readFileSync(
      join(base, "submission/devpost.md"),
      "utf8",
    ).toLowerCase();
    for (const k of DEVPOST_KEYWORDS) {
      if (!text.includes(k.toLowerCase()))
        add(
          "submission/devpost.md",
          1,
          "devpost-keyword",
          `missing keyword "${k}"`,
        );
    }
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        { ok: findings.length === 0, count: findings.length, findings },
        null,
        2,
      ),
    );
  } else {
    for (const f of findings)
      console.log(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    console.log(
      findings.length
        ? `claim-check: ${findings.length} problem(s)`
        : "claim-check: ok",
    );
  }
  process.exit(findings.length ? 1 : 0);
}

main();
