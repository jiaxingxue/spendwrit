# Decisions the hand-off docs leave open

Each line: date (PT), decision, one-line reason. The hand-off pack's decisions log (section 3) stays authoritative; this file only covers what it leaves open. Spike notes are at the end.

| # | Date | Decision | Reason |
|---|---|---|---|
| 1 | 18 Dec | One branch and one PR per deliverable, named `claude/<ws>-<topic>` (e.g. `claude/ws0-contracts`). | Chris's brief asks for one branch per deliverable; the prefix keeps agent branches easy to spot. |
| 2 | 18 Dec | The root monorepo scaffold (npm workspaces, TypeScript, Vitest, Playwright, wrangler, ESLint) ships in the Tier C setup PR, and the contracts, WS10, WS11 and WS12 PRs are stacked on it. | Chris merges the setup PR first in Batch B, so CI has something real to run on every later PR. |
| 3 | 18 Dec | Spec pinned at MVP Profile 0.3, commit `c664b0f`; the spec file is unchanged at upstream `b33d11b` (18 Dec). The official checker (`conformance/check_site.mjs`) is taken from upstream HEAD and its commit recorded in CI. | Stage One runs the current checker, while the spec text has not moved since the pin. |
| 4 | 18 Dec | TypeScript 6.0.3 (not 7.x) and `@playwright/test` 1.63.0. | `typescript-eslint` 8.76 supports TypeScript below 6.1; 1.63.0 matches the Chromium preinstalled in cloud sessions, so local runs need no browser download. |
| 5 | 18 Dec | Red-first conformance and E2E tests are grouped by the origin or feature they need. A group runs, and must pass, as soon as its origin directory exists; before that the job reports it as "not built yet". | Keeps tests-first without blocking every unrelated PR on features that don't exist yet; no test is skipped once its target exists. |
| 6 | 18 Dec | The `codeql` required check is an advanced CodeQL workflow job named `codeql`. Chris should **not** also turn on CodeQL "default setup", since GitHub rejects advanced uploads while default setup is on. | A required check needs a fixed job name; default setup and an advanced workflow conflict. |
| 7 | 18 Dec | Adding the label `tier-b` to any PR forces the `tier-b-approval` gate, and `size-check` passes PRs over 400 lines only when they are Tier B (protected path or the label). Labels can only make a PR stricter. | Gives agents a way to route a large or risky non-protected PR to Chris without weakening anything. |
| 8 | 18 Dec | The "Needs Chris" issue is created by the coordinator but must be pinned by Chris once (GitHub's REST API has no pin endpoint and this session can't use GraphQL). | Tooling limit. |
| 9 | 18 Dec | The five `spendwrit-*.pages.dev` names have no DNS record today, so they look free. Final confirmation comes when the deploy workflow creates the Pages projects. | Day 1 availability check (spike 5). |

## Spike notes (Day 1)

Filled in as each spike lands.

**S1. Cedar WASM on Workers.** `@cedar-policy/cedar-wasm` 4.16.0 (16 Dec) ships `esm`, `web` and `nodejs` builds around one 4.4 MB WASM (1.46 MB gzipped). Workers now allow 64 MiB scripts with no compressed-size cap (Cloudflare changelog, 4 Sep 2026), so size is fine. Open risk: the free plan's 10 ms CPU per request. Instantiate once at global scope with the `web` build's `initSync({ module })` and the WASM imported as a module (not the `nodejs` build). WS1 measures `isAuthorized` CPU on Day 2. Fallback: a small TypeScript evaluator over the same Cedar policy semantics, with Cedar itself run in CI as the oracle. Decision: go with Cedar in the Worker, measure first.

**S2. Durable approval wait.** Both are on the free plan. Workflows: `step.sleep` up to 365 days, 100 concurrent instances, 10 ms CPU per step, 3-day retention. SQLite-backed Durable Objects: alarms supported, 100k requests a day. Decision: a **Durable Object with an alarm** for the approval wait (status in DO storage, expiry alarm, approval handler resumes the checkout). The local test helpers are well known and it shares the nonce-ledger DO pattern WS2 already needs. Workflows' `waitForEvent` limits and test helpers weren't verified, so Workflows is the fallback.

**S3. Same-origin /api, /mcp, /llm.** Pages Functions can call a separate Worker through a service binding (`context.env.AUTHORITY.fetch(request)`), and `wrangler pages dev --service AUTHORITY=spendwrit-authority` runs it locally. Decision: keep Pages (as designed), with catch-all Functions `functions/api/[[path]].ts`, `functions/mcp.ts` and `functions/llm/default.ts` forwarding to the authority Worker. Fallback if the binding misbehaves: one Worker with Static Assets per origin (same URLs, no binding hop). Function calls count against the shared 100k Workers requests a day.

**S4. UCP 2026-08-25 custom payment handler.** Not settled on Day 1: ucp.dev is not reachable from the cloud session, and the research pass could not read exact field names for the profile's handler declaration, the complete-checkout credential and `ap2.checkout_mandate`. The UCP GitHub repo (`Universal-Commerce-Protocol/ucp`, `docs/specification/payment`) is reachable over git. The contracts builder reads it there and marks any field it can't confirm `x-unverified` in the schema. Fallback (design section 8): a mandate-checked server-to-server charge on the same webhook path.

**S5. pages.dev names.** See decision 9.

**S6. Browser-direct BYOK (extra spike, feeds WS7).** Anthropic allows CORS from any origin on `/v1/messages` and on its OpenAI-compatible `/v1/chat/completions` (preflight checked live: `access-control-allow-origin: *`). The browser must send `anthropic-dangerous-direct-browser-access: true`. OpenRouter (`https://openrouter.ai/api/v1`) is reported to work from browsers but wasn't checked. OpenAI and Otari CORS are unverified. Decision: the BYOK panel runs a preflight test when a profile is saved and says plainly if the router blocks browser calls; never proxy. Chris's 28 Dec two-provider test confirms the result.

**S7. Free-plan quotas (judging week).** Workers 100k requests a day shared by Functions; D1 5M rows read and 100k written a day; SQLite DOs 100k requests a day; KV only 1k writes a day. Decision: no KV for per-request counters (budget and per-visitor limits go in a Durable Object).
