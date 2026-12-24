# services/sim-acquirer (WS5: simulated acquiring)

Worker `spendwrit-sim-acquirer`. Sandbox only; the acquiring leg is **simulated** and all data is synthetic.

A supplier Worker (WS6) calls `POST /authorize` over its service binding with a contracts `authorize-request.json` body. The sim-acquirer creates a Stripe Issuing test-helper authorization (`POST /v1/test_helpers/issuing/authorizations`, `Stripe-Version` 2026-12-16.endive) for that card and amount, carrying the supplier's merchant data (name, network ID, city, country, and the Stripe category for its MCC) and the supplier's idempotency key. Stripe then asks the authority's real-time authorization webhook, which decides. The sim-acquirer decides nothing: it returns what Stripe answered.

| Answer | Meaning |
|---|---|
| 200 `{status: "approved" \| "declined", authorization_ref, simulated: true, synthetic: true}` | Stripe's result |
| 400 / 415 / 422 `{status: "error", detail}` | Request doesn't match the contract, or the MCC has no Stripe category |
| 502 `{status: "error", detail}` | Stripe failed or answered something unreadable (a live-mode object, another card) |
| 503 `{status: "error", detail}` | No usable key: it refuses unless `STRIPE_SIM_ACQUIRER_KEY` starts with `rk_test_` or `sk_test_` |

It trusts the caller's `merchant` and `mandate_id`: any bound supplier Worker holding a card ref could assert another supplier's `network_id`. That is acceptable for simulated acquiring; the authority's webhook still checks the merchant against the mandate.

The supplier kit reads `error` as unknown, never as approved. There is no response schema in contracts 1.0.0 yet (docs/CONTRACT_CHANGES.md P-WS5-3).

`wrangler.toml` holds no secrets and has no route or workers.dev URL. `[env.preview]` runs an in-memory mock with no key (`SIM_ACQUIRER_MODE = "mock"`, refused in production).

```sh
npm run test -w @spendwrit/sim-acquirer   # unit tests, Stripe mocked
```
