# services/authority (WS4: authority core)

The buyer-side authority Worker. Sandbox only; all data is synthetic. It serves `/api/*` on the buyer origin through the buyer site's Pages Functions and a service binding (spike S3); it has no public route of its own.

Day 4 scope (build plan v3 §2 WS4): requisition create, quote intake, one counter-offer round and the deterministic award, on D1; request IDs, `Idempotency-Key` and status lookup; policy through `@spendwrit/policy-guard` with Cedar WASM (Cedar runs only here); the Jev and receipt seams. Contract: `packages/contracts/openapi/authority.yaml` 1.0.0.

## Endpoints built today

| Operation | Route | Notes |
|---|---|---|
| `createRequisition` | `POST /api/requisitions` | Pre-check (provisional, decision 15). 201 WriteAck, `state` `prechecked` or `blocked`. |
| `requestQuotes` | `POST /api/requisitions/{id}/quote-requests` | 202 once the round is recorded; quotes, counter-offer, award and the final decision run in `ctx.waitUntil`. Read progress with status. |
| `getDecision` | `GET /api/requisitions/{id}/decision` | Latest `PolicyOutcome` (pre-check, then award). Scoped to the caller's org: another org's requisition is 404, like an unknown one. |
| `getRequestStatus` | `GET /api/requests/{request_id}/status` | `known: false` for an ID never received, and for another org's request. A round still at `quotes_requested` after 120 s (its background work died) is moved to `outcome_unknown` here. |

### Payments (WS5, `payments/`)

| Operation | Route | Notes |
|---|---|---|
| Stripe real-time authorization | `POST /api/stripe/issuing-authorization` | No session: authenticated by `Stripe-Signature` (HMAC-SHA256, 5-minute tolerance, `STRIPE_WEBHOOK_SECRET`). Bad or missing signature: 401. Answers `{"approved": bool}` with `Stripe-Version` (pinned `2026-12-16.endive`). Declines by default; deadline 1500 ms; no Jev. Writes a `webhook-decision` record (table `payment_webhook_decisions`) and an `authorization_decided` receipt after the response. |
| `getKillSwitch` | `GET /api/kill-switch` | Kill-switch state for the caller's org. |
| `setKillSwitch` | `POST /api/kill-switch` | Owner only, `Idempotency-Key`. Engage: flag on and every open mandate revoked in one D1 transaction (the webhook declines from that commit), then every active card frozen at Stripe in parallel. The receipt records each card's freeze outcome; `kill_switch.cards_frozen` is `pass` only if all froze. Replaying an engage retries failed freezes. Release: flag off only; revoked mandates stay revoked. Passkey step-up is a seam until Day 11: engage accepts a well-formed `step_up`, release is refused (403 `STEP_UP_PASSKEY_REQUIRED`). |

`Payments.mintCard(closedMandate)` mints the single-use card (cap = mandate amount, `per_authorization` and `all_time`; category and country locked; merchant locked at the webhook) for checkout to call once WS2 issues the mandate. It refuses while the kill switch is engaged (checked first, and again by a conditional insert; a card minted during an engage is frozen and gets no row). Stripe is reached only through `StripeIssuingClient`: `HttpStripeIssuingClient` refuses any key but `sk_test_`/`rk_test_`; preview uses `MockStripeIssuingClient` (`STRIPE_MODE = "mock"`). Tables: migration `0003_payments.sql`.

The buyer site's `/api/*` forwarder must pass the raw body and the `Stripe-Signature` header to this route unchanged.

**Go-live (Batch C, build plan item 13):** in the Stripe Dashboard, set the real-time authorization endpoint's timeout default to **Decline** and keep Issuing Autopilot off. The 401, 405, 413 and 503 answers, a Worker crash and no response at all rely on that setting: Stripe applies it, not this code.

Known limits: used single-use cards stay `active` at Stripe (the webhook declines them; cancelling after use is a follow-up, and the kill switch freezes every active card, one call each). The decision record is written after the response, best effort.

### MCP (WS8, `mcp/`)

`POST /mcp` is the read-only MCP 2026-07-28 server (contracts `mcp/tools.json`), reached same-origin through the buyer site's `functions/mcp.ts`. Streamable HTTP, stateless, JSON answers only (no SSE). Tools: `check_purchase_authority`, `get_mandate`, `verify_receipt`; none writes, approves or pays.

| Rule | Behaviour |
|---|---|
| Eras | 2026-07-28: no handshake; `_meta` protocol version and client capabilities on every request; `server/discover`. Also 2025-11-25 and 2025-06-18 with `initialize` (the buyer's pinned runtime speaks 2025-06-18). No session is minted; `Mcp-Session-Id` is ignored. |
| Headers | `MCP-Protocol-Version` must match `_meta`; `Mcp-Method` (every request) and `Mcp-Name` (tools/call, base64 sentinel decoded) must match the body; required in the 2026-07-28 era, checked whenever sent. Mismatch or missing: 400 `-32020`. Unknown version: 400 `-32022` naming the supported ones. Unknown method: 404 `-32601`. |
| Origin | Present and not the buyer site: 403. Production: exactly `BUYER_ORIGIN`; preview also `https://pr-<N>.<buyer host>`; local also loopback. No CORS headers. |
| HTTP | POST only (405, `Allow: POST`); `Content-Type: application/json` (415); `Accept` must allow JSON (406); body at most 16 KiB (413); one message per POST (no batches); notifications 202. |
| `_meta` | Must be an object, and its protocol version a string; otherwise 400 `-32602` (invalid params). |
| Rate limit | None in this Worker yet: the authority has no rate-limit store to reuse, and an in-isolate counter would not hold across isolates. To do before launch: a Cloudflare rate-limiting rule on `/mcp` `tools/call` (or the Workers rate-limit binding, a `wrangler.toml` change, Tier B), keyed by session. |
| Persona | `server/discover` and `tools/list` need none. `tools/call` reads the session cookie; without one it answers a tool error and reads nothing. ID reads (`requisition_id`, `mandate_id`) are scoped to the persona's org and demo run: another org's or run's IDs look unknown. The REST `GET` decision route is still scoped to the org only. |
| `check_purchase_authority` | `requisition_id`: the recorded decision. Otherwise `AuthorityService.dryRunPolicy`: the pre-check rules for the proposal in the caller's org and demo run, read-only, no Jev call (Jev can only raise). Unknown `merchant_id`: tool error. |
| `get_mandate`, `verify_receipt` | Behind read seams (`mcp/src/sources.ts`). Production has no mandate store and no signed receipt chain yet, so both answer a plain tool error saying so. With a chain wired, `verify_receipt` runs `@spendwrit/receipts` `verifyChain` against the pinned JWKS and kids. |

`tools/list` serves the contract schemas with every `$ref` inlined; the root `oneOf` of `check_purchase_authority` and `verify_receipt` is moved into the description and enforced by the server (several model providers refuse a root composition keyword). Argument validators are hand-written (no `new Function` on Workers) and a unit test checks them against ajv and the contract.

Every other route needs the persona session cookie `__Host-spendwrit_session` (HMAC, key in the Worker secret `SESSION_HMAC_KEY`; no key = every request is 401). Everything else in the OpenAPI is 404 until its day (below). No route sends CORS headers.

## Rules it keeps

- **Authz before replay.** Session, org and role checks run first; a replay answers only the actor (and org) that first used the key, anyone else gets 409.
- **Request ID = idempotency key.** Same key and body → the stored ack with `replayed: true`; nothing runs twice. Same key, different body or action → 409 `IDEMPOTENCY_KEY_REUSED`. Concurrent duplicates: one commits, the rest replay (the D1 primary key decides).
- **One transaction per step.** Each step commits in one D1 `batch`, so status never shows half a step.
- **Unknown outcomes.** A supplier that doesn't answer before `SUPPLIER_TIMEOUT_MS` is `outcome_unknown` and is never retried. If the round then lacks enough compliant quotes, the request ends `outcome_unknown` (next: requester); nothing is awarded on a partial round. An `outcome_unknown` round is never re-run, not even under a new request ID (409 with `OUTCOME_UNKNOWN`): the requester starts a new requisition.
- **Demo runs.** Spend history (split window) and budget use are scoped to the session's signed `run` claim (sandbox tenant, `default` if absent; migration 0002 `spend_records.demo_run`). `resetDemo` deactivates the caller's run only. The policy and its 14-day window are unchanged.
- **J3 per quote.** A J3 substitute or mismatch excludes that quote only; only the awarded quote's Jev verdicts reach the request decision, and excluded quotes' J3 codes are listed to explain them (WS10 S15).
- **Decision 15.** Pre-check runs on the cap ($6,000 → `NEEDS_OWNER`, no step-up). The award decides the final tier on the awarded total ($4,780.80 → `NEEDS_MANAGER`).
- **Jev can only raise.** `final = strictest(rules, Jev floors)`. Unavailable, timed out or malformed → at least `NEEDS_MANAGER` (`strict_owner`: `BLOCK`). Jev never sees the policy input; the policy input never sees free text.
- **Quotes.** ES256 compact JWS, header exactly `{alg: ES256, kid, typ}`, key only from that supplier's pinned set; payload checked against what was asked (IDs, supplier, lines, quantities, integer arithmetic, currency, expiry). `supplier_note` goes only to J5. One counter-offer per quote with a published volume rule (unit × (10000 − bp) / 10000, rounded down); a revision above the counter is refused and the original kept.

## Seams (and their TODOs)

| Seam | Today | Real one |
|---|---|---|
| `DecisionClient` (contracts) | `NoOpinionDecisionClient`: lowest floor, recorded as `skipped`, changes nothing; category falls back to `other` | WS9 client and `Strictest` combiner (Day 4–5) |
| `ReceiptLog` (`src/receipts.ts`) | `InMemoryReceiptLog`: unsigned hash chain per isolate | `@spendwrit/receipts` (WS3, PR #14): chain in D1, signed, exported |
| `SupplierClient` (`src/suppliers.ts`) | `FixtureSupplierClient` (preview and local only, refused in production): three synthetic suppliers signing real ES256 quotes with throwaway in-memory keys | HTTP client with RFC 9421 signatures (Web Bot Auth -01) and supplier JWKS (WS6, Day 5–6) |
| Vendor registry (`vendors` table) | Seeded synthetic rows | AgentFacts check and OFAC matcher (WS6, Day 5) |

Not today, by build-plan day: approval cards, durable wait (Durable Object alarm, spike S2), Slack and the inbox (Day 6); passkey step-up and solo mode (Day 11); closed mandate issue and the checkout call to `Payments.mintCard` (WS2/WS5, Day 6); QBO (WS8, Day 11). The API works with no MCP. `evaluateApproval` (SoD at the approval stage) is ready for the Day 6 approval route.

Decision 12 (`X-SpendWrit-Simulate: budget-spent`) belongs to `/llm/default`, which the buyer site's Pages Function serves (contracts `llm/default-endpoint.md`, producer WS7), so this Worker has no hook for it.

## Run

```sh
npm run test -w @spendwrit/authority          # unit: node:sqlite + Cedar WASM (Node build)
npm run test:workerd -w @spendwrit/authority  # workerd via Miniflare: real D1 + Cedar WASM module
npm run dev -w @spendwrit/authority           # wrangler dev --env preview --local (fixture suppliers)
```

`wrangler.toml` holds no secrets. `[env.preview]` is `spendwrit-authority-preview` with its own D1 database. The D1 `database_id`s are left out until the databases exist; migrations are in `migrations/`.
