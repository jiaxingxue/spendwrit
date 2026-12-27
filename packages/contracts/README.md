# @spendwrit/contracts

The Day 1 frozen contracts every SpendWrit workstream builds against (contract version **1.0.0**). Changing anything here after the freeze is a Tier B change that waits for Chris. All sample data is synthetic.

Pinned versions (never "the newest"): Open Agentic Web spec MVP Profile 0.3 (`c664b0f`), UCP 2026-08-25 with its AP2 Mandates extension, ACP 2026-04-17 (beta), AP2 v0.2, SD-JWT RFC 9901, JWS RFC 7515, JCS RFC 8785, OAuth RAR RFC 9396, RFC 9421 with Web Bot Auth -01 and key directory -00, MCP 2026-07-28, A2A 1.0.x.

## What is here

| Path | Contents |
|---|---|
| `schemas/*.json` | JSON Schema draft 2020-12, `$id` `https://spendwrit.dev/contracts/v1/<name>.json` (an identifier only, never fetched; relative `$ref`s resolve by file name too). 30 schemas: `common`, `money`, `reason-codes`, `requisition`, `policy-input`, `policy-outcome`, `quote-request`, `signed-quote`, `award`, `approval-card`, `closed-mandate-claims`, `open-mandate`, `checkout-session`, `ucp-checkout`, `ucp-complete-request`, `ucp-payment-handler`, `authorize-request`, `webhook-decision`, `receipt`, `chain-export`, `decision-request`, `decision-response`, `scenario`, `request-status`, `purchase-summary`, `write-ack`, `approval-action`, `kill-switch`, `api-error`, `llm-quota-out-reply`. |
| `catalogue/reason-codes.json` | Every reason code, its kind, the lattice level it raises to, owner and source in the design. Generated from `src/reason-codes.ts`. |
| `catalogue/currency-exponents.json` | ISO 4217 minor-unit exponents (JPY 0, USD 2, KWD 3). |
| `openapi/authority.yaml` | OpenAPI 3.1 for the authority API at `/api/*` plus `/.well-known/jwks.json`. `$ref`s the schemas. |
| `site-actions/buyer-actions.json` | The buyer manifest's site actions. **The `actions` member is copied verbatim into `agent-manifest.json`'s `actions` block** (no site serves an `actions.json`). `definitions[].register` is what `site-actions.js` passes to `actions.register()`; `destination` and `request_id` say what `execute` does. |
| `llm/default-endpoint.md` | `/llm/default` quota-out reply (HTTP 200 ordinary assistant message, exact text, no `error`, no cost) and the `X-SpendWrit-Simulate: budget-spent` test hook. |
| `mcp/tools.json` | MCP 2026-07-28 tool schemas for the stateless, read-only server at `/mcp`: `check_purchase_authority`, `get_mandate`, `verify_receipt`. Input and output schemas `$ref` contract `$id`s (one source for currency and ID patterns); the server inlines them when answering `tools/list`. `get_mandate` returns a claims summary and a presentation digest, never the replayable SD-JWT+KB; `dry_run` is always `true`. |
| `src/` | TypeScript types matching the schemas; `DecisionClient`, `Strictest` (signature only), `PolicyEngine`, `CheckoutCore` with UCP 2026-08-25 and ACP 2026-04-17 binding types. Import from `@spendwrit/contracts`. |
| `fixtures/` | Golden fixtures (valid and invalid for every schema) and the F2 must-reject file. See `fixtures/README.md`. |
| `SUMMARY.md` | One-page summary for approval. |

## Key rules the contracts enforce

- **Money** is `{ amount_minor: integer, currency: ISO 4217 }`. Floats are invalid everywhere (tests walk every file). Optional `exponent` must match the table, so JPY declared with 2 decimals fails.
- **Decision lattice** `APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK`; final = `strictest(rules, Jev)`; Jev can only raise. The policy-outcome schema enforces `outcome ≥ rules_outcome` and `outcome ≥ jev_outcome`.
- **Signatures: ES256 only.** Every decoded JWS/SD-JWT/KB-JWT header pins `alg` to ES256 (`common.json#/$defs/jws_alg`, `es256_jws_header`). Verifiers pin ES256 by configuration, never read the algorithm from the token, and reject `alg: none`, HS256 and any other value, and any `jku`, `jwk`, `x5u`, `x5c` or `crit` header; keys come only from the pinned JWKS by `kid` (F2-15, F2-16).
- **Idempotency**: every write sends `Idempotency-Key` = the browser-generated request ID and gets a `WriteAck` whose `receipt_id` is bound to it. After a timeout the client calls `GET /api/requests/{request_id}/status` and never resends.
- **Approval cards** carry only signed fields and gate data; the agent's note is collapsed and labelled "agent's note, not verified".
- **Closed mandates** are `ap2.checkout_mandate` SD-JWT+KB claims (AP2 v0.2 `vct`, `checkout_jwt`, `checkout_hash`, `iat`, `exp`, `cnf`) plus SpendWrit's `spendwrit` claims (nonce, quote hash, policy-decision digest, approver signature reference); lifetime at most 30 minutes (`exp − iat ≤ 1800`, not expressible in JSON Schema: WS2 and WS6 both check it). One nonce: the KB-JWT nonce equals `spendwrit.nonce`; there is no separate supplier challenge (F2-17).
- **Open mandates** are USD-only in 1.0.0 (both envelope amounts) and live at most 90 days (`exp − nbf ≤ 7,776,000`, library check in WS2, WS4, WS5).
- **Step-up**: the approval body carries no mode flags. Judge mode (and its labelled demo authenticator) is a server-side setting; every assertion is verified against a registered credential, and outside judge mode the demo authenticator is not registered, so step-up is never relaxed.
- **UCP passthrough**: unknown members are allowed where UCP 2026-08-25 is open; `ap2` and totals entries are strict, and nothing security-relevant is read from unknown members.
- **Webhook** decisions decline by default; an approve requires every check to pass inside 2 seconds and records the non-null mandate ID, request ID, consumed nonce, expected and observed merchant IDs, and mandate and authorized amounts. `default_applied` is true exactly for `WEBHOOK_DECLINE_TIMEOUT`/`ERROR`.
- **Card network marker** (P-WS5-5, additive): `webhook-decision.card_network` and `receipt.card_network` are `stripe_issuing_sandbox` or `simulated`. A receipt that has one always carries the fixed `card_network_label` with it (`"Stripe Issuing sandbox"` or `"Simulated card network"`, `CARD_NETWORK_LABELS` in `src/common.ts`), and UIs show that label verbatim. `simulated` means the SpendWrit simulated card network: no Stripe call, but the same webhook and every mandate check. Deployments choose the network by explicit configuration only, never as a fallback when Stripe fails.
- **Receipts** are hash-chained (`prev_hash`, `hash` over JCS) with `checks[]`, `approved_action_digest`, `approver_signature`, a version tuple (policy, model, runtime, contract) and the request ID.

## Using it

```ts
import type { DecisionClient, PolicyInput, CheckoutCore } from "@spendwrit/contracts";
import { OUTCOME_LATTICE, REASON_CODES } from "@spendwrit/contracts";
```

Validate with ajv 8 (`ajv/dist/2020`), `ajv-formats`, strict mode, and register the annotation keywords `x-unverified` (boolean) and `x-mapping` (object); see `test/helpers.ts`.

## Tests

`npx vitest run --project contracts` checks: every schema compiles under ajv strict; every valid fixture validates and every invalid fixture fails for its stated keyword and path; the generated JSON matches its typed TypeScript source; fixtures type-check (`satisfies`, plus `@ts-expect-error` negatives); OpenAPI parses, every `$ref` resolves and every write requires `Idempotency-Key`; site actions use only runtime-allowed schema keywords and point at same-origin OpenAPI operations; MCP 2026-07-28 tools are read-only; every referenced reason code exists; no float money anywhere; the F2 file is well-formed, schema-detectable cases fail the schemas and the rest are listed for the mandates library. No test uses the network.

Regenerate fixtures after editing `fixtures/*.ts`: `SPENDWRIT_WRITE_FIXTURES=1 npx vitest run --project contracts fixtures-sync`.
