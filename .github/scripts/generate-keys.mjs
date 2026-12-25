#!/usr/bin/env node
// Generate keys workflow, job 1 (environment "keys", contents: read).
//
// For every key listed under a worker in .github/deploy/targets.json whose
// worker exists in this repository:
//   - skip it if the worker already has that secret (unless ROTATE=true);
//   - otherwise generate the key pair in memory, pipe the private JWK straight
//     into `wrangler secret put <SECRET> --name <worker>` on stdin (never
//     printed, never written to disk), and keep only the public JWK.
// Public JWKs are written to <out>/public-keys.json for job 2 to commit.
//
// Key layout (also in .github/SETUP.md):
//   spendwrit-authority     MANDATE_SIGNING_JWK      ES256  -> buyer /.well-known/jwks.json
//                           RECEIPT_SIGNING_JWK      ES256  -> buyer /.well-known/jwks.json
//                           APPROVAL_SIGNING_JWK     ES256  -> buyer /.well-known/jwks.json
//                           WEB_BOT_AUTH_SIGNING_JWK Ed25519 -> buyer /.well-known/http-message-signatures-directory
//   spendwrit-supplier-kit-{a,b,c} QUOTE_SIGNING_JWK ES256  -> supplier-{a,b,c} /.well-known/jwks.json
//   The verifier signs nothing, so it gets no key.
//
// Usage: node generate-keys.mjs <out-dir> [--dry-run]
// Env: ROTATE ("true" to replace existing keys), CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractJsonArray, isMain, setOutput, summary } from "./lib/actions.mjs";
import { assertPublicJwk, generateJwkPair } from "./lib/jwk.mjs";
import { loadTargets, resolveTargets } from "./lib/targets.mjs";

/** Cloudflare-facing operations, injectable for tests. */
export function wranglerSecrets(root = ".") {
  const bin = path.resolve(root, "node_modules/.bin/wrangler");
  return {
    /** @returns {Set<string>} secret names on a worker; throws if the worker can't be read. */
    list(worker) {
      const res = spawnSync(bin, ["secret", "list", "--name", worker, "--format", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (res.status !== 0) throw new Error(`cannot list secrets of ${worker} (does the Worker exist? run the production deploy first): exit ${res.status}`);
      const parsed = extractJsonArray(res.stdout);
      if (parsed === null) throw new Error(`could not read the secret list of ${worker}`);
      return new Set(parsed.map((s) => s?.name).filter((n) => typeof n === "string"));
    },
    /** Pipe the value on stdin; wrangler output is discarded so nothing echoes. */
    put(worker, name, value) {
      const res = spawnSync(bin, ["secret", "put", name, "--name", worker], { input: value, encoding: "utf8", stdio: ["pipe", "ignore", "pipe"] });
      if (res.status !== 0) throw new Error(`wrangler secret put ${name} --name ${worker} failed (exit ${res.status})`);
    }
  };
}

/**
 * @param {object} args
 * @param {ReturnType<typeof resolveTargets>} args.resolved
 * @param {boolean} args.rotate
 * @param {{ list(worker: string): Set<string>, put(worker: string, name: string, value: string): void }} args.cf
 * @param {(value: string) => void} [args.mask]
 */
export function generateKeys({ resolved, rotate, cf, mask = () => {} }) {
  const rows = [];
  const published = [];
  const errors = [];
  for (const worker of resolved.workers) {
    if (worker.keys.length === 0) continue;
    let existing;
    try {
      existing = cf.list(worker.name);
    } catch (err) {
      errors.push(err.message);
      for (const k of worker.keys) rows.push({ worker: worker.name, secret: k.secret, kid: "", action: "error: worker not reachable" });
      continue;
    }
    for (const key of worker.keys) {
      if (existing.has(key.secret) && !rotate) {
        rows.push({ worker: worker.name, secret: key.secret, kid: "", action: "skipped (secret exists; run with rotate to replace)" });
        continue;
      }
      // One key at a time: a failure is recorded and the loop goes on, so
      // every key already put still gets its public JWK published.
      try {
        const { privateJwk, publicJwk } = generateJwkPair(key.alg, key.purpose);
        mask(privateJwk.d);
        assertPublicJwk(publicJwk); // before put: never store a key whose public half we can't publish
        cf.put(worker.name, key.secret, JSON.stringify(privateJwk));
        published.push({ worker: worker.name, secret: key.secret, purpose: key.purpose, site: key.publish.site, file: key.publish.file, jwk: publicJwk });
        rows.push({ worker: worker.name, secret: key.secret, kid: publicJwk.kid, action: existing.has(key.secret) ? "rotated" : "generated" });
      } catch (err) {
        errors.push(`${worker.name} ${key.secret}: ${err.message}`);
        rows.push({ worker: worker.name, secret: key.secret, kid: "", action: "error: not stored (see Errors)" });
      }
    }
  }
  return { rows, published, errors };
}

/** Write public-keys.json (public JWKs only). */
export function writePublicKeys(outDir, published) {
  for (const p of published) assertPublicJwk(p.jwk);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "public-keys.json"), `${JSON.stringify(published, null, 2)}\n`);
}

export function main(argv = process.argv.slice(2), env = process.env, { cf = wranglerSecrets("."), root = "." } = {}) {
  const outDir = argv.find((a) => !a.startsWith("--"));
  if (!outDir) throw new Error("usage: generate-keys.mjs <out-dir>");
  const rotate = env.ROTATE === "true";
  let result = { rows: [], published: [], errors: [] };
  let skippedWorkers = [];
  try {
    const resolved = resolveTargets(loadTargets(root), root);
    skippedWorkers = resolved.missingWorkers;
    result = generateKeys({ resolved, rotate, cf, mask: (v) => process.stdout.write(`::add-mask::${v}\n`) });
  } catch (err) {
    result.errors.push(err.message);
  } finally {
    // Always written, even after an error, so every key that reached a
    // Worker secret has its public JWK published by the next job.
    writePublicKeys(outDir, result.published);
  }
  const { rows, published, errors } = result;

  const lines = [`## Generate keys${rotate ? " (rotate)" : ""}`, "", "| Worker | Secret | kid | Result |", "|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${r.worker} | ${r.secret} | ${r.kid ? `\`${r.kid}\`` : ""} | ${r.action} |`);
  if (rows.length === 0) lines.push("| (none) | | | no worker with keys exists in the repository yet |");
  if (skippedWorkers.length > 0) lines.push("", `Not in the repository yet, so no keys: ${skippedWorkers.join(", ")}.`);
  if (errors.length > 0) lines.push("", "**Errors**", ...errors.map((e) => `- ${e}`));
  if (rotate && published.length > 0) {
    lines.push("", "**Rotation:** the Workers now sign with the new keys. Signatures made with them verify only after the keys PR from publish-jwks merges and deploys; old public keys stay in the JWKS, so earlier signatures keep verifying.");
  }
  summary(lines.join("\n"));
  // Don't fail here: keys already pushed must still get their public JWKs
  // committed by the next job, which fails the run afterwards.
  setOutput("errors", errors.length > 0);
  setOutput("published", published.length);
  return { rows, published, errors };
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
