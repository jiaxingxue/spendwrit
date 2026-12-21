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

P1 and P2 are proposals only. Contracts stay as approved in #2 until Chris approves a Tier B change PR.
