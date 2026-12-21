# Supplier Kit (WS6)

One Cloudflare Worker, three configurations: `wrangler.a.toml`, `wrangler.b.toml` and `wrangler.c.toml` (Workers `spendwrit-supplier-kit-a`, `-b` and `-c`). It serves:

- a synthetic catalogue and price rules
- ES256-signed quotes
- a UCP 2026-08-25 checkout server with the AP2 Mandates extension
- Supplier C's misbehaving test mode

**All data is synthetic.** The suppliers, catalogues, prices, merchant data and payout references are fictional, and no real money moves. The acquiring leg is simulated.

## The three suppliers

| Config | Supplier | Catalogue | Volume rule |
|---|---|---|---|
| `a` | `spendwrit-supplier-a`, office furniture | ErgoLine 220 chair (24900), desk, filing cabinet | 4% at 20 units |
| `b` | `spendwrit-supplier-b`, IT equipment | ProSeat 9 chair (26200), laptop, monitor | none |
| `c` | `spendwrit-supplier-c`, general supplies | ergonomic chair (27100), stacking chair, bread flour, paper | 2% at 50 units |

Amounts are integer minor units (USD cents). Suppliers A and B reproduce the contracts' golden quotes exactly.

## Routes

| Route | What it does |
|---|---|
| `GET /.well-known/ucp` | UCP business profile. Lists REST checkout, `dev.ucp.common.payment.ap2_mandate`, the `com.spendwrit.issuing_card` handler and the signing key. |
| `GET /.well-known/jwks.json` | The supplier's public ES256 key. |
| `GET /api/catalogue`, `GET /api/supplier` | Read-only public facts that the storefront uses to answer questions. |
| `POST /api/quotes` | Returns a quote as a compact JWS (ES256, JCS payload) plus `quote_hash` (`schemas/signed-quote.json`). |
| `POST /ucp/v1/checkout-sessions` | Create a checkout session. |
| `GET` / `PUT /ucp/v1/checkout-sessions/{id}` | Read or update a checkout session. |
| `POST /ucp/v1/checkout-sessions/{id}/complete` | Complete a checkout: the AP2 mandate check, then the authorize request. |
| `POST /ucp/v1/checkout-sessions/{id}/cancel` | Cancel a checkout session. |

How checkout works:

- **Pricing.** Prices and totals come only from the catalogue.
- **Signing.** Every checkout response is signed in `ap2.merchant_authorization`.
- **Required headers.** Every UCP request needs `UCP-Agent` and `Request-Id`. Writes also need an `Idempotency-Key` UUID. A repeated request with the same key and body gets the first answer; the same key with a different body gets 409.
- **Complete.** `verifyCompleteRequest` from `@spendwrit/mandates` runs against the checkout this supplier holds, using the nonce ledger with `consumeNonce: false`. The WS5 webhook is the single place a nonce is consumed, so this read-only check still refuses one that has been used. Only then does the sim-acquirer receive an `AuthorizeRequest` for the signed total.
- **Errors.** Mandate failures map to the AP2 error codes and carry the SpendWrit `reason_code`.

## Fail-closed defaults

| Missing or unset | Effect |
|---|---|
| `NONCE_LEDGER`, `AUTHORITY_MANDATE_JWKS` or `SIM_ACQUIRER` | Every complete is rejected and nothing is charged. |
| `ADMISSION` set to `mock-allow-unsigned` (set only by tests) | Every quote and checkout write is denied. RFC 9421 admission lands on Day 5. |
| `SUPPLIER_CONFIG`, `QUOTE_SIGNING_JWK` or `SUPPLIER_STATE`, or a `MISBEHAVIOUR` value on A or B | Every request gets 503. |

## Supplier C misbehaving mode

The mode is set only in configuration: `MISBEHAVIOUR` in `wrangler.c.toml`, comma-separated. Each mode, and the control that should catch it, is listed in `src/misbehaviour.ts`:

- `overcharge`
- `raise_price`
- `send_injection_note`
- `quote_substitute`
- `change_payee`
- `redeem_mandate_again`
- `timeout`

## Peers

Storefront peers are Q&A only. `src/peer.ts` has no actions and calls no further peers, and its answers come only from the public catalogue.

## Tests

| Command | What it runs |
|---|---|
| `npx vitest run --project unit services/supplier-kit` | Node unit tests, including UCP round trips against the contracts golden fixtures. |
| `npm run test:workerd -w @spendwrit/supplier-kit` | The bundled Worker in workerd (Miniflare): configs a, b and c, a stand-in authority hosting the real `NonceLedger` Durable Object, and a mock sim-acquirer. It is not yet a required CI check, the same as `packages/mandates`. |

## Not built yet

These are marked as TODOs in the code:

| Build plan day | Work |
|---|---|
| Day 4 | Supplier Pages sites: storefront networks, `agent-manifest.json` and `links.json` |
| Day 5 | RFC 9421 admission |
| Day 9 | Live sim-acquirer, nonce-ledger and authority bindings |
| Day 10 | ACP 2026-04-17 binding on B |
