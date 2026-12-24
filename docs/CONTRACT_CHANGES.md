# Contract changes

The contracts in `packages/contracts/` are frozen once Chris approves the Day 1 contracts PR. After that, any change to a schema, the authority OpenAPI, site-action or MCP 2026-07-28 tool schemas, the `DecisionClient` or checkout-core interfaces, the golden fixtures or the F2 must-reject file goes through this log **and** a Tier B PR (Chris reviews and clicks the `tier-b-approval` gate).

## How to propose a change

1. Add an entry below (newest last) in the same PR as the change.
2. Say who needs it, what changes, whether it is backward compatible, and which producers and consumers (build plan section 2.1) must update.
3. Bump the affected schema's `$id` version suffix when the change is not backward compatible.
4. The PR's reviewer checks every consumer listed still compiles and its tests pass.

## Log

| # | Date (PT) | PR | Contract(s) | Change | Compatible? | Consumers to update | Requested by |
|---|---|---|---|---|---|---|---|
| P1 | 20 Dec | proposed (none yet) | `catalogue/reason-codes.json` | Add `APPROVER_TIER_INSUFFICIENT` and `CURRENCY_UNSUPPORTED`; clarify `unit_amount` wording (minor units per unit). WS1 uses the closest existing codes until approved. | Yes (additive) | policy-guard, decisions, buyer UI copy | WS1 (#11) |
| P2 | 20 Dec | proposed (none yet) | `catalogue/reason-codes.json`, mandate schemas | Add `MANDATE_AUDIENCE_MISMATCH`, `MANDATE_MALFORMED`, `MANDATE_NOT_YET_VALID` and open-mandate codes; clarify `checkout_jwt` wording. WS2 uses the closest existing codes until approved. | Yes (additive) | mandates, authority, sim-acquirer, verifier | WS2 (#12) |
| P-WS5-1 | 22 Dec | proposed (WS5 PR) | `schemas/webhook-decision.json` | `merchant.network_id`, `name` and `category_code` describe what Stripe *observed*, but only admit synthetic values (`^SYNTH…`, ≤ 22 chars, 4 digits). An authorization from any other merchant can't be recorded as observed. Proposal: loosen the three observed fields to bounded strings (keep `expected_merchant_id` strict), or add `observed_raw`. WS5 records `SYNTHUNKNOWN` / `UNKNOWN` / `0000` placeholders (always a decline) until then. | Yes (loosening) | authority payments, receipts, verifier | WS5 |
| P-WS5-2 | 22 Dec | proposed (WS5 PR) | `schemas/receipt.json` (`subject`) | `subject` has no member for a kill-switch change, and `minProperties: 1`. Proposal: add `kill_switch_change_id` (`common.json#/$defs/id`). WS5 puts a `ksw_…` ID in `decision_id` until then. | Yes (additive) | authority payments, receipts, verifier | WS5 |
| P-WS5-3 | 22 Dec | proposed (WS5 PR) | `openapi/authority.yaml` | Add `POST /api/stripe/issuing-authorization` (`security: []`, authenticated by `Stripe-Signature`; 200 `{approved: boolean}` with a `Stripe-Version` header; 401 bad signature) so the webhook is in the contract. Add a sim-acquirer authorize *response* schema: `{status: approved \| declined, authorization_ref, simulated, synthetic}` or `{status: error, detail}`, the shape `services/supplier-kit` `parseAuthorizeResult` already reads. | Yes (additive) | authority payments, sim-acquirer, supplier-kit, conformance tests | WS5 |
| P-WS5-4 | 22 Dec | proposed (WS5 PR) | `schemas/request-status.json` (`state`) | No state fits a kill-switch *release*. Proposal: add `released`. WS5 acks a release with `received` until then (engage uses `frozen`). | Yes (additive) | authority, buyer UI | WS5 |

P1, P2 and P-WS5-1 to P-WS5-4 are proposals only. Contracts stay as approved in #2 until Chris approves a Tier B change PR.
