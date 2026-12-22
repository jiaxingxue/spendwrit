import { defineConfig } from "vitest/config";

// The authority Worker under real workerd (Miniflare) with a real D1 database and Cedar WASM.
// Run: npm run test:workerd -w @spendwrit/authority. Files end in .workerd.ts so the root `unit`
// project (services/**/*.test.ts) does not pick them up. Not yet a required CI check: Miniflare
// and esbuild are only transitive dependencies (via wrangler), as in packages/mandates.
export default defineConfig({
  test: {
    name: "workerd",
    root: import.meta.dirname,
    include: ["workerd/**/*.workerd.ts"],
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 120_000
  }
});
