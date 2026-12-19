#!/usr/bin/env node
// Generate keys workflow, job 2 (contents: write, no secrets): merge the
// public JWKs from job 1 into the sites' committed key files.
//
//   <site source dir>/<publicDir>/.well-known/jwks.json                       (ES256, per origin)
//   sites/buyer/public/.well-known/http-message-signatures-directory          (Ed25519, Web Bot Auth)
//
// Existing keys are kept, so rotation leaves old public keys verifiable.
// Usage: node publish-jwks.mjs <public-keys.json>
// Prints the changed file paths (one per line) to stdout.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMain, summary } from "./lib/actions.mjs";
import { assertPublicJwk, mergeJwks } from "./lib/jwk.mjs";
import { loadTargets, resolveTargets } from "./lib/targets.mjs";

/** Where a site's committed public files live (first existing source, else the first source). */
export function publicDirFor(targets, resolved, siteId) {
  const live = resolved.pages.find((p) => p.id === siteId);
  const source = live ? live.source : targets.pages.find((p) => p.id === siteId)?.sources[0];
  if (!source) throw new Error(`unknown site ${siteId}`);
  return path.join(source.dir, source.publicDir);
}

export function publish(entries, root = ".") {
  if (!Array.isArray(entries)) throw new Error("public-keys.json must be an array");
  const targets = loadTargets(root);
  const resolved = resolveTargets(targets, root);
  const byFile = new Map();
  for (const e of entries) {
    assertPublicJwk(e.jwk);
    if (typeof e.file !== "string" || e.file.includes("..") || e.file.startsWith("/")) throw new Error(`bad file ${e.file}`);
    const rel = path.join(publicDirFor(targets, resolved, e.site), e.file);
    if (!byFile.has(rel)) byFile.set(rel, []);
    byFile.get(rel).push(e.jwk);
  }
  const changed = [];
  for (const [rel, keys] of byFile) {
    const full = path.join(root, rel);
    let existing = null;
    try {
      existing = readFileSync(full, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const { text, added } = mergeJwks(existing, keys);
    // Belt and braces: the file we are about to write must not hold a private member.
    if (/"(?:d|p|q|dp|dq|qi|k)"\s*:/.test(text)) throw new Error(`refusing to write ${rel}: private member found`);
    if (added.length === 0) continue;
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
    changed.push({ file: rel, added });
  }
  return changed;
}

if (isMain(import.meta.url)) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error("usage: publish-jwks.mjs <public-keys.json>");
    const changed = publish(JSON.parse(readFileSync(file, "utf8")));
    const lines = ["## Public keys", ""];
    if (changed.length === 0) lines.push("No new public keys to commit.");
    for (const c of changed) lines.push(`- \`${c.file}\`: added ${c.added.map((k) => `\`${k}\``).join(", ")}`);
    summary(lines.join("\n"));
    for (const c of changed) process.stdout.write(`${c.file}\n`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
