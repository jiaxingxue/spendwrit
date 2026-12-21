import { defineConfig } from "vitest/config";

// The Supplier Kit Worker bundled and run under real workerd (Miniflare): three supplier configs,
// a stand-in authority hosting the NonceLedger Durable Object, and a mock sim-acquirer.
// Run: npm run test:workerd -w @spendwrit/supplier-kit. Same pattern as packages/mandates; not yet
// a required CI check (Miniflare and esbuild are transitive dependencies of wrangler).
export default defineConfig({
  test: {
    name: "workerd",
    root: import.meta.dirname,
    include: ["workerd/**/*.test.ts"],
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 60_000
  }
});
