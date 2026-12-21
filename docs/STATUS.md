# SpendWrit build status

*Updated Sun 20 Dec 2026, morning PT (build Day 2 → Day 3). Kept by the build coordinator. Manual steps and approvals: the pinned [Needs Chris](https://github.com/jiaxingxue/spendwrit/issues/4) issue.*

## Done since last update (Day 2)
- **PR #1 setup merged** by Chris. Batch B done: `main` ruleset active, auto-merge and branch deletion on, dependency graph on.
- Chris approved the four contract decisions on #2 (DECISIONS 15 and 16).
- **WS10 sealed the hold-out**: 270 labels, SHA-256 committed in #6. Labels stay outside the repo; only the evaluator reads them.
- **PR #11 WS1 policy-guard (Tier B):** Cedar 4.16.0 rules for limits, 14-day split window, quotes, kill switch, separation of duties; strictest-wins lattice; TS fallback checked against Cedar. Cedar about 0.2 ms per call. Three reviews passed with nits; the three security mediums (input schema validation, fail-closed kill switch, no-approver SoD) and lows are fixed. 272 unit tests. Adds runtime dependency `ajv-formats` 3.0.1.
- **PR #12 WS2 mandates (Tier B):** JCS, ES256 JWS, SD-JWT+KB closed mandates, open mandates, nonce ledger Durable Object. Two reviews passed with nits; replay protection is now required and on by default, `__proto__` claims rejected, nonce ledger tested under workerd. 117 unit, 21 must-reject, 6 workerd tests. No new dependencies.
- WS10 black-box run of #11: 25 of 28 policy-checkable scenarios match; the 3 mismatches (S01, S03, S24) are scenario fixes for WS10, not engine bugs.

## In flight
| WS | Work | PR | State |
|---|---|---|---|
| WS0 | Contracts | #2 | CI green except `tier-b-approval`; waiting for the gate |
| WS12 | Version matrix + claim-check | #3 | Needs an update from main to run CI |
| — | Coordinator docs | #5 | CI green |
| WS10 | Scenarios, rubric, hold-out, eval gate | #6 | Stacked on #2 |
| WS11 | Conformance tests | #7 | Stacked on #2 |
| WS11 | Section 6 + key-leak E2E | #8 | Stacked on #7 |
| WS1 | Policy guard | #11 | Fixes in; stacked on #2 |
| WS2 | Mandates | #12 | Fixes in; stacked on #2 |

## Blocked
- **`tier-b-approval` ends in startup failure on every `pull_request_target` run.** Likely cause: GitHub blocks `pull_request_target` by default in public repos from 2 Dec 2026 unless an Actions event policy allows it. Waiting for Chris to check the run page and the setting (#4). Until then no Tier B PR can merge, and everything else is stacked on #2.

## Next 24 hours
- Day 3 builders: WS3 receipts, WS6 Supplier Kit + UCP 2026-08-25 server on mocks, WS7 buyer skeleton (runtime pin, write-confirm patch, network, manifest; `tests/e2e/SELECTORS.md` is its UI contract).
- WS10 fixes S01, S03, S24 scenario wording; S20 (payee unknown at pre-check) is an open question for WS4.
- Proposed contract additions P1 and P2 are logged in `docs/CONTRACT_CHANGES.md`; a Tier B PR follows once #2 merges.
- Rebase #6, #7, #8, #11, #12 onto main after #2 merges.

## Stage One risks
- The submitted URL must serve `agent-manifest.json`: covered by the e2e-preview job running the official `check_site.mjs` on every preview.
- Free-plan CPU: Cedar measured at about 0.2 ms per call in workerd (S1 bench), well inside 10 ms. ES256 signing still to measure in WS3.
- A visitor key reaching any SpendWrit server disqualifies: no `/llm/byok`; the WS11 key-leak E2E test (PR #8) guards it.
- Out-of-budget reply must be an ordinary HTTP 200 assistant message; contract in #2, test in #8.
- The Web Bot Auth key directory -00 draft expires 28 Dec 2026: WS12 re-checks wording that day.
- Browser-direct BYOK: only Anthropic's CORS is confirmed; OpenAI, OpenRouter and Otari are to be checked in Chris's 28 Dec test.

## Money used
- LLM: $0 of the $40 hard cap. No live model calls yet.
- Jev: $0 of the $20 hard cap (not signed up yet).
