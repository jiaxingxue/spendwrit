import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The live test of the outside decision check: real calls, real (tiny) cost. Started by hand only,
// from .github/workflows/jev-live-test.yml. Files end in .live.ts, so no other run picks them up.
//
// One start runs one file. While the evaluation has no recorded answers, that is eval-answers.live.ts, which
// records them (about 61 calls, at most 100). Once they are committed it is checks.live.ts again.
const recorded = existsSync(join(import.meta.dirname, "../../eval/fixtures/harness/answers.json"));

export default defineConfig({
  test: {
    name: "live",
    root: import.meta.dirname,
    include: [recorded ? "live/checks.live.ts" : "live/eval-answers.live.ts"],
    passWithNoTests: false,
    testTimeout: 60_000
  }
});
