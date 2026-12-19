# @spendwrit/contracts

The Day 1 frozen contracts every SpendWrit workstream builds against (contract version **1.0.0**). Changing anything here after the freeze is a Tier B change that waits for Chris. All sample data is synthetic.

Pinned versions (never "the newest"): Open Agentic Web spec MVP Profile 0.3 (`c664b0f`), UCP 2026-08-25 with its AP2 Mandates extension, ACP 2026-04-17 (beta), AP2 v0.2, SD-JWT RFC 9901, JWS RFC 7515, JCS RFC 8785, OAuth RAR RFC 9396, RFC 9421 with Web Bot Auth -01 and key directory -00, MCP 2026-07-28, A2A 1.0.x.

## What is here

| Path | Contents |
|---|---|
| `schemas/*.json` | JSON Schema draft 2020-12, `$id` `https://spendwrit.dev/contracts/v1/<name>.json` (an identifier only, never fetched; relative `$ref`s resolve by file name too). 28 schemas: `common`, `money`, `reason-codes`, `requisition`, `policy-input`, `policy-outcome`, `quote-request`, `signed-quote`, `award`, `approval-card`, `closed-mandate-claims`, `open-mandate`, `checkout-session`, `ucp-checkout`, `ucp-complete-request`, `ucp-payment-handler`, `authorize-request`, `webhook-decision`, `receipt`, `chain-export`, `decision-request`, `decision-response`, `scenario`, `request-status`, `write-ack`, `approval-action`, `kill-switch`, `api-error`. |
| `catalogue/reason-codes.json` | Every reason code, its kind, the lattice level it raises to, owner and source in the design. Generated from `src/reason-codes.ts`. |
| `catalogue/currency-exponents.json` | ISO 4217 minor-unit exponents (JPY 0, USD 2, KWD 3). |
| `openapi/authority.yaml` | OpenAPI 3.1 for the authority API at `/api/*` plus `/.well-known/jwks.json`. `$ref`s the schemas. |
| `site-actions/buyer-actions.json` | The buyer manifest's site actions. **The `actions` member is copied verbatim into `agent-manifest.json`'s `actions` block** (no site serves an `actions.json`). `definitions[].register` is what `site-actions.js` passes to `actions.register()`; `destination` and `request_id` say what `execute` does. |
| `mcp/tools.json` | MCP 2026-07-28 tool schemas for the stateless, read-only server at `/mcp`: `check_purchase_authority`, `get_mandate`, `verify_receipt`. Output schemas `$ref` contract `$id`s; the server inlines them when answering `tools/list`. |
| `src/` | TypeScript types matching the schemas; `DecisionClient`, `Strictest` (signature only), `PolicyEngine`, `CheckoutCore` with UCP and ACP binding types. Import from `@spendwrit/contracts`. |
| `fixtures/` | Golden fixtures (valid and invalid for every schema) and the F2 must-reject file. See `fixtures/README.md`. |
| `SUMMARY.md` | One-page summary for approval. |

## Key rules the contracts enforce

- **Money** is `{ amount_minor: integer, currency: ISO 4217 }`. Floats are invalid everywhere (tests walk every file). Optional `exponent` must match the table, so JPY declared with 2 decimals fails.
- **Decision lattice** `APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK`; final = `strictest(rules, Jev)`; Jev can only raise.
- **Idempotency**: every write sends `Idempotency-Key` = the browser-generated request ID and gets a `WriteAck` whose `receipt_id` is bound to it. After a timeout the client calls `GET /api/requests/{request_id}/status` and never resends.
- **Approval cards** carry only signed fields and gate data; the agent's note is collapsed and labelled "agent's note, not verified".
- **Closed mandates** are `ap2.checkout_mandate` SD-JWT+KB claims (AP2 v0.2 `vct`, `checkout_jwt`, `checkout_hash`, `iat`, `exp`, `cnf`) plus SpendWrit's `spendwrit` claims (nonce, quote hash, policy-decision digest, approver signature reference); lifetime at most 30 minutes.
- **Webhook** decisions decline by default; an approve requires every check to pass inside 2 seconds.
- **Receipts** are hash-chained (`prev_hash`, `hash` over JCS) with `checks[]`, `approved_action_digest`, `approver_signature`, a version tuple (policy, model, runtime, contract) and the request ID.

## Using it

```ts
import type { DecisionClient, PolicyInput, CheckoutCore } from "@spendwrit/contracts";
import { OUTCOME_LATTICE, REASON_CODES } from "@spendwrit/contracts";
```

Validate with ajv 8 (`ajv/dist/2020`), `ajv-formats`, strict mode, and register the annotation keywords `x-unverified` (boolean) and `x-mapping` (object); see `test/helpers.ts`.

## Tests

`npx vitest run --project contracts` checks: every schema compiles under ajv strict; every valid fixture validates and every invalid fixture fails for its stated keyword and path; the generated JSON matches its typed TypeScript source; fixtures type-check (`satisfies`, plus `@ts-expect-error` negatives); OpenAPI parses, every `$ref` resolves and every write requires `Idempotency-Key`; site actions use only runtime-allowed schema keywords and point at same-origin OpenAPI operations; MCP tools are read-only; every referenced reason code exists; no float money anywhere; the F2 file is well-formed, schema-detectable cases fail the schemas and the rest are listed for the mandates library. No test uses the network.

Regenerate fixtures after editing `fixtures/*.ts`: `SPENDWRIT_WRITE_FIXTURES=1 npx vitest run --project contracts fixtures-sync`.
