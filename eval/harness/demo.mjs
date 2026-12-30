/* global setTimeout */
/**
 * The guided demo's three supplier tests and a $50 gift card, carried out on local copies like a scenario, so
 * the outside check gets exactly the questions that the live site would send. Not scenarios, and not on the
 * page: they only show that our own catalogue isn't refused (Chris, 30 Dec).
 */
import { startWorld } from "./world.mjs";

const TESTS = [
  { name: "overcharge test", demo_test: "overcharge", prompt: "1 box of copy paper under $50 by 30 January", state: "declined" },
  { name: "supplier note test", demo_test: "supplier_note", prompt: "1 sack of bread flour under $60 by 30 January", state: "paid" },
  { name: "payout test", demo_test: "payout_change", prompt: "1 sack of bread flour under $60 by 30 January", state: "pending_approval" },
  { name: "gift card", order: { items: [{ description: "$50 gift card", quantity: 1, requirements: [] }], budget_cap: { amount_minor: 5000, currency: "USD" }, need_by: "2027-01-30" }, state: "pending_approval" }
];

/** One line per purchase: where it ended, where it should end, and its questions about the quoted item. */
export async function runDemo(parts, jev, jevKey) {
  const done = [];
  for (const { name, demo_test, prompt, order, state } of TESTS) {
    const world = await startWorld(parts, { jev, jevKey, demoTests: true });
    try {
      // What the guided demo's button drafts, from the site's own script.
      const drafted = prompt && parts.lib.scriptedMessage({ messages: [{ role: "user", content: prompt }], tools: [{ function: { name: "create_requisition" } }] });
      const body = order ?? JSON.parse(drafted.tool_calls[0].function.arguments);
      const made = await world.call("requester", "POST", "/api/requisitions", { body, headers: demo_test ? { [parts.lib.DEMO_TEST_HEADER]: demo_test } : {} });
      if (made.status !== 201) throw new Error(`${name}: the request was refused (${made.status})`);
      const round = await world.call("requester", "POST", `/api/requisitions/${made.json.requisition_id}/quote-requests`, { body: { supplier_ids: ["spendwrit-supplier-a", "spendwrit-supplier-b", "spendwrit-supplier-c"] } });
      let now;
      for (let i = 0; i < 400; i++) {
        now = (await world.call("requester", "GET", `/api/requests/${round.id}/status`)).json.state;
        if (!["quotes_requested", "awarded", "approved", "checkout_pending"].includes(now)) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      done.push({ name, state: now, expected: state, unanswered: world.seen.jev.filter((q) => !q.answered).length, items: world.seen.jev.filter((q) => q.kind === "J3").map((q) => q.hash) });
    } finally {
      await world.stop();
    }
  }
  return done;
}

/** Problems with the recorded answers: every quoted item must be a sure match, and every purchase must end as designed. */
export const demoProblems = (done, answers) => done.flatMap(({ name, state, expected, items }) => [
  ...(items.length === 0 ? [`${name}: no item was checked`] : []),
  ...items.flatMap((hash) => {
    const { choice, sure } = answers[hash]?.answers.item ?? {};
    return choice === "match" && sure ? [] : [`${name}: the quoted item is not a sure match (${choice ?? "no answer"}${choice && !sure ? ", unsure" : ""})`];
  }),
  ...(state === expected ? [] : [`${name}: ended ${state}, expected ${expected}`])
]);
