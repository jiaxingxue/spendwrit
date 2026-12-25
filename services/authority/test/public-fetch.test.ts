/**
 * The authority calls the supplier sites, and each Supplier Kit reads the buyer's key files, with a
 * plain fetch(). All of them are on pages.dev. Deployed without `global_fetch_strictly_public`, such
 * a fetch() skips the site and fails with 522. Local workerd ignores the flag, so no other test
 * notices when it is missing.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const CONFIGS = ["authority/wrangler.toml", "supplier-kit/wrangler.a.toml", "supplier-kit/wrangler.b.toml", "supplier-kit/wrangler.c.toml"];

it.each(CONFIGS)("services/%s sends fetch() through the public front door, in production and on previews", (file) => {
  const toml = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  // Set once, above the first table, so [env.preview] inherits it.
  const topLevel = toml.slice(0, toml.search(/^\[/m));
  expect(topLevel).toMatch(/^compatibility_flags = \["global_fetch_strictly_public"\]$/m);
  expect(toml.match(/^compatibility_flags\b/gm)).toHaveLength(1);
});
