import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { PACKAGE_ROOT } from "./helpers.js";

/**
 * Proves the golden fixtures type-check against the TypeScript contracts (fixtures/golden.ts uses
 * `satisfies` on every fixture) and that the types reject known-bad values
 * (fixtures/type-checks.ts uses @ts-expect-error). Runs the compiler in-process; no network.
 */
describe("TypeScript contracts", () => {
  it("golden fixtures and negative type checks compile with no errors", () => {
    const configPath = join(PACKAGE_ROOT, "..", "..", "tsconfig.base.json");
    const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(PACKAGE_ROOT, "..", ".."));
    const roots = ["fixtures/golden.ts", "fixtures/type-checks.ts", "fixtures/invalid.ts", "fixtures/must-reject.ts", "src/index.ts"].map((file) => join(PACKAGE_ROOT, file));
    const program = ts.createProgram(roots, { ...parsed.options, noEmit: true });
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
      const where = diagnostic.file ? `${diagnostic.file.fileName}:${diagnostic.start ?? 0}` : "";
      return `${where} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    });
    expect(diagnostics).toEqual([]);
  }, 60000);
});
