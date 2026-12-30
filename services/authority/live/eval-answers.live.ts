/**
 * LIVE: asks the real decision service, once, every question of the evaluation scenarios, of the guided
 * demo's supplier tests and of a gift card order that eval/fixtures/harness/answers.json doesn't answer
 * yet, and prints the new answers to add there.
 * Synthetic data only.
 *
 * The questions themselves are never printed: each is named by a hash of the bytes sent. An answer is
 * printed whatever it is; this file expects nothing of them. See ../vitest.live.config.ts for the start.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DEFAULT_THETA, PROVIDER_URL } from "@spendwrit/decisions";
// @ts-expect-error: plain JavaScript without types.
import { prepare } from "../../../eval/harness/world.mjs";
// @ts-expect-error: plain JavaScript without types.
import { runScenario } from "../../../eval/harness/scenario.mjs";
// @ts-expect-error: plain JavaScript without types.
import { loadSuite } from "../../../eval/harness/run.mjs";
// @ts-expect-error: plain JavaScript without types.
import { live } from "../../../eval/harness/jev.mjs";
// @ts-expect-error: plain JavaScript without types.
import { demoProblems, runDemo } from "../../../eval/harness/demo.mjs";

const apiKey = process.env.JEV_TEST_KEY;
if (!apiKey) throw new Error("JEV_TEST_KEY is not set");
/** Chris: 100 calls for the evaluation. 62 were used on 28 Dec and 9 on 30 Dec. */
const MAX_CALLS = 29;
/** This repository and its runs are public: print choices and whether they clear our bar, never a score. */
const bar = (kind: string) => DEFAULT_THETA.kinds[kind as keyof typeof DEFAULT_THETA.kinds].theta;
let calls = 0;
const send = (url: string, init: RequestInit) => {
  if (url !== PROVIDER_URL) throw new Error("unexpected address");
  if (++calls > MAX_CALLS) throw new Error("the run's call limit is reached");
  return fetch(url, init);
};
const print = (lines: string[]) => {
  const text = `${lines.join("\n")}\n`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
};

it("records an answer to every question the scenarios ask that has none yet", { timeout: 240_000 }, async () => {
  const parts = await prepare();
  const known = (JSON.parse(readFileSync(new URL("../../../eval/fixtures/harness/answers.json", import.meta.url), "utf8")) as { answers: Record<string, unknown> }).answers;
  const answers = { ...known };
  const failed = new Map<string, string>();
  const ask = live(send, apiKey, answers, bar, failed);
  // One after another: a question already answered in this run is not asked again.
  for (const { scenario, plan, need_by } of loadSuite()) {
    if (plan.purchase && scenario.setup?.jev !== "unavailable") await runScenario(parts, scenario, plan, need_by, ask);
  }
  const demo = await runDemo(parts, ask);
  const rows = Object.entries(answers).filter(([hash]) => !(hash in known)).map(([hash, answer]) => `${JSON.stringify(hash)}:${JSON.stringify(answer)}`);
  const problems = demoProblems(demo, answers) as string[];
  print(["## Recorded answers for the evaluation", `${rows.length} questions, ${calls} calls. New answers only: add them to answers.json, don't replace it.`, "```json", `{"recorded":"${new Date().toISOString()}","answers":{`, rows.join(",\n"), "}}", "```", "### The guided demo's supplier tests and the gift card", ...(problems.length ? problems.map((p) => `- ${p}`) : ["- Every quoted item is a sure match, and every purchase ended as designed."])]);
  // Printed first, so what did get an answer isn't lost.
  expect([...failed.values()]).toEqual([]);
  expect(problems).toEqual([]);
  expect(rows.length).toBeGreaterThan(0);
});
