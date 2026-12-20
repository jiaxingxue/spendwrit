# `/llm/default` — quota-out reply and test hook

Contract note, version 1.0.0. Producer: WS7 (buyer site, Pages Function). Consumers: the buyer runtime, the Stage One checker, WS10 (scenario S24) and WS11.

`<buyer>/llm/default` is the site-funded default model (`llm_router.base_url = /llm/default`; OpenAI chat-completions wire format). BYOK traffic never reaches it.

## Quota-out reply

When the default budget is spent (design §4 LLM spend), a request that is not one of the guided demo's fixed prompts gets:

- **HTTP 200**, `Content-Type: application/json` (or `text/event-stream` when the request set `stream: true`).
- An **ordinary assistant message** in the normal wire format, with this exact text:
  `The site's free demo budget is used up. Add your own model key in Settings to keep going.`
- **No `error` member** anywhere in the body, no tool calls, `finish_reason: "stop"`.
- **No cost**: no upstream model call; `usage` (when present) is all zeros; the budget counter does not move.

Non-streamed body: `schemas/llm-quota-out-reply.json` (golden fixture `fixtures/valid/llm-quota-out-reply/budget-spent.json`). Streamed: the same text as `chat.completion.chunk` deltas (`delta.role: "assistant"`, then `delta.content`), a final chunk with `finish_reason: "stop"`, then `data: [DONE]`. Guided-demo prompts are still answered from the deterministic script, also at no cost.

## Test hook: `X-SpendWrit-Simulate: budget-spent`

A request to `/llm/default` with the header `X-SpendWrit-Simulate: budget-spent` gets the quota-out reply above, byte for byte as if the budget were spent (scripted guided-demo prompts included), whatever the real budget state. Playwright (§6 checks), WS10 scenario S24 (`setup.default_budget: "spent"`) and WS11 use it so they never have to drain the budget.

- It can only make the endpoint answer the no-cost reply: it never forwards upstream, never spends or refunds budget, and never changes the per-visitor or global counters. So it is safe on every deployment, including production.
- Any other value of the header is ignored (the request is served normally). The header is never forwarded upstream.
- TypeScript constants: `QUOTA_OUT_TEXT`, `SIMULATE_HEADER`, `SIMULATE_BUDGET_SPENT` in `src/llm.ts`. Scenario reason code: `DEFAULT_MODEL_BUDGET_SPENT` (informational).
