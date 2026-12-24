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
| P3 | 24 Dec | proposed (WS6 admission PR) | `schemas/quote-request.json` (`http_signature`), `SUMMARY.md` pins | Web Bot Auth is now the webbotauth WG draft draft-ietf-webbotauth-httpsig-protocol-01, which replaces both drafts the contracts pin (architecture -01, key directory -00). The draft requires the signed component to be the Signature-Agent member for the label, written `"signature-agent";key="sig1"`, with the header sent as a Dictionary (`sig1="<origin>"`). Proposal: say in `covered_components` and `signature_agent` that the fifth component carries `;key="<label>"` on the wire, and that `signature_agent` is the member value. Drop `x-unverified` from `tag` and `signature_agent`, since the WG draft confirms both. Note in `body` that it is sent as its JCS bytes, as the golden `content_digest` assumes. WS6 already signs and verifies this way; the stored metadata keeps the bare name, so it is schema-valid today. | Yes (descriptions only) | authority (WS4 signer), supplier-kit, conformance (WS11), standards matrix (WS12) | WS6 |
| P4 | 24 Dec | proposed (WS6 admission PR) | `catalogue/reason-codes.json` | Add `REQUEST_SIGNATURE_DENIED` (kind `system`, owner WS6): the supplier's RFC 9421 admission refused a UCP 2026-08-25 checkout write. Today only quotes have a code (`QUOTE_REQUEST_DENIED`), so checkout refusals carry the UCP 2026-08-25 message code `unauthorized` and the admission code in the message text, with no `reason_code`. | Yes (additive) | supplier-kit, authority (WS4 checkout client) | WS6 |

P1 to P4 are proposals only. Contracts stay as approved in #2 until Chris approves a Tier B change PR.
