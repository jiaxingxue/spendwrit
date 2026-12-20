import { defineConfig } from "vitest/config";

// The binding CI check `mandate-must-reject` runs this (npm run test:must-reject -w @spendwrit/mandates).
// It re-issues every F2 case as a real ES256 SD-JWT+KB with throwaway keys made at test time.
export default defineConfig({
  test: {
    name: "must-reject",
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    passWithNoTests: false
  }
});
