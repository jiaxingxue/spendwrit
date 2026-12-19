# SpendWrit contracts 1.0.0 — summary for approval

These are the shapes every workstream builds against from Day 1. After approval, any change waits for you. All sample data is synthetic.

## The contracts (producer → consumer, build plan §2.1)

| Contract | What it is | Producer → consumer |
|---|---|---|
| Authority OpenAPI (`openapi/authority.yaml`) | The `/api/*` endpoints: create requisition, request quotes, status, decision, approvals inbox and approve/deny (with passkey step-up), kill switch, receipts and chain export, JWKS | WS4 → WS7 (site actions, inbox) |
| Site actions (`site-actions/buyer-actions.json`) | The four actions for the buyer manifest's `actions` block: `create_requisition` and `request_quotes` (write), `get_request_status` and `get_decision` (read) | WS0 → WS7 |
| Policy input / outcome | Schema fields only in; outcome, reason codes and required approver out | WS4 → WS1 → WS4 |
| Reason-code catalogue | 81 codes: every policy rule, scenario, Jev decision, mandate failure and webhook decline | all |
| DecisionClient request/response | Jev J1, J2, J3, J5 required; J4, J6 optional; label, confidence, "unavailable" | WS4 ↔ WS9 |
| Signed quote request / signed quote | RFC 9421 (Web Bot Auth) request metadata; supplier's ES256 JWS quote | WS4 ↔ WS6 |
| Award, approval card | Deterministic award with reasons; card from signed fields only | WS4 → WS2, inbox, Slack |
| Closed mandate (`ap2.checkout_mandate`) | AP2 v0.2 claims plus ours: nonce, quote hash, policy-decision digest, approver signature reference; ≤ 30 minutes | WS2 → WS6, WS5 |
| Open mandate | Owner-signed SD-JWT with an OAuth RAR `authorization_details` object (weekly flour reorder), with a mapping to AP2 and Verifiable Intent | WS2 → WS4, WS5 |
| Checkout core + UCP/ACP bindings | One protocol-neutral session; UCP checkout, complete request and our payment handler `com.spendwrit.issuing_card` (card reference, never a card number) | WS4/WS6 → WS2 |
| Authorize request | Supplier → sim-acquirer: card reference, amount, merchant data, mandate ID | WS6 → WS5 |
| Webhook decision record | Approve or decline with reason; decline by default. An approve records the mandate, request, nonce, both merchant IDs and both amounts | WS5 → WS3 |
| Receipt record, chain export | Hash-chained, signed receipts; export the Verifier and MCP read | all → WS3 → Verifier, WS8 |
| MCP tools | `check_purchase_authority`, `get_mandate`, `verify_receipt`; read-only, stateless; `get_mandate` returns a summary and digest, never the usable mandate | WS8 |
| Scenario format, request status | What WS10's 30 scenarios look like (now with faults, budget state, supplier actions, chain-check and chat-reply expectations, counted authorizations; all optional); request states including `outcome_unknown` | WS10 → CI; WS4 → WS7 |
| `/llm/default` quota-out reply | Budget-spent answer: HTTP 200 ordinary assistant message with the exact add-your-key text, no error, no cost; test header `X-SpendWrit-Simulate: budget-spent` | WS7 → checker, WS10, WS11 |

## Key choices

- **Money in whole minor units** (cents for USD, yen for JPY) with the currency, never decimals. A table of currency exponents stops the "JPY × 100" mistake.
- **One decision ladder:** approve within limit < needs manager < needs owner < escalate for review < block. The final answer is the strictest of the rules and Jev; Jev can only make it stricter, and the schema now rejects any record where the final answer is below either.
- **ES256 only.** Every signature header is pinned to ES256. Verifiers never take the algorithm from the token and reject `jku`, `jwk`, `x5u`, `x5c` and `crit` headers.
- **Request ID = idempotency key.** The browser makes the ID, shows it in the confirm dialog, and sends it with the write. Every write returns a receipt ID tied to it. If a write times out, the site checks status and never sends it again.
- **Decline by default** at the card webhook: approve only if amount, merchant, mandate, nonce and kill switch all pass within 2 seconds. "Default applied" is true only for timeout and error declines.
- **Mandate limits the schemas can't check:** closed mandates last at most 30 minutes, and WS2 and WS6 both check `exp − iat ≤ 1800`. One nonce per mandate (the key-binding nonce repeats it; suppliers issue none). Open mandates are USD only and last at most 90 days.
- **Step-up can't be switched off by the browser.** Judge mode's demo authenticator is a server setting, and it is never accepted outside judge mode.
- **Receipts** link by hash and carry the checks run, a digest of exactly what was approved, the approver's signature, and the policy, model, runtime and contract versions.
- **F2 must-reject file:** 17 frozen cases. The schemas alone reject 8 (float amount, empty merchant, caller-supplied totals, look-alike merchant with a lookalike letter, two kinds of missing key binding, `alg: none`, HS256); WS2's mandates library must reject the other 9 (unbound checkout, replay, merchant with an extra character, JPY × 100, expired, lifetime over 30 minutes, wrong currency, line-item mismatch, key-binding nonce mismatch).

## Not confirmed upstream (marked `x-unverified` or noted)

UCP 2026-08-25 (tag `v2026-08-25`, commit `87dd4b1`) and AP2 v0.2 (tag `v0.2.0`, commit `b4587ac`) field names were checked against their repositories. Not confirmed: the Web Bot Auth `tag` value and `Signature-Agent` use; the SD-JWT `typ` value `dc+sd-jwt`; our reading that AP2's `checkout_jwt` is UCP's detached supplier signature re-attached to the checkout; the FIDO Verifiable Intent mapping; the RAR payment-mandate draft's exact shape; Stripe ID prefixes. ACP names come from the ACP repository's `spec/2026-04-17` folder on main (`7fdd78d`), not a tag.

## Checks the schemas can't express (owners must test them)

- WS3 Verifier and WS5 webhook: authorized amount equals `mandate_amount`, and observed `merchant.merchant_id` equals `expected_merchant_id`.
- WS2, WS4 and WS5: open-mandate lifetime is at most 90 days. WS2 adds a must-reject case for it with the mandates library.
- WS2 and WS6: closed-mandate `exp − iat` is at most 1800 s (F2-10).

## Your decisions

1. **Pre-check tier.** Pre-check runs on the $6,000 cap, so it says "needs owner" until the award ($4,780.80) settles it at "needs manager". Design §2.3 says the pre-check shows manager. Keep "provisional at pre-check, final at award"?
2. **Disguised split (J2)** goes to the owner (`NEEDS_OWNER`), not general review. **Budget exceeded** blocks; **payee change** is held for review. Agree?
3. **Lock file.** Adding this package needed a 9-line `package-lock.json` change (a root file), or `npm ci` fails.
4. **SpendWrit claims** sit inside the mandate under one `spendwrit` member, so they don't clash with AP2's own claims. Acceptable?
