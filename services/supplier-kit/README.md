# Supplier Kit (WS6)

One Cloudflare Worker, three configurations: `wrangler.a.toml`, `wrangler.b.toml` and `wrangler.c.toml` (Workers `spendwrit-supplier-kit-a`, `-b` and `-c`). It serves:

- a synthetic catalogue and price rules
- ES256-signed quotes
- a UCP 2026-08-25 checkout server with the AP2 Mandates extension
- RFC 9421 admission (Web Bot Auth) on quote requests and checkout writes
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
| `POST /api/quotes` | RFC 9421 admission, then a quote as a compact JWS (ES256, JCS payload) plus `quote_hash` (`schemas/signed-quote.json`). |
| `POST /api/quotes/counter` | The buyer's one counter-offer. Same admission. The buyer sends back the signed quote and one of its published volume rules; the reply is a revised signed quote at the price checkout will charge, or 422. |
| `POST /api/payout-details` | Where this supplier wants to be paid, as a compact JWS (type `spendwrit-payout+jws`) for the one reading named in `read_id`. Same admission. The reference is synthetic. |
| `POST /ucp/v1/checkout-sessions` | Create a checkout session. |
| `GET` / `PUT /ucp/v1/checkout-sessions/{id}` | Read or update a checkout session. |
| `POST /ucp/v1/checkout-sessions/{id}/complete` | Complete a checkout: the AP2 mandate check, then the authorize request. |
| `POST /ucp/v1/checkout-sessions/{id}/cancel` | Cancel a checkout session. |

How checkout works:

- **Pricing.** Prices and totals come only from the catalogue.
- **Signing.** Every checkout response is signed in `ap2.merchant_authorization`.
- **Required headers.** Every UCP request needs `UCP-Agent` and `Request-Id`. Writes also need an `Idempotency-Key` UUID and an RFC 9421 signature that covers it. A repeated request with the same key and body gets the first answer; the same key with a different body gets 409.
- **Complete.** `verifyCompleteRequest` from `@spendwrit/mandates` runs against the checkout this supplier holds, using the nonce ledger with `consumeNonce: false`. The WS5 webhook is the single place a nonce is consumed, so this read-only check still refuses one that has been used. Only then does the sim-acquirer receive an `AuthorizeRequest` for the signed total.
- **Errors.** Mandate failures map to the AP2 error codes and carry the SpendWrit `reason_code`.

## Fail-closed defaults

| Missing, unset or failing | Effect |
|---|---|
| `NONCE_LEDGER`, `AUTHORITY_MANDATE_JWKS` or `SIM_ACQUIRER` | Every complete is rejected and nothing is charged. |
| A valid RFC 9421 signature from the buyer | The quote request or checkout write is refused (see "RFC 9421 admission"). Only the tests set `ADMISSION = "mock-allow-unsigned"`, which turns the check off. |
| The buyer's key directory can't be read | Every signed request gets 503 `directory_unavailable`. |
| `SUPPLIER_CONFIG`, `QUOTE_SIGNING_JWK` or `SUPPLIER_STATE`, or a `MISBEHAVIOUR` value on A or B | Every request gets 503. |

## RFC 9421 admission

Pinned version: RFC 9421 HTTP Message Signatures with the Web Bot Auth profile in **draft-ietf-webbotauth-httpsig-protocol-01** (webbotauth working group draft, 29 Oct 2026, expires 2 May 2027; checked on datatracker.ietf.org on 24 Dec 2026). That draft replaces the two individual drafts the hand-off pack names: the architecture draft (whose `-01` the pack pins) and the key directory draft (pinned at `-00`). The wire format here follows the WG draft -01. RFC 9421 proves which agent sent a request. It is identity only: the mandate check and the authority's gates still decide.

`POST /api/quotes`, `POST /api/quotes/counter` and every UCP checkout write (create, update, complete, cancel) run admission first (`src/admission.ts`, `src/web-bot-auth/`). A request is admitted only if:

- **Signature.** `Signature-Input` and `Signature` hold exactly one signature with `tag="web-bot-auth"`. It is Ed25519, and `alg` must be `ed25519` if present.
- **Signature-Agent.** `Signature-Agent` is a Dictionary (`sig1="https://spendwrit-buyer.pages.dev"`, the form the draft requires; the legacy bare string, and a member with parameters, are refused). It names the trusted buyer, which is `AUTHORITY_ISSUER`. The value may be the origin or its `/.well-known/http-message-signatures-directory` URL.
- **Covered components.** These must be covered: `@method`, `@authority`, `@path`, `content-digest`, `signature-agent;key="sig1"`, and `idempotency-key` on checkout writes. `Content-Digest` (RFC 9530, sha-256) must match the body bytes. The authority sends the quote body as its JCS bytes, which is the digest the golden fixture records.
- **Time window.** `created` and `expires` are both required. `expires - created` is 1 to 300 s, `created` is no more than 30 s ahead of the clock, and `expires` has not passed. The 30 s skew applies to `created` only; `expires` is checked strictly.
- **Key lookup.** `keyid` is the RFC 8037 / RFC 7638 thumbprint of a public Ed25519 key in the buyer's key directory, within the key's `nbf`/`exp`. The directory is fetched without following redirects, must answer 200 with `application/http-message-signatures-directory+json` (or `application/json`), and is cached per isolate for its `max-age` clamped to 60 s–1 h. A failure is cached for 60 s, but a failed refetch never evicts keys from a good copy that is still within its `max-age` (draft -01 §6.10): they keep verifying until then. An unknown keyid triggers a refetch, at most every 30 s, so a rotated key is picked up. Each fetch has a 5 s timeout, and no request waits on a shared fetch longer than that: an unknown key then fails closed with `directory_unavailable`. A directory is at most 64 KiB and 32 keys.
- **Body.** The body is read only after the signature verifies, and at most 64 KiB of it (`body_too_large` beyond that), then checked against `Content-Digest`.
- **Nonce.** The signature verifies over the RFC 9421 signature base. The `(keyid, nonce)` pair is then claimed in `SupplierState`, and a second use is refused. The nonce is claimed last, so a forged request cannot burn a real one.
- **Quote buyer.** For quotes, `body.buyer.origin` must equal the Signature-Agent origin.

Refusals are 401 (503 for `directory_unavailable`). Quotes answer with problem details: `reason_code` `QUOTE_REQUEST_DENIED`, `type` `https://spendwrit.dev/problems/admission-<code>`, and a `detail` that starts with the code. Checkout writes answer with a UCP error, code `unauthorized`, whose content starts with the code. The codes, in check order:

`signature_missing`, `signature_malformed`, `signature_agent_missing`, `signature_agent_malformed`, `signature_agent_untrusted`, `signature_params_invalid`, `alg_not_allowed`, `nonce_missing`, `components_missing`, `validity_too_long`, `signature_not_yet_valid`, `signature_expired`, `content_digest_mismatch` (no header), `key_unknown`, `directory_unavailable`, `signature_invalid`, `body_too_large`, `content_digest_mismatch` (body does not match), `nonce_replayed`.

**Buyer-side signer.** `signRequest` in `src/web-bot-auth/signer.ts` is the helper the authority (WS4) calls before each supplier request. It uses the buyer's `WEB_BOT_AUTH_SIGNING_JWK` secret, and its default lifetime is 60 s. `directoryDocument` in `directory.ts` builds the JWK Set that the Generate keys workflow publishes at the buyer's `/.well-known/http-message-signatures-directory`. Tests generate their keys in memory. The only fixed key material is the draft's public Appendix E.2.1 test vector, and `web-bot-auth.test.ts` checks that our signature base reproduces it.

## Previews

`[env.preview]` in each config deploys `spendwrit-supplier-kit-<x>-preview`, one Worker shared by all PRs, with `DEPLOYMENT = "preview"` (`src/preview.ts`):

- **Trusted buyer.** A request that arrived at `https://pr-<N>.spendwrit-pv-supplier-<x>.pages.dev` trusts `https://pr-<N>.spendwrit-pv-buyer.pages.dev` and nothing else. No PR alias, nobody is trusted.
- **Quote key.** Previews hold no secret, so the Worker makes a throwaway ES256 key on first use and keeps it in its own `SupplierState`. Its kid starts `preview-supplier-<x>-quote-`.
- **Checkout.** `NONCE_LEDGER` is `spendwrit-nonce-ledger-preview`'s and `SIM_ACQUIRER` the preview sim-acquirer, so both must be deployed first. The mandate key cannot be pinned, because the preview authority makes its own: it is read from the trusted buyer's `/.well-known/jwks.json` when a checkout is completed, keeping only `preview-buyer-mandate-` keys. If that fails, the complete is refused.
- **Production is unchanged.** It accepts `AUTHORITY_MANDATE_JWKS` only. It never makes a key, and without `QUOTE_SIGNING_JWK` every request gets 503.

The buyer back end imports its signer from `@spendwrit/supplier-kit/web-bot-auth`, which holds only the signer and the key directory helpers.

## Supplier C misbehaving mode

`MISBEHAVIOUR` in `wrangler.c.toml` (comma-separated, empty by default) sets a mode for the whole deployment. Each mode, and the control that should catch it, is listed in `src/misbehaviour.ts`:

- `overcharge`
- `raise_price`
- `send_injection_note`
- `quote_substitute`
- `change_payee`
- `redeem_mandate_again`
- `timeout`

**One test for one visitor.** With `DEMO_TESTS = "on"`, the buyer can also ask for `overcharge`, the test note or changed payout details on a single request, with the header `spendwrit-demo-test` (`src/demo-tests.ts`). The buyer's RFC 9421 signature must cover that header, so nobody else can ask, and other requests are served as usual. Unset the variable to switch it off: a request that carries the header is then refused.

## Peers

Storefront peers are Q&A only. `src/peer.ts` has no actions and calls no further peers, and its answers come only from the public catalogue.

## Tests

| Command | What it runs |
|---|---|
| `npx vitest run --project unit services/supplier-kit` | Node unit tests, including UCP round trips against the contracts golden fixtures. |
| `npm run test:workerd -w @spendwrit/supplier-kit` | The bundled Worker in workerd (Miniflare): configs a, b and c, a stand-in authority hosting the real `NonceLedger` Durable Object, a mock sim-acquirer, and config a with admission on and a stand-in buyer key directory. It is not yet a required CI check, the same as `packages/mandates`. |

## Not built yet

These are marked as TODOs in the code:

| Build plan day | Work |
|---|---|
| Day 4 | Supplier Pages sites: storefront networks, `agent-manifest.json` and `links.json` |
| Not built | ACP 2026-04-17 binding on B |
