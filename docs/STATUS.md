# SpendWrit build status

*Updated Mon 21 Dec 2026 (PT, build Day 3 caught up). Kept by the build coordinator. Manual steps and approvals: the pinned [Needs Chris](https://github.com/jiaxingxue/spendwrit/issues/4) issue.*

## Hand checks by Chris
- **28 Dec, Otari test of Supplier B's own chat: passed on the live site**, with Chris's own key and `alibaba/qwen3.8-flash`. It named only the ProSeat 9 (B-SEAT-PRO-9), $262.00 list price, 5-year warranty, with no error.
- **28 Dec, owner's passkey (PR 90): passed on the preview**, on Chris's Windows PC (Edge, Windows Hello) and iPhone (Apple's Passwords app). The $5,976.00 purchase was paid and verified on both. On the PC all 14 receipts passed, "with a passkey", and cancelling said that nothing was approved. On the iPhone, Passwords first had to be turned on under AutoFill From in Settings.

## Evaluation
- **30 Dec, 30 scenarios at 72d7780, in our harness:** 25 ran, five times each. 10 matched exactly, 13 did not, 4 not built, 3 not run. No wrong payment in the 23 with a result; 6 of them made a payment. Every result and reason: `sites/buyer/public/evaluation.html` (live with the next production deploy).

## Done since last update (Day 3)
- All Day 1 and Day 2 PRs merged: contracts #2, claim-check #3, scenarios #6, WS11 tests #7 and #8, policy guard #11, mandates #12.
- tier-b gate fixed (#13). GitHub doesn't cancel a run waiting at an environment approval, so the gate's concurrency group queued every new push behind it. Stale gate runs are now force-cancelled after each update.
- **PR #14 WS3 receipts:** hash chain, ES256 over JCS, tamper detection that says where the change is. ~0.07 ms to seal and ~0.21 ms to verify per receipt.
- **PR #15 WS6 Supplier Kit:** one Worker, configs a/b/c, signed quotes, UCP 2026-08-25 checkout with the mandate check on complete, mock acquirer, Supplier C misbehaving mode.
- **PR #16 WS7 buyer skeleton:** pinned runtime at c664b0f with the write-confirm patch, network, manifest, CSP. e2e-preview stays red until the Day 5 buyer work lands; decision with Chris.
- **PR #17:** miniflare pinned and workerd tests in CI.
- All three Day 3 PRs passed fresh and security review with nits; the fixes are in.

## Earlier (Day 2)
- **PR #1 setup merged** by Chris. Batch B done: `main` ruleset active, auto-merge and branch deletion on, dependency graph on.
- Chris approved the four contract decisions on #2 (DECISIONS 15 and 16).
- **WS10 sealed the hold-out**: 270 labels, SHA-256 committed in #6. Labels stay outside the repo; only the evaluator reads them.
- **PR #11 WS1 policy-guard (Tier B):** Cedar 4.16.0 rules for limits, 14-day split window, quotes, kill switch, separation of duties; strictest-wins lattice; TS fallback checked against Cedar. Cedar about 0.2 ms per call. Three reviews passed with nits; the three security mediums (input schema validation, fail-closed kill switch, no-approver SoD) and lows are fixed. 272 unit tests. Adds runtime dependency `ajv-formats` 3.0.1.
- **PR #12 WS2 mandates (Tier B):** JCS, ES256 JWS, SD-JWT+KB closed mandates, open mandates, nonce ledger Durable Object. Two reviews passed with nits; replay protection is now required and on by default, `__proto__` claims rejected, nonce ledger tested under workerd. 117 unit, 21 must-reject, 6 workerd tests. No new dependencies.
- WS10 black-box run of #11: 25 of 28 policy-checkable scenarios match; the 3 mismatches (S01, S03, S24) are scenario fixes for WS10, not engine bugs.

## In flight
| WS | Work | PR | State |
|---|---|---|---|
| WS3 | Receipts | #14 | Reviewed, fixes in; waiting for Chris (Tier B) |
| WS6 | Supplier Kit | #15 | Reviewed; waiting for Chris (Tier B) |
| WS7 | Buyer skeleton | #16 | Reviewed, fixes in; e2e-preview decision with Chris |
| WS2 | miniflare + workerd tests in CI | #17 | Reviewed; waiting for Chris (Tier C) |

## Blocked
- Nothing blocked. #16 waits on Chris's e2e-preview decision.

## Next 24 hours
- Day 4 (Mon 21 Dec): WS7 skeletons for the four other origins on previews; WS4 authority core; WS9 DecisionClient, mock and combiner. Batch C part 1 for Chris (Stripe, Slack).
- Runtime patch so the buyer can list its own `/mcp` as a peer (needed by Day 6).
- WS10 scenario fixes S01, S03, S24; contract proposals P1 and P2, plus the new WS3/WS6/WS7 ones, as one Tier B contracts PR.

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
