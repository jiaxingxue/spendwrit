# SpendWrit: Build plan

*Stage 3 of the foureyes channel. Version 3, 18 Dec 2026 (v2: 17 Dec, v1: 14 Dec), America/Los_Angeles. Read with `SpendWrit-design-v3.md`. All times Pacific.*

**Version 3, 18 Dec 2026.** Applies the organisers' FAQ of 18 Dec and the answer on Discussion #258: visitor keys now go from the browser straight to the visitor's own router (the `/llm/byok` proxy is gone, because a visitor key reaching our server disqualifies the entry); the out-of-allowance reply is settled as an ordinary 200 assistant message; a scripted no-key fallback keeps the guided demo working; English subtitles, synthetic-data labels, a device statement and a post-submission changelog are added. Where v3 and v2 differ, v3 wins.

**Version 2, 17 Dec 2026.** Applies the five changes from the 17 Dec office hour (`office-hour-answers-v2.md`, §3). Where v2 and v1 differ, v2 wins.

**Dates that don't move.** Office hour held **Thu 17 Dec** (answers in `docs/handoff/office-hour-answers-v2.md`). Cloud build Day 1 **Fri 18 Dec** (Chris may start the coordinator earlier on contracts only). Target submission **Sat 9 Jan, 5:00 PM**. Hard deadline **Mon 11 Jan, 8:00 AM** (no edits after). Site live and free until **Mon 18 Jan, 5:00 PM**.

---

## 1. How the agent team runs

- **One cloud coordinator** (a Claude Code session Chris starts with the prompt in the hand-off pack) reads `docs/handoff/`, keeps `docs/STATUS.md`, and assigns subagents. It never holds secrets and never merges a protected PR.
- **Subagents by control, not by layer.** One workstream per directory, one branch and PR per deliverable, at most **4 builder subagents at once** plus reviewers (Chris watches cost).
- **Tests before code.** The test-writing subagent (WS11) writes acceptance tests from the frozen contracts; builders make them pass.
- **Blind evaluation.** WS10 never reads `packages/policy-guard`, `packages/decisions/prompts` or Cedar policies; its sealed hold-out hash is committed on Day 2.
- **Fresh-context reviewer on every PR**, separate from the author; a security reviewer joins on Tier B PRs; WS10 joins on policy or Jev changes.
- **Contracts frozen Day 1** in `packages/contracts`; changes go through `docs/CONTRACT_CHANGES.md` and a Tier B PR.
- **No secrets in cloud sessions.** Mocks and fixtures offline (Miniflare/wrangler local, stripe-mock, recorded QBO, Slack and Jev fixtures). Live integration runs in GitHub Actions after merge, with secrets held in the `production` environment.
- **Progress back to Chris:** `docs/STATUS.md` (updated at least daily: done, in flight, blocked, cost used) and one pinned issue **"Needs Chris"** listing Tier B/C PRs, approvals and manual steps, oldest first.

### 1.1 Roles

| Role | Who | Writes | Reads |
|---|---|---|---|
| Coordinator | Cloud session | `docs/STATUS.md`, task briefs, issue updates | Everything |
| Builders (WS0 to WS9, WS12) | Subagents | Their directory only | Contracts, design |
| Test writer (WS11) | Subagent | `tests/conformance`, `tests/e2e` | Contracts, spec, design; not implementations |
| Evaluator / red team (WS10) | Subagent | `eval/` | Contracts, scenario format, design §2.4 and §6; **not** policy code, Cedar or Jev prompts |
| Reviewer | Fresh subagent per PR | PR review comment (verdict + checklist) | The diff, contracts, security checklist |
| Security reviewer | Fresh subagent on Tier B | PR review comment | Diff, design §4 |
| Chris | Human | Merges Tier B/C, approves deploys and key generation, manual steps | `STATUS.md`, "Needs Chris" issue |

---

## 2. Workstreams

| WS | Name | Directory | Must deliverables | Acceptance tests |
|---|---|---|---|---|
| 0 | Contracts and scaffold | `packages/contracts`, `docs/`, `.github/` | JSON Schemas (requisition, quote, award, closed mandate claims, open mandate RAR object, receipt, webhook decision record, reason codes, scenario format); Authority OpenAPI; site-action schemas with effect labels; MCP tool schemas; `DecisionClient` and checkout-core interfaces; golden fixtures; F2 must-reject file; monorepo scaffold; CI; CODEOWNERS; path guard | Schemas compile; fixtures validate; CI green on an empty package |
| 1 | Policy | `packages/policy-guard` | Cedar policies (server only); DoA, three quotes, verified vendor, aggregated split, SoD, budget, price reasonableness, payee-change hold, step-up, re-confirm on price rise; reason codes | 100% rule coverage; property tests for the split aggregator; every blocked scenario returns the right reason code |
| 2 | Mandates | `packages/mandates` | UCP AP2 `ap2.checkout_mandate` issue/verify (ES256 SD-JWT + key binding over JCS-canonical signed checkout); RAR open mandate; nonce ledger (Durable Object); AP2 / Verifiable Intent mapping doc | All F2 must-reject cases rejected; replay rejected; round-trip with the UCP conformance fixtures |
| 3 | Receipts and Verifier | `packages/receipts`, `sites/verifier` | Hash chain, ES256, JWKS; receipt fields (`checks[]`, `approved_action_digest`, `approver_signature`, version tuple); Verifier site (conforming, explain network); TSA checkpoint (Should) | Any single-field edit detected and located; Verifier passes conformance suite |
| 4 | Authority core and approvals | `services/authority` (core, approvals) | Worker API + D1; requisition, quote intake, award; durable approval wait; Slack app (manifest file for Chris); approver inbox; passkey step-up; solo mode; request-ID / idempotency / status lookup; MCP-independent | Approval round trip on mocks; unknown-outcome test; SoD tests |
| 5 | Payments | `services/authority/payments`, `services/sim-acquirer` | Single-use card per closed mandate; velocity card for autonomous reorder; Issuing spending controls; authorization webhook (decline default, < 2 s, no Jev); kill switch; sim-acquirer with restricted key | Over-mandate declined; timeout declines; kill switch < 5 s; replay of a used nonce declined |
| 6 | Supplier Kit | `services/supplier-kit`, `sites/supplier` (configs a, b, c) | Storefront networks; catalogue and price rules; signed quotes; UCP 2026-08-25 server + mandate check on complete; ACP 2026-04-17 binding on B; RFC 9421 admission; AgentFacts; A2A card; Supplier C misbehaving mode; Supplier B foreign-router manifest | UCP conformance fixtures pass; ACP happy path on B; unsigned request denied; each origin passes conformance |
| 7 | Buyer Desk | `sites/buyer` | Network (HOCON → JSON); pinned runtime + write-confirm patch + duplicate-name check; site actions; consent and peer policy; BYOK panel (any OpenAI-compatible endpoint plus Anthropic; presets Otari, OpenRouter, OpenAI, Anthropic); `/llm/default` only (BYOK calls go straight from the browser to the visitor's router; no `/llm/byok`); budget counter with judging-week reserve and per-visitor limit; quota-out reply as an ordinary assistant message; scripted no-key fallback for the guided demo; synthetic-data labels; phone-friendly approver inbox; "What's changed" note; activity panel; Conformance lab; labelled persona switch, guided judge demo, reset, zero-key replay; CSP | §6 checks 1 to 7 in Playwright; key-leak scan incl. no visitor key on any request to our origins; quota-out reply carries no error object; guided demo works with the budget spent; reserve can't be spent before 10 Jan |
| 8 | Ledger and MCP | `services/authority/qbo`, `services/authority/mcp` | QBO OAuth connect + refresh; Vendor, PO, Bill, attachment; MCP 2026-07-28 server at `/mcp` (3 tools); AuthZEN endpoint (Should); three-way reconciliation (Should) | PO + Bill created on recorded fixtures; MCP inspector-style contract test |
| 9 | Decisions (Jev) | `packages/decisions`, `services/authority/decisions` | `DecisionClient`, Jev client, mock client; J1, J2, J3, J5 option sets and prompts; stricter-only combiner; θ config; unavailable → human review; recorded-decision replay; J4, J6 (Should) | Combiner property tests (never lowers); fixture tests per decision |
| 10 | Evaluation and red team | `eval/` | 30-scenario suite; labelled sets; sealed hold-out (hash Day 2); adaptive injection set; wrong-item suite; statistics (pass^k, Wilson, catch rate at stated FPR, ECE); eval gate; Decision report data | Eval gate runs in CI; numbers reproducible from a seed |
| 11 | Conformance and E2E | `tests/conformance`, `tests/e2e` | Spec checklist tests for all five origins; §6 lab tests; E2E on PR previews; timeout injection; small-model run script; BYOK real-request script for at least two providers (run by Chris with his own keys, never in a cloud session); guided-demo E2E on a cold browser; official `check_site.mjs` job against every preview (shipped 16 Dec) | Red first, green as WS6/WS7 land |
| 12 | Standards wording and submission | `docs/`, `submission/` | Version matrix guard (CI greps for "latest" and unpinned claims); README with standards map and runtime-patch diff; governance pack (AIUC-1, COSO, IMDA, MAS SAFR); Devpost text per design §10 (keywords, security section, five-sites table, community items under Potential Impact); video script with Slack, Stripe and QuickBooks cutaways; screenshots list | Claim check passes; text says site-funded default and rate limit; every keyword in design §10 appears |

### 2.1 Interfaces (frozen Day 1 in `packages/contracts`)

| Producer → consumer | Contract |
|---|---|
| WS7 site actions → WS4 API | Authority OpenAPI; request ID header; status lookup |
| WS4 → WS1 | Policy input (schema fields only) → outcome + reason codes |
| WS4 → WS9 | `DecisionClient` request/response; outcome lattice |
| WS4 → WS2 | Approved award + signed checkout → closed mandate |
| WS2 → WS6 | `ap2.checkout_mandate` claims; JWKS location |
| WS4 → WS6 | Quote request (RFC 9421 signed), signed quote JWS |
| WS6 → WS5 (sim-acquirer) | Authorize request: card reference, amount minor units, merchant data, mandate ID |
| WS5 → WS3 | Webhook decision record |
| All → WS3 | Receipt record |
| WS3 → Verifier, WS8 MCP | Chain export format |
| WS10 → CI | Scenario format, eval-gate thresholds |

---

## 3. Day by day

"Exit" is what must be true at the end of the day. Light days have fewer cloud tasks and no expected merges.

| Day | Date | Chris (manual) | Cloud subagents | Exit |
|---|---|---|---|---|
| Pre | Mon 14 to Wed 16 Dec | **Batch A** (§4) | Optional early start: WS0 contracts draft only | Repo exists with `docs/handoff/` |
| Pre | **Thu 17 Dec** | Office hour held; upload `office-hour-answers-v2.md` to `docs/handoff/` | — | Answers in the repo |
| 1 | Fri 18 Dec | Start coordinator with the hand-off prompt | WS0 contracts + fixtures + Tier C setup PR (workflows, CODEOWNERS, guard); WS11 conformance tests from spec; WS10 scenario list; WS12 version matrix | Contracts PR and setup PR open |
| 2 | Sat 19 Dec | **Batch B**: merge setup PR, GitHub settings (§5), identity check; approve contracts (~1 h) | WS1 policy; WS2 mandates; WS10 seals hold-out hash; spikes: Cedar WASM on Workers, durable wait, UCP handler shape | Contracts merged; ruleset live |
| 3 | Sun 20 Dec | Merge window | WS3 receipts; WS6 Supplier Kit + UCP server (mocks); WS7 buyer skeleton (runtime pin, patch, network, manifest) | Unit tests green |
| 4 | Mon 21 Dec | **Batch C** part 1 (Stripe, Slack) | WS7 skeletons for all five origins on previews; WS4 authority core; WS9 DecisionClient + mock + combiner | 5 origins on preview pass conformance files tests |
| 5 | Tue 22 Dec | Light (KinLink ships) | WS5 card + webhook (mocks); WS6 RFC 9421 admission; WS7 direct-from-browser BYOK + default endpoint (mock router) | Webhook unit tests green |
| 6 | Wed 23 Dec | **Batch C** part 2 (Intuit, Jev, key generation) | WS4 approvals + Slack (fixtures); WS2 nonce DO; WS7 activity panel | Keys in Worker secrets; live Slack round trip |
| 7 | Thu 24 Dec | Merge window | Integration: request → quotes → award → approval → mandate → card → UCP checkout → receipt | Happy path on preview |
| 8 | Fri 25 Dec | Light | WS10 scenarios 1 to 15 against preview; WS11 E2E | — |
| 9 | Sat 26 Dec | Merge window | WS5 sim-acquirer live; over-mandate decline; kill switch; WS1 split, SoD, payee hold | Split, self-approval, overcharge blocks work live |
| 10 | Sun 27 Dec | Merge window | WS9 J1, J2, J3, J5 live (CI only); WS6 ACP binding on B; WS3 Verifier live | Disguised split + substitute demos work |
| 11 | Mon 28 Dec | **Passkey and BYOK tests** in his browsers, real requests through at least two providers (e.g. Otari and Anthropic); first small-model test | WS8 QBO live; WS8 MCP server; WS4 passkey step-up + solo mode | PO + Bill in QBO sandbox; MCP tools answer |
| 12 | Tue 29 Dec | Merge window | WS2/WS5 autonomous reorder (open mandate + velocity card); WS7 Conformance lab complete | All 7 §6 checks green in CI |
| 13 | Wed 30 Dec | Merge window | WS10 scenarios 16 to 30 + adaptive injection + wrong-item suite; WS9 θ under approval budget | Full suite green on preview |
| 14 | Thu 31 Dec | **Integration day** review | Fix-only sessions | Suite green; no Tier B backlog |
| 15 | Fri 1 Jan | Light | Should items in order: TSA checkpoint → three-way reconciliation → dispute pack → AuthZEN → J4/J6 | — |
| 16 | Sat 2 Jan | Merge window | Decision report; ablation toggle; persona switch, guided judge demo and reset polish; WS12 README and standards map | Decision report live |
| 17 | Sun 3 Jan | **Feature freeze** (evening); WS10 unseals hold-out | Security pass: CSP, secret scan, key-leak scan, `sly_data` audit, headers | Tag `v1.0-rc1` |
| 18 | Mon 4 Jan | **Small and frontier model test**; approve production deploy | Prompt simplification; uptime jobs (token refresh, budget monitor with judging-week reserve check, health check); hold-out results | Works on a small model; prod deployed |
| 19 | Tue 5 Jan | **Record video** (real footage with Slack and QuickBooks sandbox cutaways, plus the card authorization and decline on the Simulated card network with its label on screen; TTS OK; English subtitles; sped-up waits labelled); screenshots | WS12 Devpost text, video captions | Video public on YouTube |
| 20 | Wed 6 Jan | **Fill Devpost draft** | Docs fixes only | Draft saved with all fields |
| 21 | Thu 7 Jan | Buffer | Fix-only; official validator if released | — |
| 22 | Fri 8 Jan | **Fresh-browser test** of the judge path | Final prod tag `v1.0` | Judge path passes cold |
| — | **Sat 9 Jan** | **Submit by 5:00 PM** | Freeze: no feature deploys | Submitted |
| — | 11 to 18 Jan | Check the health issue once a day | Uptime fixes only (tokens, quotas), each approved by Chris | Site live to 18 Jan, 5:00 PM |

If Chris starts early, the coordinator pulls Days 1 to 3 forward (contracts, offline packages); nothing live moves earlier than Batch C.

---

## 4. Chris's manual steps (only he can do these)

**Batch A: before Day 1 (about 75 minutes, Mon 14 to Thu 17 Dec)**
1. Name check for **SpendWrit**: USPTO search in Classes 9, 36, 42; registrar check of the .com (buying a domain is optional).
2. Devpost: confirm registration and the challenge Slack, if not done.
3. GitHub: create a **public** repo `jiaxingxue/spendwrit` with a README. (Public keeps rulesets, auto-merge, environment reviewers and CodeQL free on a personal account; a private repo needs a paid plan for these.)
4. Upload the three v3 design files and `office-hour-answers-v2.md` to `docs/handoff/` (GitHub web: Add file → Upload files). If older versions are already there, delete them so only one version is read.
5. Install the Claude GitHub App on **this repo only**; set the cloud environment to the default Trusted network with **no secrets**.
6. Cloudflare: create an account and **two** API tokens. The production token (Workers, Pages, D1, Durable Objects, R2) goes into a new GitHub environment `production` as `CLOUDFLARE_API_TOKEN` with `CLOUDFLARE_ACCOUNT_ID` (Settings → Environments → New environment; §5 sets its rules). A second, narrower preview token goes into an environment `preview` (no reviewer) for PR preview deploys. The production token never sits anywhere a PR's own workflow can reach it.
7. LLM provider: one account with a **$40 hard spend limit**. Key 1 (site default model) goes into the `production` environment as `LLM_DEFAULT_KEY` with `LLM_DEFAULT_BASE_URL`; key 2, from a second provider (e.g. Otari, OpenRouter or Anthropic), stays in his own browser for the two-provider BYOK tests.
8. **Office hour: done (17 Dec).** Answers are in `office-hour-answers-v2.md` (step 4 uploads it). Nothing is open: the organisers' FAQ of 18 Dec settled the quota-out reply. Optional: reply on #258 and mark the answer.

**Batch B: Sat 19 Dec (about 90 minutes including contract review)**
9. Review and merge the Tier C setup PR (workflows, CODEOWNERS, protected-path list, PR template).
10. Apply the GitHub settings in §5.
11. Identity check: look at who GitHub names as the author of the first agent PR (Chris or the Claude app) and note it in the "Needs Chris" issue.
12. Approve the contracts PR (about an hour; the coordinator posts a one-page summary).

**Batch C: Mon 21 and Wed 23 Dec (about 2.5 hours)**
13. Stripe: create a sandbox, activate Issuing, set the authorization endpoint URL the coordinator gives, and add `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and a **restricted** key `STRIPE_SIM_ACQUIRER_KEY` (Issuing test helpers only) to `production`.
14. Slack: create a free workspace "Juniper Bakery", create the app **from the manifest file** WS4 provides, install it, add `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` to `production`.
15. Intuit: developer account, sandbox company, app with sandbox keys; add `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` to `production`; after the deploy, open `<buyer>/admin/qbo/connect` once and approve (the refresh token is stored encrypted by the service).
16. Jev: sign up with TypeSafe AI, set a **$20 hard cap**, read the data-use terms (synthetic purchasing text), add `JEV_API_KEY` to `production`, and save one sample request/response with no key in it to the "Needs Chris" issue for the mock.
17. Keys: run the **Generate keys** workflow (Actions → Generate keys → Run) and approve its `keys` environment gate. Private keys go straight into Worker secrets; only public JWKs are committed.

**Daily (about 30 minutes, from Day 2)**
18. Open the "Needs Chris" issue; review and merge Tier B/C PRs; approve production deploys; answer questions.

**Later**
19. Mon 28 Dec: passkey and BYOK tests in Chrome and Safari, with real requests through at least two providers, checking in DevTools that the key goes only to the provider; small-model test. Mon 4 Jan: small and frontier model test, two-provider BYOK recheck; approve the production deploy.
20. Tue 5 Jan: record the video (real browser footage with Slack and QuickBooks sandbox cutaways, plus the card authorization and decline on the Simulated card network with its label on screen; TTS narration allowed; English subtitles; narration uses the submission keywords; under 2 minutes); upload public on YouTube.
21. Wed 6 Jan: fill the Devpost draft (text from `submission/` with keywords, security section, five-sites table, community items under Potential Impact, device statement, synthetic-data label and the key-handling sentence; video link, screenshots, model sizes, "default model is site-funded and rate-limited").
22. Fri 8 Jan: fresh-browser test of the judge path. **Sat 9 Jan: submit by 5:00 PM.**
23. 11 to 18 Jan: glance at the health issue daily; approve uptime fixes only, and add each to the "What's changed" note.
24. Optional, after submission: list SpendWrit on the challenge repo's page of entrant sites (it's public, so your call).

---

## 5. Merge protection setup

**Tiers.**
- **A, auto:** docs, tests and fixtures, UI copy and styling, catalogue data, `eval/` content, non-critical package bumps. Merges when every required check passes, a separate reviewer subagent passes it, it touches no protected path, and it is ≤ 400 changed lines (excluding fixtures and lockfiles).
- **B, Chris reviews:** any PR touching a protected path, any new dependency, any contract change.
- **C, Chris only:** CI workflows, rulesets, CODEOWNERS, deploy configuration, secret handling. Agents propose; Chris merges.

**Protected paths** (`.github/protected-paths.txt`, also CODEOWNERS = `@jiaxingxue`): `packages/contracts/`, `sites/*/runtime/`, consent UI, `sites/buyer/functions/llm/`, site-action dispatch and write confirmation, `packages/mandates/`, `packages/receipts/`, `services/authority/payments/`, `services/sim-acquirer/`, `packages/policy-guard/`, `packages/decisions/combiner*`, manifests and `peer_policy`, CSP and `_headers`, `wrangler.toml`, `.github/`, `package.json` and lockfiles when a dependency is added.

**The lock that works even when agents act as Chris.** GitHub can only require Chris's review if the PR author is someone else. Claude Code cloud sessions usually open PRs through Chris's own connection, and making them act as a bot account would mean putting that bot's token in the cloud environment, which breaks the no-secrets rule. So the design does **not** need a bot account. Instead:

- A required check **`tier-b-approval`** runs on `pull_request_target`, so it always uses the workflow from `main`, never the PR's copy. It reads the PR's changed files through the API (it never checks out PR code) and compares them with `protected-paths.txt` from `main`.
- If no protected path changed, it passes at once. If one did, its job uses the environment **`tier-b`**, whose required reviewer is Chris. The check stays pending until Chris clicks **Approve and deploy** in GitHub (phone works), then passes, and auto-merge merges. A new push starts a new run, so a stale approval never carries over.
- The coordinator's standing rule: never approve a deployment, never enable auto-merge on a PR the guard marked Tier B, never edit `.github/`.
- Limits, stated plainly: this protects against agent mistakes and an agent pulled off course by injected text. It is not a defence against someone holding Chris's own token. If the identity check shows PRs authored by the Claude app instead of Chris, also turn on "Require review from Code Owners" for a second, independent lock.
- **If Chris sets up nothing beyond this:** Tier A still auto-merges; Tier B waits on his click; production deploys still wait on his approval.

**Chris's settings (GitHub web, Sat 19 Dec, about 20 minutes).**
1. Settings → General: tick **Allow auto-merge**, **Automatically delete head branches**; allow **squash merging** only.
2. Settings → Actions → General: workflow permissions **Read repository contents**; untick **Allow GitHub Actions to create and approve pull requests**; require approval for first-time contributors' workflows.
3. Settings → Environments: create **`tier-b`** (required reviewer: himself; no secrets); **`preview`** (no reviewer; preview Cloudflare token only); **`production`** (required reviewer: himself; deployment branches: `main` only; holds every secret from §4); **`keys`** (required reviewer: himself; Cloudflare secrets only).
4. Settings → Rules → Rulesets → New branch ruleset **`main`**: target the default branch; restrict deletions; block force pushes; require linear history; require a pull request (0 approvals while agents act as Chris; dismiss stale approvals; require conversation resolution); require status checks: `lint`, `typecheck`, `unit`, `contracts`, `mandate-must-reject`, `conformance`, `e2e-preview`, `eval-gate`, `secret-scan`, `dependency-review`, `codeql`, `size-check`, **`tier-b-approval`**; tick **Require branches to be up to date before merging**; bypass list: only himself (emergencies).
5. Settings → Code security: secret scanning with push protection, Dependabot alerts, CodeQL default setup.

**Deploys and rollback.** Every PR gets a preview deploy through the `preview` environment (preview token only, mocks, no Stripe, Slack, QBO, Jev or model keys). A PR that edits a workflow could still reach the preview token before Chris sees it, so that token is kept narrow and replaceable. Production deploys from `main` only through `production` with Chris's approval. Every production deploy is tagged; failed post-deploy E2E makes the coordinator open a revert PR (same tier as the original); Cloudflare rollback restores the previous deploy in one step; live Jev, live Stripe calls and the default model sit behind flags; the kill switch freezes cards and mandates.

**Commands, if Chris prefers the terminal** (one per line; each sets one secret in the `production` environment and prompts for the value):

```
gh secret set CLOUDFLARE_API_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env production --repo jiaxingxue/spendwrit
gh secret set LLM_DEFAULT_KEY --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SECRET_KEY --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_WEBHOOK_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SIM_ACQUIRER_KEY --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_BOT_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_SIGNING_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_ID --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set JEV_API_KEY --env production --repo jiaxingxue/spendwrit
```

---

## 6. Cut order if time runs short

Never cut a baseline item (design §9) or a spec MUST (design §3). Cut in this order: AuthZEN endpoint → dispute pack → three-way reconciliation → J4/J6 → ablation toggle UI (keep the numbers) → TSA checkpoint (then say "detects edits to any recorded receipt", not "tamper-proof") → ACP happy-path polish on B (keep one working ACP checkout) → solo-mode cosmetics (keep cooling-off and second-device passkey).
