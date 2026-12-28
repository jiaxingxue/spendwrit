import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The live test of the outside decision check: real calls, real (tiny) cost. Started by hand only,
// from .github/workflows/jev-live-test.yml. Files end in .live.ts, so no other run picks them up.
//
// One start runs one file: checks.live.ts, or eval-answers.live.ts while the evaluation's answers file says
// "incomplete": true. That records what is missing (at most 38 calls); adding the answers removes the mark.
const { incomplete } = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/fixtures/harness/answers.json"), "utf8")) as { incomplete?: boolean };

export default defineConfig({
  test: {
    name: "live",
    root: import.meta.dirname,
    include: [incomplete ? "live/eval-answers.live.ts" : "live/checks.live.ts"],
    passWithNoTests: false,
    testTimeout: 60_000
  }
});
