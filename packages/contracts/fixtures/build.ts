/**
 * Builds every generated JSON file of the package from the TypeScript sources, keyed by path
 * relative to packages/contracts. test/fixtures-sync.test.ts checks the files on disk equal
 * this output; run it with SPENDWRIT_WRITE_FIXTURES=1 to rewrite them.
 */
import { CURRENCY_EXPONENTS } from "../src/money.js";
import { VALID_FIXTURES, reasonCodeCatalogueDocument } from "./golden.js";
import { INVALID_FIXTURES } from "./invalid.js";
import { MUST_REJECT_DOCUMENT } from "./must-reject.js";

export const GENERATED_DIRS = ["fixtures/valid", "fixtures/invalid", "fixtures/must-reject", "catalogue"] as const;

export function buildGeneratedFiles(): Map<string, unknown> {
  const files = new Map<string, unknown>();
  for (const [schema, cases] of Object.entries(VALID_FIXTURES)) {
    for (const [name, instance] of Object.entries(cases)) {
      files.set(`fixtures/valid/${schema}/${name}.json`, instance);
    }
  }
  for (const fixture of INVALID_FIXTURES) {
    files.set(`fixtures/invalid/${fixture.schema}/${fixture.name}.json`, {
      description: fixture.description,
      expect: fixture.expect,
      instance: fixture.instance
    });
  }
  files.set("fixtures/must-reject/mandates.json", MUST_REJECT_DOCUMENT);
  files.set("catalogue/reason-codes.json", reasonCodeCatalogueDocument);
  files.set("catalogue/currency-exponents.json", {
    description: "ISO 4217 minor-unit exponents used by money.json. amount_minor = major amount × 10^exponent.",
    contract_version: "1.0.0",
    exponents: CURRENCY_EXPONENTS
  });
  return files;
}

/** JSON text exactly as written to disk. */
export function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
