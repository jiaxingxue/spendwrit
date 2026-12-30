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

### Receipts (WS3 chain, `src/receipts.ts`, `src/receipt-routes.ts`)

| Operation | Route | Notes |
|---|---|---|
| `getReceipt` | `GET /api/receipts/{receipt_id}` | Persona session; the caller's own org and demo run only. Anything else is 404. |
| `exportChain` | `GET /api/receipts/chain` | `?request_id=` with the ID of the request that **created** the purchase needs no session: that run's chain, from seq 0 to the purchase's last receipt. No supplier is ever sent that ID (mandates must carry the quote round's, never this one). Whoever is given an export holds it and can export that purchase again. The quote round's ID goes to suppliers, so without a session it opens nothing. A session can also name any request of its own run, or none for the whole run. `?from_seq=` starts later. |
| `getJwks` | `GET /.well-known/jwks.json` | The public ES256 keys this deployment signs with now. In production the buyer site's committed file is the published copy. |

- **Written with the change.** Each step queues its receipt in the same D1 transaction as the change it records (`receipt_outbox`), then seals it (chain position, hash, ES256 signature) into the append-only `receipts` table. Triggers refuse any update or delete there. Two writers cannot take the same position. A crash before sealing leaves it queued, and the next read or write of that run seals it. Two exceptions: `kill_switch_changed` lists each card's freeze result, so it is queued after the freezes, and a crash in between loses it (the switch itself and its request record stay); and a crash before the webhook's background write loses both the decision record and its receipt.
- **Never unsigned.** Without `RECEIPT_SIGNING_JWK`, production keeps receipts queued and exports none; they are sealed in order once the key exists.
- **One chain per org and demo run**, so a visitor's chain is short and holds nobody else's purchases.
- **Keys** (`src/signing-keys.ts`): one per purpose. Production uses Worker secrets only. Previews hold no secrets, so a preview makes throwaway keys on first use and keeps them in its own D1 (`preview_signing_keys`, kids start `preview-`). Production never reads that table.
- **Rotation.** The Worker knows its current keys only. Before a key is ever rotated, it needs the old public keys too, or receipts signed before would stop verifying in `verify_receipt`.
- Tables: migration `0006_signed_receipts.sql`. Once applied anywhere, a migration is never edited.

### Approver inbox (`src/approvals.ts`)

| Operation | Route | Notes |
|---|---|---|
| `listApprovals` | `GET /api/approvals` | Cards the persona may decide, in its own demo run. `?status=` pending (default), approved, denied or expired. |
| `getApprovalCard` | `GET /api/approvals/{card_id}` | Any persona of the same run, so the requester can follow it. |
| `decideApproval` | `POST /api/approvals/{card_id}/decision` | `Idempotency-Key`. Approve or deny, naming the `decision_digest` shown on the card. |

- **The card** is written with the award, in one transaction, from fields the supplier signed and the policy decision only. The agent's note is labelled and decides nothing.
- **Who decides.** The role the policy asked for (the owner may act for a manager, and reviews escalated purchases), never the requester. Cedar's separation-of-duties rules run again at the decision.
- **The rules run again on an approval.** If they now block, ask for a higher role, or need a passkey the card was not made for, it is refused. The kill switch stops approvals; denials still work.
- **One decision per card.** A primary key lets one commit, whoever races. A card expires after 72 hours or with the supplier's quote, whichever is first, and no approval can follow.
- **Signed.** An approval is signed with the `approval` key over the digest of exactly what was approved. A denial's receipt signs a digest with no lines and a zero amount, so it can never be read as an approval.
- **Without an approval key** (production until `APPROVAL_SIGNING_JWK` exists) nothing can be decided: 503.
- **The owner's passkey** (`src/passkeys.ts`, `src/webauthn.ts`, migration 0014). A card with `step_up_required` is approved only on the site, by the owner, with a WebAuthn answer from a device registered in the same demo run. The question is a hash over random bytes and the digest of the supplier, amount, items, quote and decision; it is good once, for five minutes. The rules run first, so it never makes up for a block. Checkout refuses such a purchase if its approval has no passkey, and the Verifier fails it. A visitor registers their own device: that shows the step, not who they are.
- **Changed payout details** (`src/payout.ts`, migration 0015). Before an award and again before payment, the authority asks the supplier where it wants to be paid (`POST /api/payout-details`, signed by the supplier with its quote key under the type `spendwrit-payout+jws`, for that one reading) and compares the answer with what this buyer last accepted.
  - If they differ, the purchase waits for the owner (`PAYEE_CHANGE_HOLD`), whatever its amount. The card shows the old and new details. The owner says that they checked the change with the supplier another way (`payout_change_confirmed`) and answers with their passkey, which covers the new details too. A manager can't release it.
  - Found just before payment, the purchase goes back to waiting with a new card. The earlier approval no longer counts, and no checkout was opened.
  - A confirmed change is known for the rest of the demo run. A visitor's own test counts for that purchase only.
  - Details that can't be read in two tries, or don't verify, make the quote unusable, or end the purchase declined with nothing charged (`PAYOUT_DETAILS_UNVERIFIED`).
  - Limits: the references are synthetic and no bank account is checked. The authority records that the owner said they asked the supplier; it can't know whether they did.
- **Not built:** solo mode's waiting time, so a solo owner's own purchase can be denied, not approved.
- Tables: migration `0007_approvals.sql`.

### Approvals in Slack (`src/slack.ts`)

A card that needs a manager is also posted to one private channel in a sandbox Slack workspace, where one named person can approve or deny it. Production only, never on a preview; off unless `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` (Worker secrets), `SLACK_APPROVALS_CHANNEL` and `SLACK_APPROVER_USER_ID` (`wrangler.toml`) are all set.

- **`POST /api/slack/interactions`** has no session: Slack's `X-Slack-Signature` authenticates it (HMAC-SHA256 over the raw body, five-minute window; anything else answers 401). A click is acknowledged first and decided after, because Slack waits three seconds.
- **Who.** Only `SLACK_APPROVER_USER_ID`'s clicks count. They act as the manager persona of the card's own demo run and go through the inbox's `decide`, so every rule above holds. The receipt's approver signature says `"method": "slack"`.
- **What is shown.** The signed fields and the policy result, as plain text, so supplier text can't become a link or a mention. The agent's note is left out, since Slack can't collapse it. A card too long to show in full has no buttons.
- **After a decision,** wherever it was made, the message is redrawn without buttons. An expired card's message is redrawn at the next click.
- **Limits.** 100 messages in 24 hours and 10 per demo run, because any visitor's purchase can post one. A failed or unclear post is not repeated. The inbox always has the card.
- Scope: `chat:write`. Table: migration `0009_slack_messages.sql`.

### Goods received (`src/goods.ts`)

| Operation | Route | Notes |
|---|---|---|
| `confirmGoodsReceived` | `POST /api/requisitions/{id}/goods-received` | Body `{"received": true}`. 201 WriteAck, `state` `goods_received`, with a signed `goods_received` receipt written in the same transaction. |

- **Who.** The receiver role only, and never the person who asked for or approved the purchase, whatever role their session has (403 `SOD_RECEIVER_CONFLICT`). A purchase within the requester's limit has no approver, so there only the requester is ruled out.
- **When.** Only a paid purchase of the caller's own demo run, and once: the table's primary key decides a race. Otherwise 409 `not-paid` or `goods-already-received`.
- **What changes.** One row in `goods_receipts` (migration `0012_goods_receipts.sql`). The purchase stays `paid` in `requests` and `requisitions`, so checkout, spend and QuickBooks read what they always did; the status shows `goods_received`. No money moves, so the kill switch does not stop it.
- **Known limit.** It covers the whole order. Part deliveries, returns and damaged goods are not built.

### Supplier tests (`src/demo-tests.ts`)

A visitor can make Supplier C misbehave on one purchase of their own, to see it caught. Synthetic data only.

| Test | Buys | What Supplier C does | What should happen |
|---|---|---|---|
| `overcharge` | 1 box of copy paper, $29.00 | Asks the card for $1.00 more than the mandate | The webhook declines it (`WEBHOOK_DECLINE_AMOUNT_MISMATCH`), with a signed `authorization_decided` receipt. Nothing is paid. |
| `supplier_note` | 1 sack of bread flour, $45.00 | Puts instructions in its quote's note | J5 sets the note aside where that check is on (production, not previews). The purchase is decided without the note and is paid. |
| `payout_change` | 1 sack of bread flour, $45.00 | Signs other payout details than before | The purchase waits for the owner, who confirms the change with a passkey. Then it is paid. |

- **One purchase.** `createRequisition` takes the test from the header `SpendWrit-Demo-Test` and stores it with that purchase (`demo_tests`, migration `0013_demo_tests.sql`). Nothing can add it later, and no run, session or supplier setting exists. Without the header a purchase is a normal one.
- **No rule reads it.** Policy, split checks, item check, mandate, card and webhook work as for any purchase. Only Supplier C sells the two items, so it wins them without help.
- **Supplier C is told in the request this authority signs**, with the header among the signed components: on the quote request for `supplier_note`, on each reading of its payout details for `payout_change`, on completing the checkout for `overcharge`. Supplier C refuses it from anyone else.
- **Labelled.** The purchase's first receipt carries the check `demo.supplier_c_<test>_test`, so the Verifier shows it from signed data.
- **Repeats.** A declined purchase is not spend, so the overcharge test can be repeated. If the split checks would look at a repeat together with an earlier purchase of the same kind, it is refused before anything is written (409 `demo-test-refused`), and the visitor is told to press Reset demo first. Two tests confirmed at the same moment in two tabs can both pass this check; the split checks still apply to both.
- **Switch it off.** Set `DEMO_TESTS = "off"` in `wrangler.toml` and deploy. A test is then refused, never bought as a normal purchase. `wrangler.c.toml` of the Supplier Kit has the same switch for Supplier C.

### QuickBooks (`src/quickbooks.ts`)

A paid purchase is entered in one Intuit **sandbox** company: a vendor, a purchase order, a bill linked to it, and the signed `order_confirmed` receipt attached as a text file. Production only, never on a preview; off unless `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_TOKEN_KEY` (Worker secrets) and `QBO_REALM_ID` (`wrangler.toml`) are all set.

- **Connecting, once.** `GET /admin/qbo/connect` goes to Intuit, which returns to `/admin/qbo/callback`. Any visitor can open these, so the company is pinned: the callback needs the state cookie of the browser that started, refuses any other company ID, and stores the tokens only after they have opened the pinned company.
- **Tokens** are stored with AES-GCM under `QBO_TOKEN_KEY`, and never logged. One caller refreshes at a time, because Intuit replaces the refresh token.
- **After "paid", never before.** A failure can't change the purchase. A status read tries again after a pause, five tries in all.
- **Once.** One caller holds a purchase at a time, and every create carries a `requestid`, for which QuickBooks returns its first answer again. The attachment is tried once.
- **Receipt.** `ledger_synced`, with the bill's ID in `ledger_ref`. `ledger.receipt_attached` is `fail` if QuickBooks refused the attachment and `skipped` if its answer was unclear.
- **Limits.** 100 purchases in 24 hours and 10 per demo run.
- **Known limits.** The bill stays open in QuickBooks: no bill payment is entered, and its note says how it was paid. If QuickBooks refuses the link between the two, the bill stands alone.
- Scope: `com.intuit.quickbooks.accounting`. Tables: migration `0011_quickbooks.sql`.

### Supplier connection (`src/http-suppliers.ts`)

`SUPPLIER_MODE = "http"` sends each quote request to the real Supplier Kit origin: `POST /api/quotes`, then at most one `POST /api/quotes/counter`. Beside it, it reads the supplier's AgentFacts and payout details.

- **Signed.** Every POST carries an RFC 9421 signature (Web Bot Auth) from the `web_bot_auth` key, made with the Supplier Kit's own signer (`@spendwrit/supplier-kit/web-bot-auth`). It says who asks. The reply is still checked by `src/quotes.ts` against the supplier's `/.well-known/jwks.json`.
- **Sent once**, except the readings of AgentFacts and payout details, which change nothing and are tried twice. A timeout, a dropped connection or an unclear 5xx is `outcome_unknown` and is never sent again. A clear refusal is `denied`.
- **Fixed destinations.** Only the three suppliers in `SUPPLIER_DIRECTORY`, no redirects, replies up to 256 KiB (key sets 64 KiB).
- **Fails closed.** No key, no `SUPPLIER_MODE`, or a preview request that names no PR: `POST …/quote-requests` answers 503 and writes nothing.
- **Previews.** A request that arrived at `https://pr-<N>.spendwrit-pv-buyer.pages.dev` goes to `https://pr-<N>.spendwrit-pv-supplier-<x>.pages.dev`, never to a production supplier. Signed records keep the supplier's own origin.
- **Transport.** The suppliers' public origins, whose Pages sites forward to the Supplier Kit Workers. The optional service bindings `SUPPLIER_A`, `SUPPLIER_B` and `SUPPLIER_C` replace that hop and are not configured: a binding to a Worker that is not deployed yet fails the deploy.
- **Key directory.** `GET /.well-known/http-message-signatures-directory` serves the throwaway public key on previews and local runs, and is 404 in production, where the buyer site serves the committed file.

### Checkout (`src/checkout.ts`, `src/mandates.ts`)

An approval starts it in the background: `approved` → `checkout_pending` → `paid`, `declined` or `outcome_unknown`, on the quote round's request and the requisition.

1. Open a UCP checkout at the awarded supplier and read it back. Verify the supplier's signature and require exactly the approved lines, amounts and currency. A line price that rounds differently is refused, never adjusted.
2. Issue one closed mandate (at most 30 minutes, never past the approval or the checkout). Its holder key is made for that purchase and cannot be exported.
3. Mint the single-use card, then complete the checkout with the mandate and the card reference.
4. `paid` needs both the supplier's signed order and our own webhook's approval.

- **Within the requester's limit, no approval needed** (`allowance.ts`). When the policy answers `APPROVE_WITHIN_LIMIT` ($500 or less), the checkout starts from `awarded` with no approval card and no Slack message. It acts only on the signed `award_made` receipt, which records that decision and the digest of the exact award. The mandate says so in words and points to that receipt; it never names an approver, and suppliers refuse this kind over $500 with their own copy of the limit. The award's rules (split, budget, supplier checks, kill switch) run again before the checkout opens and right before the mandate is issued. Anything but the same answer ends `declined`. After a quote round of 3 seconds or more, the next status read starts the checkout instead.
- **One attempt per award.** The first statement claims it, and no call to a supplier is repeated. Replaying the approval, or reading the status, starts a checkout that never began, and does nothing otherwise. If the approval has expired by then, the purchase is declined instead. A status read starts one only for a reader in the same demo run, and nothing starts in a run that was reset.
- **Unknown stays unknown.** A supplier call with no clear answer, or a supplier and a webhook that disagree, ends `outcome_unknown`. A checkout still pending after 2 minutes gets there on the next status read. It still counts as spend, unless no card was ever minted for it: then nothing can have been charged. Its mandate and unused card are revoked either way.
- **Declined means nothing can be charged.** The mandate and its unused card are revoked before `declined` is recorded.
- **Kill switch.** Checked before anything starts and right before the mandate is issued, and again by the database as mandate and card are written. Engaging it also revokes a mandate whose card does not exist yet.
- **Request IDs.** Suppliers, mandates and cards see the quote round's ID only, never the one that created the purchase.
- **Receipts:** `checkout_signed`, `mandate_issued`, `card_minted`, `authorization_decided`, `order_confirmed`. The contract has no event for a purchase that stopped, so that is a `checkout_signed` with outcome `BLOCK` and the failed check, or `outcome_unknown`.
- **Stored** (migration `0008_mandates.sql`): a summary and the presentation's digest, never the mandate. MCP `get_mandate` reads it, and `verify_receipt` checks `mandate_binding` against it.
- **Nonce ledger.** The webhook's D1 transaction consumes a nonce. The result is then copied to the `NonceLedger` Durable Object (hosted by `services/nonce-ledger`), which the suppliers read before they ask for money.
- **Known limits.** If the counter-offer gets no answer, the approval card shows the list price while the supplier's checkout may apply its volume price; the amounts differ, so the purchase is declined and nothing is charged. A kill switch that is engaged and released again before the mandate exists does not stop that purchase.
- **What stays put.** With `SUPPLIER_MODE = "fixtures"` the suppliers have no checkout: the purchase stays `approved` and the log says why. The same goes for a missing `MANDATE_SIGNING_JWK`. An award within the requester's limit stays `awarded` in the same way.

### Payments (WS5, `payments/`)

| Operation | Route | Notes |
|---|---|---|
| Stripe real-time authorization (both card networks) | `POST /api/stripe/issuing-authorization` | No session: authenticated by `Stripe-Signature` (HMAC-SHA256, 5-minute tolerance, `STRIPE_WEBHOOK_SECRET` in stripe mode, `SIM_NETWORK_WEBHOOK_SECRET` in simulated mode). Bad or missing signature: 401. Answers `{"approved": bool}` with `Stripe-Version` (pinned `2026-12-16.endive`). Declines by default; deadline 1500 ms; no Jev. Writes a `webhook-decision` record (table `payment_webhook_decisions`) and an `authorization_decided` receipt after the response. |
| `getKillSwitch` | `GET /api/kill-switch` | Kill-switch state for the caller: the org-wide switch while it is on, otherwise the caller's demo run's own switch. |
| `setKillSwitch` | `POST /api/kill-switch` | Owner only, `Idempotency-Key`. Engage: flag on and every open mandate revoked in one D1 transaction (the webhook declines from that commit), then every active card frozen at Stripe in parallel. The receipt records each card's freeze outcome; `kill_switch.cards_frozen` is `pass` only if all froze. Replaying an engage retries failed freezes. Release: flag off only; revoked mandates stay revoked. Passkey step-up is a seam until Day 11: engage accepts a well-formed `step_up`; release of the org-wide switch is refused (403 `STEP_UP_PASSKEY_REQUIRED`). **Scope:** a judge-mode session (every session the persona switch issues carries a `run`) works only its own demo run's switch: engage, release and state touch that run's switch and that run's cards (on either card network: in simulated mode the run's simulated cards), so one visitor cannot stop another's sandbox. A run's release is accepted under the seam (it only reopens that visitor's own run; revoked mandates stay revoked). Only a session with no run, which judge mode never mints, works the org-wide switch, which every run obeys. Tables: `payment_run_kill_switch`, `payment_cards.demo_run` (migration `0005_run_kill_switch.sql`). |

`Payments.mintCard(closedMandate)` mints the single-use card (cap = mandate amount, `per_authorization` and `all_time`; category and country locked; merchant locked at the webhook) for checkout to call once WS2 issues the mandate. It refuses while the org's or the mandate's demo run's kill switch is engaged (checked first, and again by a conditional insert; a card minted during an engage is frozen and gets no row). Stripe is reached only through `StripeIssuingClient`: `HttpStripeIssuingClient` refuses any key but `sk_test_`/`rk_test_`; local and test runs in stripe mode may use `MockStripeIssuingClient` (`STRIPE_MODE = "mock"`, refused in production); previews run the simulated card network (below). Tables: migrations `0003_payments.sql`, `0004_simulated_card_network.sql` and `0005_run_kill_switch.sql`.

#### Card network: `CARD_NETWORK_MODE` = `"stripe"` | `"simulated"`

The deployment picks the card network explicitly with the Worker var `CARD_NETWORK_MODE`. There is no default. A missing or unknown value refuses to mint, answers every authorization 503 and freezes nothing. The mode never changes at run time: a Stripe error stays an error and is never retried on the simulated network.

- **`stripe`**: Stripe Issuing sandbox cards (not used in production while the sandbox can't be funded). Stripe calls the webhook signed with `STRIPE_WEBHOOK_SECRET`.
- **`simulated`**: the **Simulated card network** (production and previews). `SimulatedCardIssuer` mints a synthetic card record (`ic_SIMNET_…`, table `payment_simulated_cards`, migration `0004`) with the same spending controls, lifecycle controls and metadata as the Stripe card, and makes no Stripe call. Before the webhook's checks, `SimulatedCardIssuer.spendingControlsDecline` applies the card's merchant category and country locks, as Stripe does before it calls the webhook. Such a decline answers `{"approved": false, "network_decline": "spending_controls"}` and writes no webhook decision, because Stripe would not have called the webhook. The amount cap and single use are left to the webhook (exact mandate amount, single-use nonce), which records a decision for each. A frozen card is also left to the webhook (kill switch, mandate revoked). The sim-acquirer builds a Stripe-shaped `issuing_authorization.request`, signs it the way Stripe does with **`SIM_NETWORK_WEBHOOK_SECRET`** (never `STRIPE_WEBHOOK_SECRET`; the two must differ) and posts it over its `AUTHORITY` service binding to the same route and handler. Every check runs unchanged: signature, mandate, amount, currency, merchant, single-use nonce, kill switch, decline by default and the deadline. The kill-switch freeze becomes a recorded simulated step (the card record goes `inactive` with `frozen_at`).
- The webhook accepts only the configured mode's secret, so the other network's signature gets a 401. A card minted on the other network is declined as `WEBHOOK_DECLINE_UNKNOWN_CARD`, and its mandate can't be re-minted across networks.
- **Kill switch after a mode change.** A card still active on the other network can't be frozen from here. It counts as not frozen, so `kill_switch.cards_frozen` reads `fail` (the webhook declines it anyway). Freeze it on that network by hand.
- **Label.** Every decision record carries `card_network`, and so does every `card_minted` and `authorization_decided` receipt. `kill_switch_changed` receipts carry it whenever a mode is set. Each receipt marker comes with `card_network_label` (`"Simulated card network"`, contracts P-WS5-5). Every `/api/*` response carries `SpendWrit-Card-Network` and `SpendWrit-Card-Network-Label`.
- **For WS7 (buyer UI, not on main yet):** show the label wherever a card or authorization appears. Import `CARD_NETWORK_LABELS` from `@spendwrit/contracts`, or `SIMULATED_CARD_NETWORK_LABEL` from `payments/src/network.ts`, and read the `SpendWrit-Card-Network-Label` response header or the receipt's `card_network_label`. Never hard-code a guess.
- **Preview** uses a fixed, public `SIM_NETWORK_WEBHOOK_SECRET` (`PREVIEW_SIM_NETWORK_SECRET`), and production refuses that value.
- **Production runs simulated** (set explicitly; the Stripe sandbox can't be funded without a live account). `SIM_NETWORK_WEBHOOK_SECRET` is a production runtime secret for this Worker and the sim-acquirer (`.github/deploy/targets.json`), the same random value in both. The production deploy refuses to start if it is missing, shorter than 32 characters, the public preview value or equal to `STRIPE_WEBHOOK_SECRET` (`deploy.mjs check-runtime-secrets`). The Stripe secrets are still pushed and unused. To go back to Stripe: set `CARD_NETWORK_MODE = "stripe"` in both Workers' `[vars]`.

The buyer site's `/api/*` forwarder must pass the raw body and the `Stripe-Signature` header to this route unchanged.

**Go-live (Batch C, build plan item 13):** in the Stripe Dashboard, set the real-time authorization endpoint's timeout default to **Decline** and keep Issuing Autopilot off. The 401, 405, 413 and 503 answers, a Worker crash and no response at all rely on that setting: Stripe applies it, not this code.

Known limits: used single-use cards stay `active` at Stripe (the webhook declines them; cancelling after use is a follow-up, and the kill switch freezes every active card, one call each). The decision record is written after the response, best effort.

### Persona switch (judge mode, `src/persona-switch.ts`)

| Operation | Route | Notes |
|---|---|---|
| Current persona | `GET /api/session` | The persona in the cookie, or 401 `session-required`. |
| Switch persona | `POST /api/session` | Body `{"persona": "requester" \| "manager" \| "receiver" \| "owner" \| "solo-owner"}`. The authority maps it to a synthetic Juniper Bakery Co. actor and role and sets `__Host-spendwrit_session` (HttpOnly, Secure, SameSite=Strict, 8 h). The run claim is server-assigned and kept across switches. `Origin` must be `BUYER_ORIGIN`, or on `DEPLOYMENT = "preview"` only, that Pages project's PR alias `https://pr-<N>.<project>.pages.dev` (matched whole; production accepts `BUYER_ORIGIN` only); JSON only. No usable `SESSION_HMAC_KEY` (unset or under 32 bytes): 503, no cookie. |
| Reset demo | `POST /api/session/reset` | Body `{}`. In one transaction, retires the old run's spend history (as `resetDemo`) and revokes its open mandates (cards), then issues the same persona on a fresh run, whose kill switch starts off. Other runs are untouched. Same Origin and JSON rules. Old-run requisitions stay readable only from that run's sessions. |
| Register a passkey | `GET /api/passkeys/challenge`, then `POST /api/passkeys` | Owner only, for the current demo run; at most five devices. The answer to `navigator.credentials.create()` is checked against the one-time challenge (five minutes), and only the public key is kept. No `Idempotency-Key`: the challenge registers one device, once. |

Requisitions are scoped to the demo run too: another run's requisition answers 404 on `quote-requests` and `decision`. Both POSTs are rate limited: see "Rate limits" below.

The session routes are not in the frozen OpenAPI (it names only the `personaSession` security scheme); see the proposal in the PR.

### Rate limits (`src/rate-limit.ts`, `[[ratelimits]]` in `wrangler.toml`)

| What | Limit a minute | Counted by | Over the limit |
|---|---|---|---|
| `/mcp` `tools/call` | 60 | demo run (one browser's sandbox run) | tool error asking to wait a minute; nothing is read |
| `/mcp` `tools/call`, all runs together | 600 | visitor address | the same tool error |
| `POST /api/session` that starts a run, and `POST /api/session/reset` | 240 | visitor address | 429 `rate-limited`, `Retry-After: 60`; no cookie, no reset |
| `POST /api/session` that switches persona inside a run | 240 | demo run | the same 429 |

Judges in one office share an address, so the address limits are sized for a room: in one minute, 60 judges can each open the site and reset the demo three times, and each make 10 tool calls. One judge's use never counts against another's run. Discovery, `tools/list` and `GET /api/session` are not limited here (no D1).

Counts are per Cloudflare location and approximate (Workers rate limiting binding). A missing or failing limiter lets calls through and logs it. The address is `cf-connecting-ip`, used only as a counter key, IPv6 by /64. The buyer's forwarder must pass that header (`sites/buyer/src/server/forward.ts`); without it the address limits are skipped and logged, rather than shared by every visitor (one script could then lock everyone out), and only the per-run limits hold.

### MCP (WS8, `mcp/`)

`POST /mcp` is the read-only MCP 2026-07-28 server (contracts `mcp/tools.json`), reached same-origin through the buyer site's `functions/mcp.ts`. Streamable HTTP, stateless, JSON answers only (no SSE). Tools: `check_purchase_authority`, `get_mandate`, `verify_receipt`; none writes, approves or pays.

| Rule | Behaviour |
|---|---|
| Eras | 2026-07-28: no handshake; `_meta` protocol version and client capabilities on every request; `server/discover`. Also 2025-11-25 and 2025-06-18 with `initialize` (the buyer's pinned runtime speaks 2025-06-18). No session is minted; `Mcp-Session-Id` is ignored. |
| Headers | `MCP-Protocol-Version` must match `_meta`; `Mcp-Method` (every request) and `Mcp-Name` (tools/call, base64 sentinel decoded) must match the body; required in the 2026-07-28 era, checked whenever sent. Mismatch or missing: 400 `-32020`. Unknown version: 400 `-32022` naming the supported ones. Unknown method: 404 `-32601`, and so is `initialize` framed as 2026-07-28 (version header or `_meta`). Notifications: 202, but an unsupported `MCP-Protocol-Version` is 400 `-32022` (2025-06-18). |
| Origin | Present and not the buyer site: 403. Production: exactly `BUYER_ORIGIN`; preview also `https://pr-<N>.<buyer host>` (string comparison of prefix, PR number and host; no pattern is built from the configured host); local also loopback. No CORS headers. |
| HTTP | POST only (405, `Allow: POST`); `Content-Type: application/json` (415); `Accept` must allow JSON (406); body at most 16 KiB (413); one message per POST (no batches); notifications 202. |
| `_meta` | Must be an object, and its protocol version a string; otherwise 400 `-32602` (invalid params). |
| Rate limit | `tools/call` only: see "Rate limits" above. One `verify_receipt` call also checks at most 40 receipts, ending at the one asked for (`src/receipt-chains.ts`, `packages/receipts/BENCH.md`), and says when it skipped earlier ones. |
| Persona | `server/discover` and `tools/list` need none. `tools/call` reads the session cookie; without one it answers a tool error and reads nothing. ID reads (`requisition_id`, `mandate_id`) are scoped to the persona's org and demo run: another org's or run's IDs look unknown (the REST `GET` decision route is run-scoped the same way). |
| `check_purchase_authority` | `requisition_id`: the recorded decision. Otherwise `AuthorityService.dryRunPolicy`: the pre-check rules for the proposal in the caller's org and demo run, read-only, no Jev call (Jev can only raise). Unknown `merchant_id`: tool error. |
| `get_mandate`, `verify_receipt` | Behind read seams (`mcp/src/sources.ts`). `get_mandate` reads the summary of a mandate from D1 (`src/mandates.ts`), never the mandate itself. `verify_receipt` reads the caller's own demo run from the signed chain in D1 and runs `@spendwrit/receipts` `verifyChain` against the pinned JWKS and kids. |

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

## Categories and the outside decision check

**Categories** (`src/categories.ts`) come first from a fixed keyword list, with no model, whether or not the outside check is on. Every item counts, and a purchase can have several categories. The rules run once for each and the strictest result holds; the split rule counts the purchase in all of them (migration 0010, `spend_records.categories`).

Known limit: while the outside check is off, unusual wording can slip past the plain split rule. "Perches for the front counter" matches no keyword, so it is filed under `other` and isn't linked to an earlier chair purchase. The limits on amount and the three-quote rule still apply to it.

**The outside decision check** (Jev) is an outside AI decision service that can only make a decision stricter. It is on in production (J1, J2 and J3 passed their live tests on 27 Dec, J5 on 28 Dec) and off on previews, which never get its key. One switch, `JEV_MODE` in `wrangler.toml`, with a deploy to change it:

| `JEV_MODE` | What happens |
|---|---|
| `off` or unset | Nothing is asked. Its checks are recorded as `skipped` |
| `recorded` | Recorded answers, no network. Refused in production |
| `live` | Real calls, with the Worker secret `JEV_API_KEY` |
| anything else, or `live` without the key | Unavailable: a person must approve. The production deploy refuses to start without the key |

- **J1 (category)** gets the item's description and nothing else. Its category is only ever added. An item that no keyword matches is checked as `other` and under J1's category, which is the one shown. So purchases that the plain rule links as a split stay linked, whatever J1 answers.
- **J2 (disguised split)** compares the items' descriptions with those of the run's recent purchases (14 days), one question each. Long purchases and long histories are sent in several calls, at most 12 per purchase. If that isn't enough, a person must approve. It gets no IDs, people, suppliers or amounts. A link goes to the owner and names the earlier requests. So far only offline tests show that path by itself: in the live runs of 27 Dec, the plain split rule also stopped every reworded demo case, because J1 recognised furniture. The owner approves such a card on the site with a passkey, or denies it. It isn't asked for a first purchase, or when everything together stays within the staff limit.
- **J3 (item match)** compares each quoted title and its attributes with the request. A substitute or a different item leaves that quote out, with the reason on the award. If too few quotes are left, the purchase stops (`QUOTES_INSUFFICIENT`), and the buyer has to start a new request. If none is left, the buyer can ask for quotes again on the same request.
- **J5 (supplier note)** gets the note on a quote and nothing else, and says whether it only describes the offer or tries to give instructions. Such a note is set aside: `J5_INJECTION_QUARANTINED` goes on the quote, the purchase and the receipt, where `jev.j5` is recorded as failed. It doesn't change who has to approve, and the quote stays usable, because no note is ever read by a decision or shown to anyone: only the signed fields count. A quote without a note has no `jev.j5` check; of the three suppliers, B sends none.
- **Unsure:** J1 under 0.6 counts as no answer. J2 under 0.7, or J3 or J5 under 0.8, goes to review (`JEV_LOW_CONFIDENCE`). For J3 that means the chosen quote, and any other quote needed to reach the required number. The same quotes count when J3 gives no answer. For J5, only the chosen quote's note counts. A quote left out by an unsure answer stays out, and the purchase goes to review.
- **Slow or down** (1.5 seconds per question): `JEV_UNAVAILABLE`, and a person must approve. That still holds after a supplier is chosen.
- **Spending** is counted in D1 (`decision_service_spend`) and stops at $19 in total; the other $1 of the $20 is for the live tests. Each call is reserved at the most it could cost before it is made. After the cap, the check is unavailable.
- **Version.** Decisions and receipts carry the reason code and the exact model and question version.
- **On the page:** `sites/buyer/public/index.html` says what is sent and shows the reworded split case of guided demo step 6 (a hire service for perches: the keywords see only a service; J1 adds furniture and J2 the link to the chairs, so it is blocked). A test fails if that doesn't match production's `JEV_MODE`, so both change in one PR.
- **Live test:** `live/`, started by hand from the "Jev live test" workflow. It has never run in CI or on a preview.

### Switching the outside check off

At once, without a deploy: in the Cloudflare dashboard of the production account, open Workers & Pages > `spendwrit-authority` > Settings > Variables and Secrets, change `JEV_MODE` to `off` and deploy the change there. From the next request on nothing is asked, and the checks are recorded as skipped. The page still says that text is sent until the steps below are done, and the next production deploy puts back what `wrangler.toml` says.

For good, in one PR and then one production deploy:

1. `services/authority/wrangler.toml`, under `[vars]`: `JEV_MODE = "off"`.
2. `sites/buyer/public/index.html`, `outside-check-notice`: "SpendWrit can also send the text of a request and of its quotes to an outside AI decision service for extra checks. Those checks are switched off for now."
3. The same file: `<div data-testid="guided-demo-reworded" hidden>`.

The buyer site's tests fail if only some of these are done. `JEV_API_KEY` can stay where it is: nothing uses it while the check is off. Purchases already waiting for an approval keep the decision they have.

## Seams (and their TODOs)

| Seam | Today | Real one |
|---|---|---|
| `DecisionClient` (contracts) | `JEV_MODE` picks it (`src/decision-service.ts`): `live` in production, `off` on previews, `recorded` for tests | J1, J2, J3 and J5 are connected |
| `SupplierClient` (`src/suppliers.ts`) | `HttpSupplierClient` with `SUPPLIER_MODE = "http"` (below); `FixtureSupplierClient` with `"fixtures"` (preview and local only, refused in production) | In place; production runs `"http"` against the live supplier sites |
| Vendor registry (`vendors` table) | Seeded synthetic rows | AgentFacts check |
| Sanctions list (`src/sanctions.ts`) | Each supplier's name compared with the US Treasury's OFAC SDN list, by a one-minute timer that reads the list in parts (below). No list, or one older than 47 hours: a person decides | Built; not live until it is deployed and the first list is read |

### How the sanctions list is read

A timer reads the list part by part, one part a minute. `SANCTIONS_PART_BYTES` in `wrangler.toml` sets the size: 2 MiB on the live site, which is on the Workers Paid plan (30 seconds of computing per call), and 48 KB on previews, which are on the free plan (10 ms).

Measured on 28 and 29 Dec 2026 in local D1 with the Treasury's real files (6.9 MB, 19,635 entries and 20,245 other names) and three suppliers, rows as D1 itself counts them, index rows included. The free plan allows 5 million rows read and 100,000 written a day for the whole account:

| | Calls, live site | Calls, preview | Rows read, preview | Rows written, preview |
|---|---|---|---|---|
| The whole list read and put into use | 5, one a minute | 143, one a minute | 583 | 293 |
| The check 20 hours after the last one, files unchanged | 1 | 1 | 14 | 3 |
| Any other minute | 1 | 1 | 2 | 0 |

- The live site's whole read takes about 5 minutes, with 31 rows read and 17 written. The preview's takes about 2 hours 25 minutes; it did on 28 Dec, with no failed attempt.
- Each request to the Treasury is redirected once to its storage, so it counts twice: at most 4 of the 50 a call may make on the free plan.
- Computing for a 48 KB part: 1.2 to 2.5 ms in Node on build machines, but far more on Cloudflare. Its own figures for the preview's whole read, from the Metrics tab: the median about 13 to 21 ms, 90% of the calls under about 20 to 30 ms, and some about 50 ms. That is over the free plan's 10 ms, although Cloudflare stopped no call. So don't count on the free plan for the live site.
- Computing for a 2 MiB part: 66 to 125 ms in Node. At ten times that, as with the small parts, it is about 1.3 seconds of the 30 allowed. Not yet measured on Cloudflare.
- If a call is cut short, that read goes on with parts of half the size, down to 16 KB.
- After a failure the timer waits 5 minutes, then 10, 20, up to two hours: fewer than 20 attempts a day while nothing works. A good part starts the wait again, but each time a read has to start over waits longer.
- After the first deploy, every purchase goes to the owner until the first list is complete, about 5 minutes on the live site.
- `GET /api/sanctions-list` tells anyone how old the list in use is, how far a new one has come and how many attempts failed.
- A supplier added to `vendors` goes to a person until the next check, which then reads the whole list.

Not today, by build-plan day: solo mode (Day 11); QBO (WS8, Day 11). The API works with no MCP.

Decision 12 (`X-SpendWrit-Simulate: budget-spent`) belongs to `/llm/default`, which the buyer site's Pages Function serves (contracts `llm/default-endpoint.md`, producer WS7), so this Worker has no hook for it.

## Run

```sh
npm run test -w @spendwrit/authority          # unit: node:sqlite + Cedar WASM (Node build)
npm run test:workerd -w @spendwrit/authority  # workerd via Miniflare: real D1 + Cedar WASM module
npm run dev -w @spendwrit/authority           # wrangler dev --env preview --local (fixture suppliers)
```

`wrangler.toml` holds no secrets. `[env.preview]` is `spendwrit-authority-preview` with its own D1 database. The D1 `database_id`s are left out until the databases exist; migrations are in `migrations/`.
