import { defineConfig } from "vitest/config";

// NonceLedger Durable Object under real workerd (Miniflare, SQLite-backed storage).
// Run: npm run test:workerd -w @spendwrit/mandates. Not yet a required CI check: Miniflare is only
// a transitive dependency (via wrangler) until it is declared as a devDependency.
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
