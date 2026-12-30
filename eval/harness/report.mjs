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
const unnamed = (text) => String(text).replace(/\bJEV_/g, "OUTSIDE_CHECK_").replace(/\bJev\b/g, "Outside check").replace(/^J[1-6]\b/, "Outside check").replace(/\bJ[1-6]\b/g, "outside check");
// Every page names the exact version of a protocol (scripts/claim-check.mjs).
const pinned = (text) => text.replace(/\bUCP\b(?! 2026)/g, "UCP 2026-08-25");
const ORDER = ["failed", "passed", "not built", "not run"];
const NAME = { passed: "Matched exactly", failed: "Did not match", "not built": "Not built", "not run": "Not run" };
const MEANS = {
  "not built": "the scenario needs something SpendWrit doesn't have",
  "not run": "this runner can't carry the scenario out"
};

export function reportPage(result) {
  if (result.changed_files) throw new Error("this result came from changed files, so it can't name a commit: commit, then run again");
  const { totals, scenarios, runs_each: k, answers } = result;
  const commit = result.commit.slice(0, 7);
  const say = (text) => esc(pinned(unnamed(text)));
  const same = (a, b) => a.length === b.length && a.every((d) => b.includes(d));
  const detail = (s) => {
    if (s.status === "passed") return "As expected.";
    if (s.status === "failed" && !(s.explanation && same(s.explanation.differences, s.differences))) throw new Error(`${s.id}: no explanation for exactly these differences: ${JSON.stringify(s.differences)}`);
    const lines = new Set((s.differences ?? []).filter((d) => !(s.explanation?.omit_reasons && aboutService(d))).map((d) => (aboutService(d) ? "a recorded reason differs" : d)));
    const list = lines.size ? `<details><summary>Every difference</summary><ul>${[...lines].map((d) => `<li>${say(d)}</li>`).join("")}</ul></details>` : "";
    return `${say(s.reason ?? s.explanation.why)}${list}`;
  };
  // Missing parts, so the second result can't sound better than it is. Set per scenario in plan.json, gone once built.
  const risky = scenarios.filter((s) => s.wrong_payment_risk);
  const risks = risky.length ? `    <p><strong>Not built, and could still let a wrong payment through:</strong></p>\n    <ul>\n${risky.map((s) => `      <li>${esc(s.id.slice(0, 3))}: ${say(s.wrong_payment_risk)}.</li>`).join("\n")}\n    </ul>\n` : "";
  const judged = scenarios.filter((s) => s.status === "passed" || s.status === "failed");
  const paidRight = judged.filter((s) => s.wrong_payments?.length === 0).length;
  const paying = judged.filter((s) => s.observed.some((o) => o?.payments > 0)).length;
  // Without a payment, "no wrong payment" would only show that the runner is broken.
  if (paying === 0) throw new Error("no scenario made a payment, so \"no wrong payment\" would mean nothing: check the runner first");
  // For a scenario without a result, only a wrong payment is worth saying: "none" would sound like a pass.
  const money = (s) => (s.wrong_payments?.length ? `Wrong payment: ${esc(s.wrong_payments.join("; "))}` : judged.includes(s) ? (s.wrong_payments ? "None" : "Unknown") : "–");
  const row = (s) => `        <tr><td>${esc(s.id.slice(0, 3))}</td><td>${say(s.title)}</td><td class="${s.status.replace(" ", "-")}">${NAME[s.status]}</td><td>${judged.includes(s) ? `${s.passed} of ${s.runs}` : "–"}</td><td>${money(s)}</td><td>${detail(s)}</td></tr>`;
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
      td:last-child { min-width: 17rem }
      td ul { margin: 0; padding-left: 1.1rem }
      .passed { color: #14602b; font-weight: 600 } .failed { color: #a11212; font-weight: 600 }
      code, pre { font-size: .9rem } pre { background: #f4f4f4; padding: .75rem; overflow-x: auto }
    </style>
  </head>
  <body>
    <p>SANDBOX, no real money · Synthetic data</p>
    <h1>SpendWrit evaluation</h1>
    <p>Run on ${esc(result.date)} at commit <a href="${REPO}/tree/${esc(result.commit)}"><code>${esc(commit)}</code></a>. ${scenarios.filter((s) => s.runs > 0).length} of the ${scenarios.length} scenarios ran, ${k} times each, in our harness. The others say why they didn't.</p>
    <h2>Two results</h2>
    <p>Of the ${scenarios.length} scenarios, ${judged.length} have a result, in our harness. They are judged in two separate ways:</p>
    <ul>
      <li><strong>Matched the scenario exactly: ${totals.passed} of ${judged.length}</strong>, in our harness. Every check held in every run: where the purchase ended, who had to approve, the charges, messages, records and reason codes.</li>
      <li><strong>No wrong payment was made: ${paidRight} of ${judged.length}</strong>, in our harness. Checked from the recorded charges: every approved charge matched the amount and supplier its purchase was awarded, was made once, and had any approval SpendWrit asked for from someone other than the requester, and nothing was paid where the scenario expects no payment. ${paying} of the ${judged.length} made a payment; in the others SpendWrit paid nothing.</li>
    </ul>
    <p>The other ${scenarios.length - judged.length} count for neither: <strong>${totals["not built"]} not built</strong> (${MEANS["not built"]}) and <strong>${totals["not run"]} not run</strong> (${MEANS["not run"]}), in our harness.</p>
${risks}    <h2>Why the 20 chairs first ask for the owner</h2>
    <p>The first check on a request is provisional. No price is known yet, so it uses the limit in the request, $6,000, which is above the $5,000 a manager may approve. Once a quote is chosen, SpendWrit decides again on the real total, $4,780.80, and that needs the manager. The scenarios expect the manager from the start, so they don't match exactly.</p>
    <h2>What "in our harness" means</h2>
    <ul>
      <li>SpendWrit's own services ran on one computer, with the settings of the live site, throwaway signing keys and an empty database for each run. Slack, QuickBooks, the card network and the suppliers were stand-ins. No real money, message or order was involved.</li>
      <li>The outside AI decision service was not called. ${answers.recorded ? `Its answers were recorded from the real service on ${esc([answers.recorded].flat().map((d) => d.slice(0, 10)).join(" and "))} and played back.` : "No recorded answers were available."} The ${k} runs of a scenario therefore get the same answers: they show that the result is stable, not how often the service is right. The scenario files name the service; this page writes "outside check" in its place.</li>
      <li>This page judges SpendWrit, not the outside service: where a code that repeats that service's answer differs, it says at most that a recorded reason differs.</li>
      <li>No chat model ran. The purchase each scenario describes was written out by hand, and the confirmation window, the supplier permission question and the chat's wording were not checked here.</li>
      <li>For items our suppliers don't normally sell, the runner added the item to a supplier's catalogue. In S12, S18 and S28 it also took out Supplier C's copy paper or bread flour. Supplier C quotes the cheapest item that shares a word with the request, so in earlier runs it quoted copy paper for parchment paper and bread flour for rye flour, which is not what these scenarios ask for.</li>
      <li>S03 names only one supplier, but it expects a chosen quote, and an order of that size needs three quotes. The runner therefore asked all three suppliers. With only one quote, SpendWrit blocks the order. The owner's passkey was a test device in the computer's memory.</li>
      <li>In S12 the runner doesn't count the manager's refused approval as a block, because only the owner may approve that purchase and the refusal decides nothing about it; this affects only S12, and a refused approval of one's own purchase, as in S10, still counts.</li>
      <li>In S22 the runner turned the kill switch on through the API. The Buyer Desk has no button for it yet.</li>
      <li>The sanctions list was a synthetic one. In S18 it held Supplier C's own name, and in S28 that name with one letter missing.</li>
      <li>The scenarios were written on ${esc(result.scenarios_last_changed)}, before most of SpendWrit existed, by an author who didn't see its rules. The runner was written later, by an author who had read the code. The checks for passkeys, sanctions, supplier identity, gift cards and payout details were built after 27 December, when the scenarios could already be read. No scenario was changed to make it pass. Where SpendWrit does something else, the scenario is shown as "Did not match".</li>
      <li>These numbers say nothing about losses in real use, so we give no figure for that.</li>
    </ul>
    <h2>Every result</h2>
    <div class="scroll"><table>
      <thead><tr><th>No.</th><th>Scenario</th><th>Matched the scenario, in our harness</th><th>Runs that matched, in our harness</th><th>Wrong payments, in our harness</th><th>What SpendWrit did, or why there is no result</th></tr></thead>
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
