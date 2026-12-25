# services/sim-acquirer (WS5: simulated acquiring)

Worker `spendwrit-sim-acquirer`. Sandbox only; the acquiring leg is **simulated** and all data is synthetic.

A supplier Worker (WS6) calls `POST /authorize` over its service binding with a contracts `authorize-request.json` body. The sim-acquirer creates a Stripe Issuing test-helper authorization (`POST /v1/test_helpers/issuing/authorizations`, `Stripe-Version` 2026-12-16.endive) for that card and amount, carrying the supplier's merchant data (name, network ID, city, country, and the Stripe category for its MCC) and the supplier's idempotency key. Stripe then asks the authority's real-time authorization webhook, which decides. The sim-acquirer decides nothing: it returns what Stripe answered.

| Answer | Meaning |
|---|---|
| 200 `{status: "approved" \| "declined", authorization_ref, simulated: true, synthetic: true}` | Stripe's result |
| 400 / 415 / 422 `{status: "error", detail}` | Request doesn't match the contract, or the MCC has no Stripe category |
| 502 `{status: "error", detail}` | Stripe failed or answered something unreadable (a live-mode object, another card) |
| 503 `{status: "error", detail}` | No usable key: it refuses unless `STRIPE_SIM_ACQUIRER_KEY` starts with `rk_test_` or `sk_test_` |

### Card network mode

`CARD_NETWORK_MODE` is required and has no default. A missing or unknown value refuses every request with 503. The mode is never switched because Stripe failed: a Stripe failure is a 502 error.

- **`"stripe"`**: the Stripe test helper above. Preview and local runs may use `SIM_ACQUIRER_MODE = "mock"`.
- **`"simulated"`**: the **Simulated card network** (`src/simulated.ts`). No Stripe call is made. The sim-acquirer builds a Stripe-shaped `issuing_authorization.request` event from the request (`iauth_SIMNET_…`, derived from the idempotency key and the charge) and signs it the way Stripe does (`Stripe-Signature`, HMAC-SHA256) with `SIM_NETWORK_WEBHOOK_SECRET`, never `STRIPE_WEBHOOK_SECRET`. It POSTs the event over the `AUTHORITY` service binding to the authority's `/api/stripe/issuing-authorization`, the same handler Stripe calls, so every mandate and webhook check runs unchanged. The authority's `{approved}` is the answer, and no answer within 2 s is a decline, as at Stripe. A 401 or 503 from the authority is a 502 error (mode or secret mismatch), not a decline. Answers add `card_network: "simulated"` and `card_network_label: "Simulated card network"`.
- **Retries.** An idempotency key is bound to the exact charge it first carried (SHA-256 of card, amount, currency, merchant and mandate). The same key with the same charge gets the stored answer, also while the first request is still in flight. The same key with a different charge is refused with 409 and decides nothing. A retry in a fresh isolate is declined, because the nonce is already used: never a second charge. Errors are not stored, so a retry after one is sent again.
- **Spending controls.** The authority's simulated issuer applies the card's category and country locks before the webhook's checks. Such a decline comes back as `declined` with `network_decline_reason: "spending_controls"` and has no webhook decision record.
- **Timeout.** If the authority answers after 2 s, the supplier has already heard `declined`, though the authority may still record an approval and use the nonce. Stripe behaves the same way. The authority's own deadline (1.5 s by default, at most 1.8 s) answers well inside the 2 s.
- **Production** refuses the public preview secret.

It trusts the caller's `merchant` and `mandate_id`: any bound supplier Worker holding a card ref could assert another supplier's `network_id`. That is acceptable for simulated acquiring; the authority's webhook still checks the merchant against the mandate.

The supplier kit reads `error` as unknown, never as approved. There is no response schema in contracts 1.0.0 yet (docs/CONTRACT_CHANGES.md P-WS5-3).

`wrangler.toml` holds no secrets and has no route or workers.dev URL. Production runs the Simulated card network explicitly (`CARD_NETWORK_MODE = "simulated"`, `AUTHORITY` bound to `spendwrit-authority`, `SIM_NETWORK_WEBHOOK_SECRET` a Worker secret from `targets.json` runtimeSecrets; `STRIPE_SIM_ACQUIRER_KEY` is still pushed and unused). `[env.preview]` runs it too (`CARD_NETWORK_MODE = "simulated"`, a fixed public preview-only `SIM_NETWORK_WEBHOOK_SECRET`, `AUTHORITY` bound to `spendwrit-authority-preview`). See `services/authority/README.md`.

```sh
npm run test -w @spendwrit/sim-acquirer   # unit tests, Stripe mocked
```
