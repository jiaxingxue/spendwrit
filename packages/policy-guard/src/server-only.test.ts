/**
 * policy-guard is server only: no browser site may depend on it or import it. Sites live under
 * the repo's `sites/` workspace; this walks it (a missing folder means no sites yet).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SITES = join(REPO_ROOT, "sites");
const SOURCE = /\.(?:[cm]?[jt]sx?|html|svelte|vue|astro)$/;
const IMPORTS_GUARD = /@spendwrit\/policy-guard|packages\/policy-guard|cedar-wasm/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".wrangler") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("server-only guard", () => {
  it("the repo root is where this test expects it", () => {
    expect(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).workspaces).toContain("sites/*");
  });

  it("no site depends on or imports @spendwrit/policy-guard or cedar-wasm", () => {
    const offenders: string[] = [];
    for (const file of existsSync(SITES) ? walk(SITES) : []) {
      if (file.endsWith("package.json")) {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, string> | undefined>;
        const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
        if (Object.keys(deps).some((name) => IMPORTS_GUARD.test(name))) {
          offenders.push(file);
        }
      } else if (SOURCE.test(file) && IMPORTS_GUARD.test(readFileSync(file, "utf8"))) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
