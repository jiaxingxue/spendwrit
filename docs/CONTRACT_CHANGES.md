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
| P-WS7-1 | 24 Dec | proposed in the WS7 BYOK PR (not applied) | Buyer `agent-manifest.json` `allowed_peers` (protected), WS11 check `checkBuyerRouterAndPeers` (`tests/support/checks.ts`), design §3 Peers row | List the buyer's **own** origin in `allowed_peers` as the origin of its MCP 2026-07-28 server (production `https://spendwrit-buyer.pages.dev`; on a preview, the build writes the `SITE_ORIGIN` it already uses for the absolute `/mcp` URL), and let the WS11 check accept exactly that one extra origin. See the note below. | Yes (additive; no third-party origin is added) | `sites/buyer` manifest + `scripts/build.mjs`, `tests/support/checks.ts`, design §3 Peers row | WS7 |

P1 and P2 are proposals only. Contracts stay as approved in #2 until Chris approves a Tier B change PR.

**P-WS7-1 note (the buyer's own `/mcp` and `allowed_peers`).** The pinned runtime (agentic-web `c664b0f`) runs every MCP 2026-07-28 server reference through the same per-hop peer gate as peer networks (`engine.js` `resolveMcp` → `_assertAllowedPeer`), so `policy_explainer` and `receipt_explainer` are refused the site's own `/mcp` today ("not in spendwrit_buyer's allowed_peers"). The spec intends this gate for MCP 2026-07-28 hops too (MVP Profile 0.3 §3.2 "Per hop policy": every additional peer or MCP-server hop repeats the origin-policy and consent checks), and the upstream skill at the pin says how a site uses its own server: "An MCP server ... List the MCP server's origin in `allowed_peers`" (MCP 2026-07-28 is what our `/mcp` serves) (`skills/agentify-website/references/network_design.md`, `references/bundle_and_hosting.md`). Consent is already skipped for a same-origin MCP 2026-07-28 server (`runner.js` `requiresThirdPartyApproval`), so listing it shows no card. Upstream HEAD (`287d599`, 24 Dec) has not changed this. The WS11 check now rejects any `allowed_peers` entry other than the suppliers and the verifier, so the fix needs that check to accept the site's own origin as well (and nothing else). Not chosen: a runtime patch exempting same-origin targets from the gate, which departs from upstream behaviour and widens the protected runtime patch.
