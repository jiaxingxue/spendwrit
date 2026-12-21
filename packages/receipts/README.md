# @spendwrit/receipts

WS3 receipts library for SpendWrit, built against contracts **1.0.0** (`schemas/receipt.json`, `schemas/chain-export.json`, the `Jwks` schema in the authority OpenAPI, and the MCP 2026-07-28 `verify_receipt` output schema). It provides:

- hash-chained receipt records
- ES256 detached signatures
- JWKS publication
- the chain export the Verifier and the MCP 2026-07-28 server (WS8) read
- a verifier that detects and **locates** any single-field edit, reordering, deletion or insertion

It uses WebCrypto and Web APIs only: no Node `crypto` in `src`. The same code runs in the authority Worker, in the browser (Verifier site) and on Node 22. It reuses `@spendwrit/mandates` for JCS (RFC 8785), base64url, SHA-256, strict JSON parsing and the pinned-algorithm constants. It has no third-party runtime dependencies. All sample data is synthetic and sandbox only.

```ts
import { ReceiptChainWriter, sealReceipt, exportChain, verifyChain, buildJwks, toVerifyReceiptOutput } from "@spendwrit/receipts";
```

## Record rules (from the frozen contract)

| Member | Rule |
|---|---|
| `hash` | base64url(SHA-256(JCS(record without `hash` and `signature`))) |
| `prev_hash` | the previous record's `hash`; 43 `A`s for seq 0 (`GENESIS_PREV_HASH`) |
| `seq`, `chain_id` | filled in by `sealReceipt` from the chain head; they are inside the hashed bytes, so each receipt commits to its place |
| `signature` | `{ kid, alg: "ES256", jws }`. `jws` is a detached JWS (`header..signature`, RFC 7515 Appendix F) over the same JCS bytes. The header is exactly `{ alg: "ES256", kid }` |
| `approved_action_digest` | SHA-256 (base64url) of JCS(`{ merchant_id, amount, lines, quote_hash, decision_digest }`). `approvedActionFromCard(card)` takes these from the approval card's signed fields and gate. Required on `approval_decided`, `mandate_issued`, `card_minted` and `authorization_decided` |
| `approver_signature` | A detached ES256 JWS whose payload is the fixed ASCII prefix `spendwrit/approver_signature/v1:` (`APPROVER_SIGNATURE_DOMAIN`) followed by the `approved_action_digest` string (its 43 ASCII characters), as `approverSigningPayload(digest)` builds it. `signApproval(...)` makes it. The prefix separates this signature's domain: it can't be confused with a signature over a bare digest, a receipt's JCS bytes or any other payload the same key might sign. Required on `approval_decided` |
| `checks[]`, `versions` | Written by the caller, then hashed and signed with everything else |

`sealReceipt` refuses drafts that break the schema's conditional rules (a missing digest or approver signature), drafts that are not `synthetic: true`, non-integer money, and drafts that try to set chain fields.

## API

| Function | Who calls it | What it does |
|---|---|---|
| `sealReceipt(head, draft, signer)` / `ReceiptChainWriter` | Authority (WS4) | Seals one receipt onto the head and signs it. `headAfter(receipt)` gives the next head. Appends must go through a single writer (WS4's chain Durable Object) so seq has no gaps. |
| `approvedActionDigest`, `approvedActionFromCard`, `signApproval`, `approverSigningPayload` | Authority approvals (WS4) | The digest of exactly what was approved, and the approver's signature over the domain-prefixed digest |
| `buildJwks(keys)`, `jwksResponse(jwks)`, `JWKS_HEADERS` | Authority `/.well-known/jwks.json` | Public ES256 keys only (members whitelisted, private members refused, kids unique). Keep rotated keys in the list. Served as `application/jwk-set+json` with `Access-Control-Allow-Origin: *` |
| `importEs256PrivateJwk(jwk, kid)` | Authority start-up | Imports a private JWK from a Worker secret as a non-extractable signing key, and derives the public JWK to publish |
| `exportChain({ issuer, receipts, exported_at, ... })` | `GET /api/receipts/chain` | Builds the export: `head_hash`, `length`, `from_seq`, `jwks_uri` = issuer + `/.well-known/jwks.json`. Refuses a run that is not contiguous |
| `receiptsForRequest(receipts, request_id)` | `GET /api/receipts/chain?request_id=` | Returns the receipts from the genesis through the last one bound to the request (see BENCH.md on growth) |
| `parseChainExport(text)` | Verifier, MCP 2026-07-28 server | Parses strictly: duplicate member names and non-integer numbers are refused |
| `verifyChain(export, options)` | Verifier site, MCP 2026-07-28 `verify_receipt`, CI | Full verification, returning a report that locates each break (see below). It never throws; bad input fails closed |
| `toVerifyReceiptOutput(report, export, { receipt_id } \| { request_id })` | MCP server (WS8) | Shapes the report as the MCP 2026-07-28 `verify_receipt` output. WS8 adds `mandate_binding` itself |

`verifyChain` options:

| Option | Meaning |
|---|---|
| `jwks` | The pinned authority JWKS |
| `approverJwks` | Keys for approver signatures; defaults to `jwks` |
| `receiptKids`, `approverKids` | **Required.** Which kids may sign receipts and approvals. Being in the JWKS is not enough: DECISIONS #10 gives receipts their own kid, so this stops an approver or mandate key from signing receipts. A missing or empty list fails every such signature (fail closed) |
| `expectedIssuer`, `expectedChainId` | Pins |
| `expectGenesis` | Default `true`: the export must start at seq 0 with the genesis `prev_hash`. Set `false` to verify a partial export |
| `trustedPoints` | `[{ seq, hash }]` the caller already trusts: a verified RFC 3161 checkpoint, or a head (the newest receipt, highest seq) seen in an earlier export. A point at the seq just before a partial export's first receipt anchors it. A point inside the export must match. A point only catches truncation of the head if its seq is at or after the first receipt that was cut off (a point at or before the new last receipt still matches) |
| `allowUnanchored` | Default `false`. A partial export (`expectGenesis: false`) with no trusted point for the receipt before its first one fails `prev_link` at index 0 (diagnosis `unanchored`), because deleting its first receipts would go unnoticed. Set `true` to accept it anyway: `prev_link` is then `skipped` and the report says `anchored: false` |
| `maxReceipts` | Default 5,000 |

## What the verifier checks, and how it locates a break

For each receipt it checks:

- `shape`: the members it needs are present and well-formed
- `hash`: recomputed and compared with the stored value
- `signature`: ES256 against the pinned JWKS by kid. The header is pinned to `{alg: ES256, kid[, typ]}`: `alg` none or HS256, `jku`, `jwk`, `x5u`, `x5c` and `crit` are all refused, and the header kid must equal the record's kid
- `prev_link`: compared with the stored hash of the receipt before it
- `seq`: must continue the contiguous run
- `chain_id`
- `approved_action_digest` and `approver_signature`

For the envelope it checks:

- `format`, `format_version`, `contract_version`, `synthetic`
- `issuer` and `jwks_uri`
- `chain_id` and `from_seq`
- `length` and `head_hash`
- `exported_at`: not before the last receipt
- `checkpoints`: each hash must equal the receipt hash at its seq
- `external_records`: each must name a receipt in the export
- the trusted points

The report has `valid`, `anchored` (the first receipt links to the genesis or a trusted point), `reason_code: RECEIPT_CHAIN_BROKEN` when invalid, every check, `breaks[]` and `first_break`. Each break names:

- the position (`index`), `seq` and `receipt_id`
- the failed checks
- `fields`: what the evidence points to

The `diagnosis` is one of `edited`, `reordered`, `deleted`, `inserted` or `unanchored` (a partial export with no trusted anchor, and nothing else wrong).

How the field is narrowed down:

| What changed | What fails | `fields` |
|---|---|---|
| `hash` only | hash (the signature still matches the content) | `hash` |
| `signature` (any member) | signature, with the hash intact | `signature` |
| `seq` / `prev_hash` / `chain_id` | hash + signature + seq / prev_link / chain_id | `seq` / `prev_hash` / `chain_id` (+ `signed content`) |
| any other hashed member | hash + signature | `signed content`: the frozen format has no per-field digests, so the receipt is located but not the member |
| content edited and the hash recomputed without the key | signature at that receipt; prev_link at the next one | `signature` |
| a receipt moved, deleted or a copy inserted | seq + prev_link at the first position out of place; the receipt itself is intact | `[]`; the diagnosis names the operation |
| a forged receipt inserted (linked and hashed, but signed with another key) | signature at the forgery | `signature` |

chain_id and the seq base are taken by vote across the receipts and the envelope. A single edited value is blamed on itself, not on everything else.

`src/tamper.test.ts` covers all of this in two ways:

- **Exhaustive.** Every leaf of every receipt in a 14-receipt chain (all 14 flow events, with optional members) is edited in turn. Every member of every receipt is removed and added, and every checkable envelope member is edited.
- **Property tests** (fast-check, about 1,000 generated cases). They cover random edits, edits with the hash recomputed, rewriting the rest of the chain, swaps, deletions (with and without fixing the envelope), duplicate insertions and forged insertions.

Each case asserts that the break is detected, the exact position it is located at, and the diagnosis.

### Limits

- **Truncating the head and rewriting `length` and `head_hash`** leaves a valid, shorter chain. Here the "head" is the newest receipt (the end of the chain, highest seq), not seq 0: cutting receipts off the end can't be seen from the receipts that remain. Only a trusted point whose seq is at or after the first receipt cut off catches it: a verified TSA checkpoint, a head the verifier saw before, or the Stripe events kept as a second recorder. The tests show this both ways. Until the TSA checkpoint ships, describe this as "detects edits to any recorded receipt" (build plan cut order).
- **Some envelope members are not signed.** `exported_at`, the `checkpoints[].token_b64` values and `external_records[].ref` can't be checked by this package. `exported_at` is only checked to be no earlier than the last receipt.
- **RFC 3161 tokens are not verified yet.** `tsa_checkpoint` reports `skipped`; TSA is a Should item.
- **Mandate binding** (`mandate_binding` in the MCP 2026-07-28 output) is WS8's job, using `@spendwrit/mandates`.

## Verifier site (`sites/verifier`, not built yet)

When it is built, the Verifier will need:

- **This package bundled for the browser.** Verification runs client-side with WebCrypto, so the site holds no key (DECISIONS #10) and has no Worker CPU limit.
- **JWKS fetch.** Fetch the JWKS from the export's `jwks_uri`, which is public with CORS `*` and fetched without cookies. Pin the issuer origin (`expectedIssuer`) and the receipt and approver kids (`receiptKids`, `approverKids`), and refuse a `jwks_uri` on any other origin.
- **Input.** Paste or upload JSON, or open `GET /api/receipts/chain` from the buyer origin. Run `parseChainExport`, then `verifyChain`.
- **A per-receipt view.** One row per check, pass or fail, with `first_break` highlighted and the diagnosis in plain words. The demo needs "tamper one field → exact break" (design §2.4, video 1:20 to 1:35).
- **"Explain this receipt" network.** A `receipt_explainer` agent that reads the report and never decides validity itself.
- **Full conformance.** The Verifier is one of the five conforming origins (manifest, network, `links.json`, bridge page, BYOK, activity panel, lab).
- **Later.** RFC 3161 token verification for `tsa_checkpoint` (Should), and the Decision report page.

## Proposals (not made here; contracts and mandates are untouched)

1. **mandates: export the JWS helpers.** Export `verifyEs256`, `keyFromJwks`, `checkPinnedHeader` and `signEs256` from `@spendwrit/mandates` (or a `./jws` subpath) so receipts can drop its own short detached-JWS code in `src/jws.ts`. Today they are module-internal, and they return mandate reason codes.
2. **contracts (additive, wording only): define the approver-signature payload.** `receipt.json` says "signature over approved_action_digest" without naming the bytes. This package signs `spendwrit/approver_signature/v1:` followed by the 43-character digest string (domain separation, review of PR #14). WS4 should confirm, and the contract should say so.
3. **contracts: say how `inbox_passkey` is recorded.** A WebAuthn assertion (authenticatorData plus clientDataJSON) is not a detached JWS. Either the authority countersigns the digest after verifying the passkey (what this package assumes), or the contract adds a WebAuthn form.

## Tests and bench

| Command | What it runs |
|---|---|
| `npx vitest run --project unit packages/receipts` | `src/*.test.ts`: the golden round trip against the contracts fixtures (hashes, `approved_action_digest`, placeholder signatures refused, re-signed and re-sealed chains, schema validation, MCP 2026-07-28 output schema, the invalid fixtures), JWS pins, JWKS, the export, and tamper location (exhaustive plus property) |
| `node packages/receipts/bench/run.mjs` | ES256 sign and verify CPU in Node and local workerd; see BENCH.md |
