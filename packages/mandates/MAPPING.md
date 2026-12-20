# Mandate mapping: SpendWrit ↔ OAuth RAR ↔ AP2 ↔ FIDO Verifiable Intent

Status markers:

| Marker | Meaning |
|---|---|
| ✅ | Checked in this environment against the pinned source |
| ⚠️ unverified | From memory or secondary sources; not checked against a pinned copy |

Pinned sources:

| Source | Status | Location |
|---|---|---|
| UCP 2026-08-25 | ✅ | Tag `v2026-08-25`, commit `87dd4b1`: `docs/specification/payment/extensions/ap2-mandates.md`, `source/schemas/common/payment_ap2_mandate.json` |
| AP2 v0.2 | ✅ | Tag `v0.2.0`, commit `b4587ac`: `code/sdk/schemas/ap2/{checkout_mandate,open_checkout_mandate,open_payment_mandate}.json` |
| RFC 9396 | ✅ | Text of §2 (`type`, `locations`, `actions`, `identifier`) |
| AP2 v0.1 `IntentMandate` | ⚠️ unverified | Not in the v0.2 tree. Recalled from the v0.1 Python types. |
| FIDO Verifiable Intent draft 0.1 | ⚠️ unverified | Not available here. Only concept-level mapping. |
| `draft-craig-oauth-rar-payment-mandates-00` | ⚠️ unverified | Shape followed loosely, not re-checked |

## Open mandate (`spendwrit.mandate.open.1`)

| SpendWrit claim | RFC 9396 role | AP2 v0.2 open mandates ✅ | AP2 v0.1 IntentMandate ⚠️ unverified | FIDO Verifiable Intent 0.1 ⚠️ unverified |
|---|---|---|---|---|
| `vct` = `spendwrit.mandate.open.1` | none (SD-JWT VC type) | `vct` = `mandate.checkout.open.1` / `mandate.payment.open.1`. We use our own value and say so. | none (not an SD-JWT) | Credential type |
| `iss` (authority origin), header `kid` = owner key | Authorization server / grantor | Issuer of the SD-JWT (user or platform key) | `user_authorization` (signature over the mandate) | Issuer / user signature |
| `sub` (agent actor ID) | Client the grant is for | Holder named by `cnf` | none | Agent identity |
| `cnf.jwk` | Holder binding (RFC 7800) | `cnf` (required in both open mandates) | none | Holder or agent key binding |
| `iat`, `nbf`, `exp` (≤ 90 days, library check) | Grant lifetime | `iat`, `exp`; `payment.execution_date` (`not_before`, `not_after`) | `intent_expiry` (ISO 8601 string) | Validity period |
| `mandate_id`, `authorization_details[0].identifier` | `identifier` (§2.2) | none (no mandate ID member) | none | Intent identifier |
| `authorization_details[0].type` = `https://spendwrit.dev/rar/purchase-mandate/v1` | `type` (§2, required) | Constraint `type` discriminators (`checkout.*`, `payment.*`) | none | Intent type |
| `actions` = `["purchase"]` | `actions` (§2.2) | Implied by the mandate kind | none | Permitted action |
| `locations` = `[supplier origin]` | `locations` (§2.2) | `checkout.allowed_merchants.allowed[].website` | `merchants` (list of names) | Merchant constraint |
| `merchant` `{merchant_id, name, origin}` | Type-specific | `checkout.allowed_merchants.allowed[]` (Merchant: `id`, `name`, `website`); `payment.allowed_payees` | `merchants` | Merchant / payee constraint |
| `category` | Type-specific | none | `natural_language_description` (closest; free text) | none |
| `allowed_items[] {sku, title, max_quantity}` | Type-specific | `checkout.line_items.items[] {id, acceptable_items[] {id, title}, quantity}` | `skus` | Product constraint |
| `per_order_max` (USD minor units) | Type-specific | `payment.amount_range {currency, max, min}` (integer) | none | Per-transaction amount limit |
| `period {interval, max_amount, max_orders}` | Type-specific | `payment.budget {max, currency}` and `payment.agent_recurrence {frequency, max_occurrences}` | none | Recurrence and budget |
| `card {kind: velocity, card_ref, merchant_locked}` | Type-specific | `payment.allowed_payment_instruments` | none | Payment instrument constraint |
| `requires_verified_vendor: true` | Type-specific | none (enforced by SpendWrit policy, WS1) | none | none |
| `owner {actor_id, role}` | Resource owner | User (signer) | User | User / principal |
| No AP2 counterpart (SpendWrit envelope rule; AP2 has none) | — | — | `requires_refundability` (bool) | none |
| No AP2 counterpart (assisted flow uses a closed mandate instead) | — | — | `user_cart_confirmation_required` (bool) | Human-present vs not-present flag |

Notes:

- **Amount type.** AP2 v0.2 `payment.budget.max` is `"type": "number"` (it can be a float). `amount_range.max` is an integer. SpendWrit uses integer minor units everywhere. The two values convert exactly through the currency exponent table; a float budget is never accepted.
- **Weekly reorder mapping.** SpendWrit's `period.interval` `P7D` corresponds to AP2 `agent_recurrence.frequency` `WEEKLY`, `P1D` to `DAILY` and `P1M` to `MONTHLY`. `max_orders` corresponds to `max_occurrences`.
- **One RAR object.** RFC 9396 allows several objects in `authorization_details`; contract 1.0.0 allows exactly one.

## Closed mandate (`ap2.checkout_mandate`, `vct` = `mandate.checkout.1`)

| SpendWrit / UCP | AP2 v0.2 `checkout_mandate` ✅ | Notes |
|---|---|---|
| `vct` | `vct` = `mandate.checkout.1` | Same value |
| `checkout_jwt` (selectively disclosed) | `checkout_jwt` (`x-selectively-disclosable-field`) | ⚠️ unverified: our reading that it is UCP's detached `merchant_authorization` with JCS(checkout without `ap2`) re-attached |
| `checkout_hash` | `checkout_hash`: base64url SHA-256 of `checkout_jwt` (`_sd_alg`) | Same |
| `iat`, `exp` (≤ 1800 s) | `iat`, `exp` | The 30-minute cap is SpendWrit's |
| `cnf.jwk` + KB-JWT `{aud, nonce, iat, sd_hash}` | KB-JWT `aud`, `nonce`, `sd_hash`, `iat` (examples in `docs/ap2/checkout_mandate.md`) | One nonce: the KB `nonce` equals `spendwrit.nonce`; no supplier challenge |
| `spendwrit.*` (nonce, quote hash, policy-decision digest, approver signature reference, merchant, amount, lines) | none | SpendWrit extension member; AP2 has no equivalent |
| Header `typ` = `dc+sd-jwt` | AP2 examples use `example+sd-jwt` | ⚠️ unverified (contracts mark it `x-unverified`) |
| ES256 only | UCP: "ES256/ES384/ES512 per AP2 v0.2" | SpendWrit pins the stricter subset |

ECDSA signatures are malleable: for a valid (r, s), (r, n − s) also verifies. WebCrypto does not enforce low-S, and neither does this library. That is safe here because nothing is identified by signature bytes. `checkout_hash` covers the exact `checkout_jwt` the authority signed, so a mauled copy simply fails that check. Checkout binding compares the JWS signing input (header and payload) and ignores the signature segment, and the nonce ledger keys on `spendwrit.nonce`. Never use a signature, or a hash over a whole JWS, as a deduplication key or an identifier.

## FIDO Verifiable Intent: what would need checking ⚠️ unverified

1. The credential format: SD-JWT VC or W3C VC.
2. The exact claim names for merchant, amount, recurrence and validity.
3. Whether "human not present" is an explicit flag.
4. How agent identity is bound: `cnf`, or a separate delegation credential.

Until these are checked against a pinned draft, this table maps concepts only and must not be used to build a Verifiable Intent credential.
