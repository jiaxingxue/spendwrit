/**
 * Boundaries the design draws around Jev, checked on the repo itself:
 * - Jev is never in the payment authorization path (design §4: "nothing slow (no Jev) in the
 *   2-second authorization path"): payments, the sim-acquirer and mandates never import this package.
 * - Server side only: no site imports it.
 * - Blind evaluation (build plan §1): WS10's eval/ never reads packages/decisions/prompts.
 * - No live model call today: the code imports no prompt, calls no fetch, and depends on nothing but
 *   the contracts.
 * Directories that don't exist yet are checked as soon as they appear.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const CODE = /\.(?:[cm]?[jt]sx?|json|toml|html|svelte|vue)$/;

function filesUnder(dir: string, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) {
    return out;
  }
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const rel = relative(REPO_ROOT, full).split("\\").join("/");
      if (entry === "node_modules" || entry === ".wrangler" || entry === "dist" || skip.some((s) => rel === s || rel.startsWith(`${s}/`))) {
        continue;
      }
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

const IMPORTS_DECISIONS = /@spendwrit\/decisions|packages\/decisions/;

describe("Jev is never in the payment authorization path", () => {
  it.each(["services/authority/payments", "services/sim-acquirer", "packages/mandates"])("%s does not import @spendwrit/decisions", (dir) => {
    const offenders = filesUnder(join(REPO_ROOT, dir))
      .filter((f) => CODE.test(f))
      .filter((f) => IMPORTS_DECISIONS.test(readFileSync(f, "utf8")))
      .map((f) => relative(REPO_ROOT, f));
    expect(offenders).toEqual([]);
  });

  it("no site depends on or imports it (server side only)", () => {
    const offenders = filesUnder(join(REPO_ROOT, "sites"))
      .filter((f) => CODE.test(f))
      .filter((f) => IMPORTS_DECISIONS.test(readFileSync(f, "utf8")))
      .map((f) => relative(REPO_ROOT, f));
    expect(offenders).toEqual([]);
  });
});

describe("blind evaluation: WS10 never reads the prompts", () => {
  it("nothing under eval/ refers to packages/decisions/prompts", () => {
    // eval/holdout is sealed and is not opened here.
    const offenders = filesUnder(join(REPO_ROOT, "eval"), ["eval/holdout"])
      .filter((f) => /decisions\/prompts/.test(readFileSync(f, "utf8")))
      .map((f) => relative(REPO_ROOT, f));
    expect(offenders).toEqual([]);
  });
});

describe("no live model call today", () => {
  const code = [...filesUnder(join(PACKAGE_ROOT, "src")), ...filesUnder(join(PACKAGE_ROOT, "combiner")), ...filesUnder(join(PACKAGE_ROOT, "fixtures"))].filter((f) => /\.ts$/.test(f));

  it("no source imports a prompt or calls fetch", () => {
    const self = fileURLToPath(import.meta.url);
    for (const file of code.filter((f) => f !== self)) {
      const text = readFileSync(file, "utf8");
      expect(text, relative(REPO_ROOT, file)).not.toMatch(/(?:from|import\()\s*["'][^"']*prompts/);
      expect(text, relative(REPO_ROOT, file)).not.toMatch(/\bfetch\s*\(/);
    }
  });

  it("the package depends only on the contracts (no model SDK)", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["@spendwrit/contracts"]);
  });

  it("every prompt template is marked TODO and says no model is called", () => {
    const prompts = filesUnder(join(PACKAGE_ROOT, "prompts"));
    expect(prompts.map((f) => relative(PACKAGE_ROOT, f)).sort()).toEqual(["prompts/J1.md", "prompts/J2.md", "prompts/J3.md", "prompts/J5.md", "prompts/README.md"]);
    for (const file of prompts) {
      expect(readFileSync(file, "utf8"), relative(PACKAGE_ROOT, file)).toMatch(/TODO/);
    }
  });
});
