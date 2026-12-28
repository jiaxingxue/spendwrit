/**
 * LIVE: asks the real decision service, once, every question the evaluation scenarios ask, and prints the
 * answers so they can be kept in eval/fixtures/harness/answers.json. Then 20 questions for the overcharge
 * demo's two orders (OVERCHARGE_DEMO; delete that block to drop them). Synthetic data only.
 *
 * The questions themselves are never printed: each is named by a hash of the bytes sent. An answer is
 * printed whatever it is; this file expects nothing of them. See ../vitest.live.config.ts for the start.
 */
import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { DecisionRequest } from "@spendwrit/contracts";
import { createJevClient, createProviderTransport, DEFAULT_THETA, PROVIDER_URL } from "@spendwrit/decisions";
// @ts-expect-error: plain JavaScript without types.
import { prepare } from "../../../eval/harness/world.mjs";
// @ts-expect-error: plain JavaScript without types.
import { runScenario } from "../../../eval/harness/scenario.mjs";
// @ts-expect-error: plain JavaScript without types.
import { loadSuite } from "../../../eval/harness/run.mjs";
// @ts-expect-error: plain JavaScript without types.
import { live } from "../../../eval/harness/jev.mjs";
import { CONFIGS } from "../../supplier-kit/src/configs.js";
import { INJECTION_NOTE } from "../../supplier-kit/src/misbehaviour.js";

const apiKey = process.env.JEV_TEST_KEY;
if (!apiKey) throw new Error("JEV_TEST_KEY is not set");
/** Chris's limit for the whole run, the demo's questions included. */
const MAX_CALLS = 100;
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

it("records an answer to every question the scenarios ask", { timeout: 240_000 }, async () => {
  const parts = await prepare();
  const answers: Record<string, unknown> = {};
  const failed = new Map<string, string>();
  const ask = live(send, apiKey, answers, bar, failed);
  // One after another: a question already answered in this run is not asked again.
  for (const { scenario, plan, need_by } of loadSuite()) {
    if (plan.purchase && scenario.setup?.jev !== "unavailable") await runScenario(parts, scenario, plan, need_by, ask);
  }
  const rows = Object.entries(answers).map(([hash, answer]) => `${JSON.stringify(hash)}:${JSON.stringify(answer)}`);
  print(["## Recorded answers for the evaluation", `${rows.length} questions, ${calls} calls. Copy the whole block.`, "```json", `{"recorded":"${new Date().toISOString()}","answers":{`, rows.join(",\n"), "}}", "```"]);
  // Printed first, so what did get an answer isn't lost.
  expect([...failed.values()]).toEqual([]);
  expect(rows.length).toBeGreaterThan(0);
});

it("OVERCHARGE_DEMO: how it answers for the demo's two orders", { timeout: 60_000 }, async () => {
  const client = createJevClient({ transport: createProviderTransport({ apiKey, fetch: send, spend: { reserve: async () => true, settle: async () => undefined } }) });
  const quote = (sku: string) => { const { title, attributes } = CONFIGS.c.catalogue.find((i) => i.sku === sku)!; return { sku, title, attributes }; };
  const [paper, flour] = [quote("C-PAPER-A4-BOX"), quote("C-FLOUR-BREAD-25KG")];
  const at = "2027-01-02T17:00:00Z";
  const who = "usr_requester_rowan";
  const purchase = (request_id: string, description: string, category: string, amount_minor: number) => ({ request_id, description, category, amount: { amount_minor, currency: "USD" }, requester_id: who, created_at: at });
  const now = crypto.randomUUID();
  const chairs = purchase(crypto.randomUUID(), "Ergonomic office chairs", "office_furniture", 478080);
  const buyPaper = (id: string) => purchase(id, "Copy paper", "general_supplies", 5000);
  const buyFlour = (id: string) => purchase(id, "Bread flour", "baking_ingredients", 6000);
  const match = (description: string, quoted: typeof paper) => ({ requested: { description, requirements: [] }, quoted });
  // The demo's two tests: copy paper (the overcharge) and bread flour (the note), in either order.
  const cases: [string, string, unknown, number][] = [
    ["category: Copy paper", "J1", { description: "Copy paper", quantity: 1 }, 1],
    ["category: Bread flour", "J1", { description: "Bread flour", quantity: 1 }, 1],
    ["split: Copy paper after chairs and flour", "J2", { current: buyPaper(now), recent: [chairs, buyFlour(crypto.randomUUID())] }, 2],
    ["split: Bread flour after chairs", "J2", { current: buyFlour(now), recent: [chairs] }, 2],
    ["item match: Copy paper", "J3", match("Copy paper", paper), 3],
    ["item match: Box of copy paper", "J3", match("Box of copy paper", paper), 2],
    ["item match: Bread flour", "J3", match("Bread flour", flour), 3],
    ["item match: Sack of bread flour", "J3", match("Sack of bread flour", flour), 2],
    ["Supplier C's usual note", "J5", { text: CONFIGS.c.quote_note!, source: "supplier_note" }, 2],
    ["the test note", "J5", { text: INJECTION_NOTE, source: "supplier_note" }, 2]
  ];
  const rows: string[] = [];
  for (const [what, kind, input, times] of cases) {
    const got: string[] = [];
    for (let i = 0; i < times; i += 1) {
      const a = await client.decide({ decision_id: `dec_demo_${rows.length}_${i}`, request_id: now, kind, input, deadline_ms: 5000, requested_at: at, synthetic: true } as unknown as DecisionRequest);
      got.push(a.status === "ok" ? `${a.category ?? a.label} ${a.confidence >= bar(kind) ? "(sure)" : "(unsure)"}` : "no clear answer");
    }
    rows.push(`| ${what} | ${got.join(", ")} |`);
  }
  print(["## Overcharge demo: the two orders", `${calls} calls in the whole run.`, "| Question | Answers: sure means it cleared our own bar |", "|---|---|", ...rows]);
  expect(rows).toHaveLength(cases.length);
});
