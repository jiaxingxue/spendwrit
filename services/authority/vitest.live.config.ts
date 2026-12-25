import { defineConfig } from "vitest/config";

// The live test of the outside decision check: real calls, real (tiny) cost. Started by hand only,
// from .github/workflows/jev-live-test.yml. Files end in .live.ts, so no other run picks them up.
export default defineConfig({
  test: {
    name: "live",
    root: import.meta.dirname,
    include: ["live/**/*.live.ts"],
    passWithNoTests: false,
    testTimeout: 60_000
  }
});
