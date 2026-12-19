#!/usr/bin/env node
// Read a Vitest JSON report and print one line of counts, or one number.
// Usage: node vitest-summary.mjs <report.json> [--passed]
import { existsSync, readFileSync } from "node:fs";

const [file, flag] = process.argv.slice(2);
const r = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const n = (k) => Number(r[k] ?? 0);
if (flag === "--passed") {
  process.stdout.write(String(n("numPassedTests")));
} else {
  process.stdout.write(
    `${n("numPassedTests")} passed, ${n("numFailedTests")} failed, ${n("numPendingTests") + n("numTodoTests")} skipped/todo, ${n("numTotalTests")} total.\n`
  );
}
