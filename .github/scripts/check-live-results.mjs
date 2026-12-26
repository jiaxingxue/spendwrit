// The live model test's last step before anything is published: fail if any file in its results
// holds the test key, or a piece of it (.github/workflows/live-model-test.yml).
//
//   LIVE_KEY=... node .github/scripts/check-live-results.mjs live-results
//
// It names the file, never the text it found. Every file is read as bytes, so nothing is skipped.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PIECE = 12;

/** Forms of the key to look for: every 12-character piece of its secret part, plain, reversed and as base64 or hex of the whole. */
export function needles(key) {
  const secret = key.replace(/^sk-or-(?:v\d+-)?/, "");
  if (secret.length < PIECE) throw new Error("the key is too short to check for");
  const pieces = (text) => Array.from({ length: text.length - PIECE + 1 }, (_, i) => text.slice(i, i + PIECE));
  // Base64 depends on where the key starts in the encoded text: three alignments, whole groups only.
  const base64 = [0, 1, 2].map((skip) => { const b = Buffer.from(key).subarray(skip); return b.subarray(0, b.length - (b.length % 3)).toString("base64"); });
  return [...pieces(secret), ...pieces([...secret].reverse().join("")), ...base64, ...base64.map((b) => b.replace(/\+/g, "-").replace(/\//g, "_")), Buffer.from(key).toString("hex")];
}

/** The files under `dir` that hold the key, as paths relative to it. */
export function filesWithKey(dir, key) {
  const find = needles(key);
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => path.join(e.parentPath, e.name))
    .filter((file) => { const text = `${path.basename(file)}\n${readFileSync(file, "latin1")}`; return find.some((n) => text.includes(n)); })
    .map((file) => path.relative(dir, file));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir] = process.argv.slice(2);
  if (!dir || !existsSync(dir)) { console.error("No results folder to check."); process.exit(1); }
  const found = filesWithKey(dir, process.env.LIVE_KEY ?? "");
  const find = found.length ? needles(process.env.LIVE_KEY) : [];
  if (found.length) { console.error(`The test key is in ${found.length} result file(s), so nothing is uploaded: ${found.map((f) => (find.some((n) => f.includes(n)) ? "(a file named with it)" : f)).join(", ")}`); process.exit(1); }
  console.log("Checked every result file: the test key is in none of them.");
}
