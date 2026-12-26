/**
 * Boundaries the design draws around Jev, checked on the repo itself:
 * - Jev is never in the payment authorization path (design §4: "nothing slow (no Jev) in the
 *   2-second authorization path"): payments, the sim-acquirer and mandates never import this package.
 * - Server side only: no site imports it.
 * - Blind evaluation (build plan §1): WS10's eval/ never reads packages/decisions/prompts.
 * - One way out: only src/transport.ts loads a question or calls out, to one fixed address, and the
 *   package depends on nothing but the contracts.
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

describe("one way out", () => {
  const code = [...filesUnder(join(PACKAGE_ROOT, "src")), ...filesUnder(join(PACKAGE_ROOT, "combiner")), ...filesUnder(join(PACKAGE_ROOT, "fixtures")), ...filesUnder(join(PACKAGE_ROOT, "prompts"))].filter((f) => /\.ts$/.test(f) && !/(?:\.test|test-support)\.ts$/.test(f));
  const having = (pattern: RegExp) =>
    code
      .filter((f) => pattern.test(readFileSync(f, "utf8")))
      .map((f) => relative(PACKAGE_ROOT, f).split("\\").join("/"))
      .sort();

  it("only transport.ts loads a question and calls out", () => {
    expect(having(/(?:from|import\()\s*["'][^"']*prompts/)).toEqual(["src/transport.ts"]);
    expect(having(/\bfetch\s*\(/)).toEqual(["src/transport.ts"]);
  });

  it("the provider's address and name are in provider.ts only", () => {
    expect(having(/https?:\/\//)).toEqual(["src/provider.ts"]);
    expect(having(/typesafe/i)).toEqual(["src/provider.ts"]);
  });

  it("nothing in the package logs", () => {
    expect(having(/\bconsole\./)).toEqual([]);
  });

  it("the package depends only on the contracts (no model SDK)", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["@spendwrit/contracts"]);
  });

  it("the questions not connected yet are still marked TODO", () => {
    const prompts = filesUnder(join(PACKAGE_ROOT, "prompts"));
    expect(prompts.map((f) => relative(PACKAGE_ROOT, f)).sort()).toEqual(["prompts/J2.md", "prompts/J3.md", "prompts/J5.md", "prompts/README.md", "prompts/j1.ts"]);
    for (const kind of ["J2", "J3", "J5"]) expect(readFileSync(join(PACKAGE_ROOT, "prompts", `${kind}.md`), "utf8")).toMatch(/TODO/);
  });
});
