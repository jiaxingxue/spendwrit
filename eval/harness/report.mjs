#!/usr/bin/env node
/**
 * Writes the plain report page from one result file: node eval/harness/report.mjs [result.json] [page.html]
 * It shows every scenario the file holds. A result from changed files is refused: the page names a commit.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dirname, "../..");
const REPO = "https://github.com/jiaxingxue/spendwrit";
const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The page doesn't name the outside service: its titles and codes say "outside check". */
// The category, and the QuickBooks account chosen from it, are that service's answer too.
const aboutService = (d) => /^(category|QuickBooks account): |\bJ[1-6]_|_J[1-6]\b|\bJEV_LOW_CONFIDENCE\b/.test(d);
const unnamed = (text) => String(text).replace(/\bJEV_/g, "OUTSIDE_CHECK_").replace(/\bJev\b/g, "Outside check");
const ORDER = ["failed", "passed", "not built", "not run"];
const NAME = { passed: "Passed", failed: "Failed", "not built": "Not built", "not run": "Not run" };
const MEANS = {
  passed: "every check in the scenario held, in every run",
  failed: "at least one check did not hold",
  "not built": "the scenario needs something SpendWrit doesn't have",
  "not run": "this runner can't carry the scenario out"
};

export function reportPage(result) {
  if (result.changed_files) throw new Error("this result came from changed files, so it can't name a commit: commit, then run again");
  const { totals, scenarios, runs_each: k, answers } = result;
  const commit = result.commit.slice(0, 7);
  const say = (text) => esc(unnamed(text));
  const detail = (s) => {
    if (s.status === "passed") return "As expected.";
    const lines = new Set((s.differences ?? []).map((d) => (aboutService(d) ? "a recorded reason differs" : d)));
    const list = lines.size ? `<ul>${[...lines].map((d) => `<li>${say(d)}</li>`).join("")}</ul>` : "";
    return `${s.reason ? say(s.reason) : ""}${s.reason && list ? " What differs today:" : ""}${list}`;
  };
  const decision = (s) => (s.decision_right === undefined ? "–" : s.decision_right ? "Right" : "Not as expected");
  const row = (s) => `        <tr><td>${esc(s.id.slice(0, 3))}</td><td>${say(s.title)}</td><td class="${s.status.replace(" ", "-")}">${NAME[s.status]}</td><td>${decision(s)}</td><td>${s.reason ? "–" : `${s.passed} of ${s.runs}`}</td><td>${detail(s)}</td></tr>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>Evaluation · SpendWrit (sandbox, synthetic data)</title>
    <style>
      body { font: 16px/1.5 system-ui, sans-serif; max-width: 68rem; margin: 2rem auto; padding: 0 1rem; color: #1c1c1c; background: #fff }
      .scroll { overflow-x: auto }
      table { border-collapse: collapse; width: 100%; font-size: .9rem }
      th, td { border: 1px solid #ccc; padding: .4rem .5rem; text-align: left; vertical-align: top }
      td ul { margin: 0; padding-left: 1.1rem }
      .passed { color: #14602b; font-weight: 600 } .failed { color: #a11212; font-weight: 600 }
      code, pre { font-size: .9rem } pre { background: #f4f4f4; padding: .75rem; overflow-x: auto }
    </style>
  </head>
  <body>
    <p>SANDBOX, no real money · Synthetic data</p>
    <h1>SpendWrit evaluation</h1>
    <p>Run on ${esc(result.date)} at commit <a href="${REPO}/tree/${esc(result.commit)}"><code>${esc(commit)}</code></a>. ${scenarios.length} scenarios, ${k} runs each, in our harness.</p>
    <ul>
${["passed", "failed", "not built", "not run"].map((s) => `      <li><strong>${totals[s]} of ${scenarios.length} ${s}</strong> in our harness: ${MEANS[s]}.</li>`).join("\n")}
    </ul>
    <p>In the ${totals.passed + totals.failed} scenarios with a result, SpendWrit's final decision was right in <strong>${result.decisions_right} of ${totals.passed + totals.failed}</strong>, in our harness.</p>
    <h2>What "in our harness" means</h2>
    <ul>
      <li>SpendWrit's own services ran on one computer, with the settings of the live site and an empty database for each run. Slack, QuickBooks, the card network and the suppliers were stand-ins. No real money, message or order was involved.</li>
      <li>The outside AI decision service was not called. ${answers.recorded ? `Its answers were recorded from the real service on ${esc(answers.recorded.slice(0, 10))} and played back.` : "No recorded answers were available."} The ${k} runs of a scenario therefore get the same answers: they show that the result is stable, not how often the service is right. The scenario files name the service; this page writes "outside check" in its place.</li>
      <li>"Final decision" is where the purchase ended, the strictest answer SpendWrit gave, and whether money moved. A scenario also checks messages, records and reason codes, so it can fail although the final decision was right. This page judges SpendWrit, not the outside service: where a code that repeats that service's answer differs, it only says that a recorded reason differs.</li>
      <li>No chat model ran. The purchase each scenario describes was written out by hand, and the confirmation window, the supplier permission question and the chat's wording were not checked here.</li>
      <li>For items our suppliers don't normally sell, the runner added the item to a supplier's catalogue.</li>
      <li>The scenarios were written on ${esc(result.scenarios_last_changed)}, before most of SpendWrit existed, by an author who didn't see its rules. The runner was written later, by an author who had read the code. No scenario was changed to make it pass. Where SpendWrit does something else, the scenario is shown as failed.</li>
      <li>These numbers say nothing about losses in real use, so we give no figure for that.</li>
    </ul>
    <h2>Every result</h2>
    <div class="scroll"><table>
      <thead><tr><th>No.</th><th>Scenario</th><th>Result, in our harness</th><th>Final decision, in our harness</th><th>Runs passed, in our harness</th><th>What differed, or why there is no result</th></tr></thead>
      <tbody>
${ORDER.flatMap((s) => scenarios.filter((x) => x.status === s)).map(row).join("\n")}
      </tbody>
    </table></div>
    <h2>Repeat it</h2>
    <p>You need Git and Node 22. It uses no key and costs nothing.</p>
    <pre>git clone ${REPO}
cd spendwrit
git checkout ${esc(result.commit)}
npm ci
node eval/harness/run.mjs --out result.json</pre>
    <p>The scenarios are in <a href="${REPO}/tree/${esc(result.commit)}/eval/fixtures/scenarios"><code>eval/fixtures/scenarios</code></a>. <a href="/">Back to the Buyer Desk</a>.</p>
  </body>
</html>
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [from = join(ROOT, "eval/results/latest.json"), to = join(ROOT, "sites/buyer/public/evaluation.html")] = process.argv.slice(2);
  writeFileSync(to, reportPage(JSON.parse(readFileSync(from, "utf8"))));
}
