// Tiny helpers for GitHub Actions files (outputs and job summary).
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Append Markdown to the job summary (stdout when run outside Actions). */
export function summary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  else process.stdout.write(markdown.endsWith("\n") ? markdown : `${markdown}\n`);
}

/**
 * Set a step output. Values are written on one line; multi-line or
 * untrusted values must be JSON-encoded by the caller first.
 */
export function setOutput(name, value) {
  const line = String(value);
  if (/[\r\n]/.test(line)) throw new Error(`output ${name} must be a single line (JSON-encode it)`);
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new Error(`bad output name ${name}`);
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}=${line}\n`);
  else process.stdout.write(`[output] ${name}=${line}\n`);
}

/** Read a JSON array of strings from an env var (empty on absent/invalid). */
export function envJsonArray(name) {
  const raw = process.env[name];
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`missing environment variable ${name}`);
  return value;
}

/** Whether the module at `metaUrl` is the script node was started with. */
export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href;
}

/**
 * The first JSON array in command output that may carry banner or warning
 * lines before it (wrangler prints those, and they can contain "[").
 * @returns {unknown[] | null}
 */
export function extractJsonArray(text) {
  let from = text.indexOf("[");
  while (from >= 0) {
    try {
      const value = JSON.parse(text.slice(from));
      if (Array.isArray(value)) return value;
    } catch {
      // try the next "["
    }
    from = text.indexOf("[", from + 1);
  }
  return null;
}
