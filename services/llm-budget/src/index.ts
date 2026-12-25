/**
 * spendwrit-llm-budget Worker: hosts the LlmBudget Durable Object (the /llm/default budget
 * counter) for the buyer Pages project, which binds it as LLM_BUDGET with script_name.
 * The class lives in sites/buyer/functions/llm/lib/budget.ts (protected path), so the ledger
 * rules are defined once; its limits come from this Worker's [vars] (wrangler.toml).
 *
 * The Worker itself answers nothing: no route, no workers.dev URL, and 404 for any request
 * that reaches its own fetch handler. The Durable Object is reached only through the binding.
 */
export { LlmBudget } from "../../../sites/buyer/functions/llm/lib/budget";

export default {
  fetch(): Response {
    return new Response("not found", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  },
};
