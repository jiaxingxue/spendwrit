# @spendwrit/mandates

WS2 mandates library for SpendWrit, built against contracts **1.0.0**. It covers:

- closed mandates (UCP 2026-08-25 AP2 `ap2.checkout_mandate`)
- open (standing) mandates carrying an OAuth RAR object
- JCS (RFC 8785) checkout hashing
- the `NonceLedger` Durable Object

It uses WebCrypto and Web APIs only, so the same code runs on Cloudflare Workers and Node 22. It has no third-party dependencies. All sample data is synthetic and sandbox only.

```ts
import { issueClosedMandate, presentClosedMandate, verifyClosedMandate, verifyCompleteRequest, NonceLedger, NonceLedgerClient } from "@spendwrit/mandates";
```

Every issue and verify function returns a `Result<T>`, which is either `{ ok: true, value }` or `{ ok: false, reason_code, detail }`:

- `reason_code` is always a code from the contracts catalogue.
- `detail` is for logs only.

Verification fails closed: an unexpected error becomes `MANDATE_SIGNATURE_INVALID`.

## API

### Closed mandate (design §2.3 steps 7–8)

| Function | Who calls it | What it does |
|---|---|---|
| `issueClosedMandate(input)` | Authority (WS4) | Verifies the supplier's `ap2.merchant_authorization` against the pinned supplier JWKS and recomputes the lines and total from the signed checkout. If `approved` is given, it checks they equal the approved award. It then issues an ES256 SD-JWT that lasts at most 1800 s and has a fresh 256-bit nonce. Amount and lines always come from the signed checkout, never from the caller. |
| `presentClosedMandate({ sdJwt, holderPrivateKey, aud, now })` | Holder (buyer back end) | Appends the KB-JWT. Its `nonce` is the mandate's own `spendwrit.nonce` and its `aud` is the supplier origin. Throws if `holderPrivateKey` is not the private half of `cnf.jwk`. |
| `verifyClosedMandate(presentation, ctx)` | Supplier on complete (WS6), authority, webhook (WS5) | Runs the full check; see [Verification order](#verification-order). `nonceLedger` is required: without one, verification fails closed with `MANDATE_NONCE_REPLAYED`. The nonce is consumed atomically as the last step unless you pass `consumeNonce: false` (a read-only check that still rejects an already-consumed nonce). |
| `verifyCompleteRequest(body, ctx)` | Supplier (WS6) | Takes a UCP 2026-08-25 complete body: rejects caller totals, requires `ap2.checkout_mandate`, checks the instrument's `credential.mandate_id`, then calls `verifyClosedMandate`. |
| `signCheckout(checkout, { kid, privateKey })` | Supplier (WS6), tests | Writes `ap2.merchant_authorization`: a detached ES256 JWS over JCS(checkout without `ap2`). |
| `verifyMerchantAuthorization`, `checkoutJwtFromCheckout`, `checkoutHash`, `summarizeSignedCheckout` | Any | Building blocks: re-attach the payload, hash it, and recompute lines and totals. |

The `ctx` argument of `verifyClosedMandate` (`VerifyClosedMandateContext`) holds:

| Member | Meaning |
|---|---|
| `issuerJwks`, `expectedIssuer` | The authority's pinned JWKS and its `iss` origin |
| `supplierJwks` | The verifying supplier's own JWKS, used to check `checkout_jwt` |
| `supplierMerchantId` | The exact merchant ID |
| `supplierOrigin` | Must equal the KB-JWT `aud` |
| `checkout` | The session this supplier holds |
| `now` | Unix seconds |
| `clockSkewSeconds` | Default 60. Applies to `iat` only; `exp` gets no leeway. |
| `nonceLedger` (required), `consumeNonce` (default `true`) | Replay protection (see the table above) |
| `expectedMandateId` | Optional; when set, `spendwrit.mandate_id` must equal it |

### Open mandate

| Function | What it does |
|---|---|
| `issueOpenMandate(input)` | The owner signs one RAR object. Issuing refuses non-USD amounts, lifetimes over 90 days (`exp − nbf > 7,776,000`), `merchant.origin ≠ locations[0]`, `per_order_max > period.max_amount`, and anything outside the schema. |
| `presentOpenMandate({ sdJwt, agentPrivateKey, aud, nonce, now })` | The agent adds key binding. |
| `verifyOpenMandate(serialized, { ownerJwks, expectedIssuer, now, keyBinding?, clockSkewSeconds?, kbMaxAgeSeconds? })` | Checks the pins, the owner signature, the claims, the USD envelope, the 90-day limit and `nbf ≤ now < exp`. When `keyBinding` is set, the KB-JWT must also be present and match `{ aud, nonce }`, with `now − kbMaxAgeSeconds (300) − clockSkewSeconds (60) ≤ iat ≤ now + clockSkewSeconds`. The result carries `holder_bound`: `true` only when a KB-JWT was checked; `false` means a bearer check with no proof of possession, never enough to authorise a purchase. |
| `checkOpenMandatePurchase(rar, purchase)` | Returns `OPEN_MANDATE_WITHIN_ENVELOPE` or `OPEN_MANDATE_OUTSIDE_ENVELOPE` with every violation. A purchase is inside the envelope only if all of these hold: exact merchant, origin and velocity card; the merchant is in `verified_vendor_ids` (WS1/WS4 supply that list); SKUs allowed and within `max_quantity`; USD integer amounts; Σ lines = total; total within the per-order cap; and the period cap and order count are not exceeded. |

`MAPPING.md` maps the open mandate to AP2 (v0.2 open mandates and the v0.1 intent mandate) and to FIDO Verifiable Intent.

### Other exports

| Export | What it is |
|---|---|
| `canonicalize` | RFC 8785 JCS. Tested with the RFC's §3.2.2 and §3.2.3 examples and its Appendix B number vectors. |
| `parseStrictJson` | Rejects duplicate member names. With `integersOnly`, it also rejects every number literal that has a fraction or exponent, or that is unsafe. |
| `checkMoney`, `compareAmounts`, `CURRENCY_EXPONENTS` | Money checks against the contracts exponent table. |
| `generateEs256KeyPair`, `exportPublicJwk` | Throwaway keys for tests only. |

## Claims

Closed mandate, header `{ alg: "ES256", kid, typ: "dc+sd-jwt" }`. The claims split between the issuer-signed payload and selective disclosures:

| Where | Claims |
|---|---|
| Issuer-signed payload | `iss`, `vct: "mandate.checkout.1"`, `checkout_hash`, `iat`, `exp` (≤ `iat` + 1800), `cnf.jwk` (holder), `_sd`, `_sd_alg: "sha-256"` |
| Disclosures (top-level, SD-JWT) | `checkout_jwt`: the supplier's detached `merchant_authorization` with JCS(checkout without `ap2`) re-attached |
| | `spendwrit`: `{ mandate_id, request_id, nonce, quote_hash, policy_decision_digest, approver_signature_ref` or `policy_allowance`, `merchant_id, checkout_session_id, amount, line_items }`. Exactly one of the two: `policy_allowance` says the policy allowed the purchase within the requester's limit, names no approver and points to the signed `award_made` receipt |

The KB-JWT has header `{ alg: "ES256", typ: "kb+jwt" }` and claims `{ aud: supplier origin, nonce: spendwrit.nonce, iat, sd_hash }`. There is one nonce per mandate; suppliers issue none.

The open mandate has the same header. The issuer-signed payload holds `iss`, `sub` (the agent), `vct: "spendwrit.mandate.open.1"`, `iat`, `nbf`, `exp`, `cnf`, `mandate_id` and `owner`. The single `authorization_details` RAR object is a disclosure.

## Verification order

`verifyClosedMandate` returns the first failure it finds, in this order. Each step names the reason code it returns.

0. **Nonce ledger present.** No `nonceLedger` (possible from untyped callers) → `MANDATE_NONCE_REPLAYED` before anything else is checked: replay protection is never skipped.
1. **Serialization.** Missing or too long → `MANDATE_SIGNATURE_INVALID`. No `~` → `MANDATE_KEY_BINDING_MISSING`.
2. **Issuer header pin.** `alg` must equal `"ES256"`. The check is a string comparison; `alg` is never used to choose an algorithm. `jku`, `jwk`, `x5u`, `x5c`, `crit` or any member outside `{alg, kid, typ}` → `MANDATE_ALG_NOT_ALLOWED`. A `typ` other than `dc+sd-jwt` → `MANDATE_SIGNATURE_INVALID`.
3. **KB-JWT present** → else `MANDATE_KEY_BINDING_MISSING`. KB header pinned the same way (`{alg, typ}`, `typ: kb+jwt`) → `MANDATE_ALG_NOT_ALLOWED` or `MANDATE_SIGNATURE_INVALID`.
4. **Issuer signature.** The key is taken only from the pinned JWKS, by `kid`: exactly one key, EC P-256, with `alg` and `use` compatible. The signature must be raw r‖s of 64 bytes. Failure → `MANDATE_SIGNATURE_INVALID`.
5. **Payload and disclosures.** These are parsed strictly: duplicate member names are rejected, and any non-integer number literal → `MANDATE_FLOAT_AMOUNT`. Every disclosure must be referenced exactly once; reserved names, nested `_sd` and array disclosures are rejected (all → `MANDATE_SIGNATURE_INVALID`).
6. **Holder key.** `cnf.jwk` missing → `MANDATE_KEY_BINDING_MISSING`.
7. **KB-JWT.** Its signature must verify with `cnf.jwk`, and `sd_hash` must equal SHA-256 of the presented SD-JWT. Either failure → `MANDATE_SIGNATURE_INVALID`.
8. **Claim set.** No unknown claims; `iss` equals the pinned issuer; `vct` is correct; `iat` and `exp` are integers. Failure → `MANDATE_SIGNATURE_INVALID`.
9. **KB claims.**
   - `aud` ≠ supplier origin → `MANDATE_MERCHANT_MISMATCH`.
   - KB `nonce` ≠ `spendwrit.nonce` → `MANDATE_KB_NONCE_MISMATCH`.
   - KB `iat` outside `[iat − skew, min(now + skew, exp))` → `MANDATE_SIGNATURE_INVALID`.
10. **Lifetime.** `exp − iat > 1800` → `MANDATE_LIFETIME_TOO_LONG`. `iat > now + skew` or `now ≥ exp` → `MANDATE_EXPIRED`.
11. **SpendWrit claim shapes.** Malformed IDs or digests → `MANDATE_SIGNATURE_INVALID`. `expectedMandateId` differs → `MANDATE_CHECKOUT_UNBOUND`. `amount` is checked with `checkMoney`, which can return `MANDATE_FLOAT_AMOUNT`, `MANDATE_CURRENCY_MISMATCH` or `MANDATE_AMOUNT_EXPONENT_ERROR`.
12. **Merchant.**
    - Empty → `MANDATE_MERCHANT_ID_EMPTY`.
    - Not byte-for-byte equal to the supplier's ID → `MANDATE_MERCHANT_MISMATCH`. There is no normalisation, case folding or confusable mapping, and the ID must be ASCII-only.
13. **Checkout binding.**
    - `checkout_hash` ≠ SHA-256(`checkout_jwt`) → `MANDATE_CHECKOUT_UNBOUND`.
    - `checkout_jwt` header pin or supplier signature fails → `MERCHANT_AUTHORIZATION_INVALID`.
    - The signed content (header and JCS payload) differs from the checkout session the verifier holds, or `checkout_session_id` differs from the signed `id` → `MANDATE_CHECKOUT_UNBOUND`.
14. **Recompute from the signed checkout.** Line subtotal = price × quantity; subtotal = Σ lines; total = Σ entries, with intrinsic signs.
    - Inconsistent → `MANDATE_LINE_ITEMS_MISMATCH` or `MANDATE_AMOUNT_MISMATCH`.
    - Unknown currency → `MANDATE_CURRENCY_MISMATCH`.
15. **Currency.** Mandate currency ≠ checkout currency → `MANDATE_CURRENCY_MISMATCH`.
16. **Amount.** Compared as BigInt: equal passes; ×/÷ 10, 100, 1000 or 10000 → `MANDATE_AMOUNT_EXPONENT_ERROR`; any other difference → `MANDATE_AMOUNT_MISMATCH`.
17. **Line items.** Same count and order; SKU, quantity, unit amount and currency must match → otherwise `MANDATE_LINE_ITEMS_MISMATCH` (or `MANDATE_CURRENCY_MISMATCH` for a unit currency).
18. **Who allowed it.** Neither or both of `approver_signature_ref` and `policy_allowance`, or a malformed one → `MANDATE_SIGNATURE_INVALID`. With `policy_allowance`, a signed checkout over $500 or not in USD → `MANDATE_APPROVER_REQUIRED`. The verifier uses its own copy of the limit (`POLICY_ALLOWANCE_LIMIT`). `issueClosedMandate` applies the same check.
19. **Nonce.** Already consumed → `MANDATE_NONCE_REPLAYED`. Then, unless `consumeNonce: false`, the nonce is consumed atomically; losing the race also returns `MANDATE_NONCE_REPLAYED`.

`verifyCompleteRequest` first checks the request body:

- No `nonceLedger` → `MANDATE_NONCE_REPLAYED`.
- `totals`, `line_items`, `currency` or `amount` in the body → `MANDATE_CALLER_SUPPLIED_TOTALS`.
- No `ap2.checkout_mandate` → `MANDATE_REQUIRED`.
- Instruments that name different mandates → `MANDATE_CHECKOUT_UNBOUND`.

## Reason codes returned

| Code | Returned when |
|---|---|
| `MANDATE_REQUIRED` | The complete body has no mandate |
| `MANDATE_FLOAT_AMOUNT` | A non-integer number anywhere in the mandate, or in the signed checkout amounts |
| `MANDATE_MERCHANT_ID_EMPTY` | The merchant ID is empty |
| `MANDATE_MERCHANT_MISMATCH` | The merchant ID is not exact, or the KB `aud` is not the supplier origin |
| `MANDATE_CHECKOUT_UNBOUND` | Hash, session or mandate ID binding fails |
| `MANDATE_CALLER_SUPPLIED_TOTALS` | The complete body carries totals or line items |
| `MANDATE_NONCE_REPLAYED` | The nonce was already consumed |
| `MANDATE_AMOUNT_EXPONENT_ERROR` | The amount is scaled by 10ⁿ, or an `exponent` echo disagrees with the table |
| `MANDATE_AMOUNT_MISMATCH` | The amount differs, or the signed totals are inconsistent |
| `MANDATE_EXPIRED` | `now ≥ exp`, or `iat`/`nbf` is in the future |
| `MANDATE_LIFETIME_TOO_LONG` | Over 30 minutes (closed) or over 90 days (open) |
| `MANDATE_CURRENCY_MISMATCH` | Different or unknown currency; non-USD in an open mandate |
| `MANDATE_LINE_ITEMS_MISMATCH` | SKU, quantity or unit amount differs |
| `MANDATE_APPROVER_REQUIRED` | No approver named, and the signed total is over $500 or not in USD |
| `MANDATE_KEY_BINDING_MISSING` | No `cnf` or no KB-JWT |
| `MANDATE_SIGNATURE_INVALID` | Any signature, key, structure or claim failure not listed above |
| `MANDATE_ALG_NOT_ALLOWED` | Not ES256, or a forbidden or unknown header member |
| `MANDATE_KB_NONCE_MISMATCH` | KB nonce ≠ `spendwrit.nonce` (or ≠ the expected open-mandate nonce) |
| `MERCHANT_AUTHORIZATION_INVALID` / `_MISSING` | The supplier's checkout signature is bad or absent |

`MANDATE_REVOKED` is not returned here. Revocation (the kill switch) is WS4/WS5 state, checked by the caller.

## Bindings (`services/nonce-ledger` hosts the class; this package adds no `wrangler.toml`)

The Worker that hosts the ledger re-exports the class and declares a SQLite-backed Durable Object:

```ts
// services/nonce-ledger/src/index.ts
export { NonceLedger } from "@spendwrit/mandates";
```

```toml
# services/nonce-ledger/wrangler.toml
[[migrations]]
tag = "nonce-ledger-v1"
new_sqlite_classes = ["NonceLedger"]

# services/authority/wrangler.toml, and each Supplier Kit's
[[durable_objects.bindings]]
name = "NONCE_LEDGER"
class_name = "NonceLedger"
script_name = "spendwrit-nonce-ledger"
```

Use one named instance for all closed-mandate nonces (low volume):

```ts
const stub = env.NONCE_LEDGER.get(env.NONCE_LEDGER.idFromName("closed-mandate-nonces-v1"));
const ledger = new NonceLedgerClient(stub);
await verifyClosedMandate(presentation, { ...ctx, nonceLedger: ledger }); // webhook (WS5): consumes by default
```

How it behaves:

- The class answers `POST /consume` (200 if consumed, 409 on replay) and `GET /status?nonce=` over `stub.fetch`.
- Every consume runs a synchronous `INSERT … ON CONFLICT DO NOTHING` plus a rows-written check inside the object, so exactly one caller wins.
- A daily alarm deletes rows 7 days after the mandate's `exp`.
- `NonceLedgerClient` throws on any non-200/409 answer or a malformed body, so callers decline by default. It passes the caller's `now`, which the object records as `consumed_at`.
- `npm run test:workerd -w @spendwrit/mandates` runs the class inside workerd (Miniflare, SQLite storage), including 32 concurrent consumers. It is not yet a required CI check.

Who uses it:

- **Webhook (WS5).** Consumes the nonce in the authority Worker.
- **Suppliers (WS6), in other Workers.** Must pass a ledger. Bind with `script_name = "<authority worker name>"` and pass `consumeNonce: false` to check without consuming when the webhook is the single consume point.

## Tests

| Command | What it runs |
|---|---|
| `npx vitest run --project unit` | `src/**/*.test.ts`: JCS with RFC 8785 vectors, strict JSON, checkout signing and recomputation, money, closed and open mandates, and the nonce ledger. The ledger is tested in memory, over SQLite through `node:sqlite` shaped like `ctx.storage.sql`, and as the Durable Object class through its client. |
| `npm run test:must-reject -w @spendwrit/mandates` | The binding CI check, described below. |
| `npm run test:workerd -w @spendwrit/mandates` | `workerd/**/*.test.ts`: the `NonceLedger` Durable Object and `NonceLedgerClient` inside workerd via Miniflare, with SQLite storage. Not yet in CI (Miniflare is only a transitive dependency of wrangler). |

What `test:must-reject` does:

- Loads `packages/contracts/fixtures/must-reject/mandates.json` (or `$MUST_REJECT_DIR`).
- Re-issues all 17 cases as real SD-JWT+KB with keys generated at test time (none are stored), see `test/reissue.ts`.
- Verifies each case with its `input.context` and asserts its `expected_reason_code`.
- Runs a golden control through the same re-issue path, which must be accepted.
- Also covers ledger replay and an open mandate over 90 days.

`@cloudflare/vitest-pool-workers` is not used, to avoid a heavy dependency. The Durable Object logic is tested through its storage interface.
