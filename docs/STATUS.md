# SpendWrit build status

*Updated Sat 19 Dec 2026, early morning PT (build Day 1 → Day 2). Kept by the build coordinator. Manual steps and approvals: the pinned [Needs Chris](https://github.com/jiaxingxue/spendwrit/issues/4) issue.*

## Done since last update (Day 1)
- Read the v3 hand-off pack, design, build plan and office-hour answers. Spec pinned at MVP Profile 0.3 `c664b0f`; the spec file is unchanged at upstream HEAD.
- Monorepo scaffold (npm workspaces, TypeScript 6.0.3, Vitest 5, Playwright 1.63.0, wrangler 4.176.0).
- **PR #1 setup (Tier C):** 13 required-check jobs, tier-b gate, preview and production deploys, Generate keys, CODEOWNERS, protected paths. actionlint clean.
- **PR #2 contracts (Tier B):** 28 schemas, OpenAPI, site actions, MCP tools, interfaces, 123 golden fixtures, F2 must-reject file (14 cases). 329 tests pass.
- **PR #3 WS12:** version matrix and claim-check script, 36 tests.
- Day 1 spikes recorded in `docs/DECISIONS.md` (S1 to S7): Cedar 4.16.0 fits the Worker size limit (CPU still to measure); Durable Object alarm for the approval wait; Pages Functions + service binding for same-origin `/api`, `/mcp`, `/llm`; UCP field names read from the tag `v2026-08-25`; the five pages.dev names look free.
- Needs Chris issue #4 created.

## In flight
| WS | Work | PR | State |
|---|---|---|---|
| WS0 | Setup | #1 | Waiting for Chris (Tier C) |
| WS0 | Contracts | #2 | Waiting for Chris (Tier B), stacked on #1 |
| WS12 | Version matrix + claim-check | #3 | Review, stacked on #1 |
| WS11 | Conformance acceptance tests (red first) | — | Starting |
| WS10 | Scenario list + labelling rubric; hold-out plan | — | Starting |

## Blocked
- Nothing can merge until Chris merges #1 and sets up the ruleset (Batch B, Sat 19 Dec).
- Previews (Day 4) need the Cloudflare tokens in the `preview` and `production` environments (Batch A; to confirm).

## Next 24 hours
- WS11 and WS10 first PRs; reviewer verdicts on #1 to #3.
- Day 2 builders once contracts are approved: WS1 policy (and the Cedar CPU measurement), WS2 mandates. WS10 commits the sealed hold-out hash.

## Stage One risks
- The submitted URL must serve `agent-manifest.json`: covered by the e2e-preview job running the official `check_site.mjs` on every preview.
- The free plan's 10 ms CPU per request may not fit Cedar evaluation and ES256 signing. Measure on Day 2; fallbacks are in DECISIONS S1.
- Browser-direct BYOK: only Anthropic's CORS is confirmed; OpenAI, OpenRouter and Otari are to be checked in Chris's 28 Dec test.

## Money used
- LLM: $0 of the $40 cap (no live model calls yet). Jev: $0 of the $20 cap (not signed up yet).
