# Protocol version matrix

Source of truth for every protocol claim in docs, site copy and the Devpost text. The same data is in `versions.json`; `npm run claim-check` enforces it. Pinned versions only: never write "latest".

## Checked rules in brief

- Every sentence that mentions UCP, ACP, MCP, AP2, A2A, the spec profile or Web Bot Auth carries its pinned version (UCP 2026-08-25, ACP 2026-04-17, MCP 2026-07-28, AP2 v0.2, A2A 1.0.x, MVP Profile 0.3, Web Bot Auth -01).
- RFC 9421 and Web Bot Auth -01 are identity, not authority.
- The acquiring leg is "simulated" wherever it is named on a site or in the submission.
- Evaluation claims are scoped "in our harness".
- Say "detects edits to any recorded receipt". The word tamper-proof is banned unless the RFC 3161 TSA checkpoint ships. <!-- claim-check-ignore-line: names the banned word on purpose -->
- A line may opt out with an HTML comment marker, `claim-check-ignore-line:` followed by a reason. Only the "do not say" table below uses it.

## Pinned matrix

| Protocol | Exact version | Where used | Say |
|---|---|---|---|
| Open Agentic Web spec | MVP Profile 0.3 (`c664b0f`) | Conformance target for all five origins | SpendWrit conforms to the spec MVP Profile 0.3 (`c664b0f`) in our harness. |
| UCP | 2026-08-25, REST | Primary checkout on Suppliers A, B and C | SpendWrit implements UCP 2026-08-25 with its AP2 Mandates extension; AP2 v0.2 is now at FIDO. |
| UCP AP2 Mandates extension | inside UCP 2026-08-25 | Closed mandate `ap2.checkout_mandate` | The closed mandate is the AP2 Mandates extension of UCP 2026-08-25. |
| ACP | 2026-04-17 (beta) | Nowhere: not built. Only its types are in `packages/contracts` | ACP 2026-04-17 checkout is not built. |
| AP2 | v0.2 (now at FIDO) | Via the UCP extension only | AP2 v0.2 is now at FIDO; we use it through UCP 2026-08-25. |
| SD-JWT | RFC 9901 | Mandates (ES256, key binding) | Mandates are SD-JWT per RFC 9901. |
| JWS | RFC 7515 | Supplier-signed checkout and quotes, receipts | Quotes are signed as JWS per RFC 7515. |
| JCS | RFC 8785 | Canonical JSON for digests | Digests use JCS per RFC 8785. |
| OAuth RAR | RFC 9396 | Open mandate payload, in the `packages/mandates` library only: no site or service issues or uses one | Automatic reorders are not built. |
| HTTP Message Signatures with Web Bot Auth | RFC 9421; Web Bot Auth -01 (`draft-ietf-webbotauth-httpsig-protocol-01`, expires 2 May 2027), which also covers the key directory | Buyer back end to supplier requests; supplier admission | Requests are signed per RFC 9421 with Web Bot Auth -01; this proves identity, not authority. |
| MCP | 2026-07-28 | Remote read-only server at `<buyer>/mcp` | The authority server speaks MCP 2026-07-28, read-only. |
| A2A | 1.0.x Agent Card | Static card per supplier | Each supplier publishes an A2A 1.0.x Agent Card. |
| RFC 3161 TSA | RFC 3161 (Should) | Daily receipt-chain checkpoint | If shipped, a daily RFC 3161 checkpoint anchors the receipt chain. |
| AuthZEN | 1.0 (Should) | Thin evaluation endpoint on the authority service | If shipped, AuthZEN 1.0 exposes a thin evaluation endpoint. |
| Stripe Issuing | sandbox | Single-use and velocity cards, authorization webhook | Cards are Stripe Issuing sandbox cards; the acquiring leg is simulated. |
| QuickBooks Online | sandbox | Vendor, PurchaseOrder, Bill, attachment | Records go to a QuickBooks Online sandbox company. |
| Slack | free workspace app | Interactive approval card | Approval cards appear in a Slack free workspace. |
| Cedar | `@cedar-policy/cedar-wasm` 4.16.0, Worker only | Policy language | Policies are Cedar, evaluated server-side by `@cedar-policy/cedar-wasm` 4.16.0 in the Worker (version from the DECISIONS S1 spike, not pack section 6). |
| Not used | WebMCP, x402, Rekor | Nowhere | We do not use WebMCP, x402 or Rekor. |

## Wording that always applies

- "SpendWrit implements UCP 2026-08-25 with its AP2 Mandates extension; AP2 v0.2 is now at FIDO."
- RFC 9421 and Web Bot Auth -01 are identity, not authority. Authority comes from the signed mandate and the Cedar policy decision.
- The acquiring leg is "simulated" (sandbox, no real money).
- Evaluation numbers are scoped "in our harness", with the seed and sets named.
- "Detects edits to any recorded receipt." Use "tamper-evident" only with the same scoping; the stronger claim waits for the RFC 3161 checkpoint to ship.

## Do not say

Each row is deliberately marked so the checker skips it.

| Do not say | Say instead |
|---|---|
| "latest UCP", "UCP latest", "latest version of MCP" <!-- claim-check-ignore-line: banned wording quoted as a counter-example --> | The pinned version from the matrix. |
| "tamper-proof receipts" <!-- claim-check-ignore-line: banned wording quoted as a counter-example --> | "Detects edits to any recorded receipt". |
| "PCI compliant", "production-ready payments", "moves real money" <!-- claim-check-ignore-line: banned wording quoted as a counter-example --> | "Sandbox, no real money"; "simulated acquiring". |
| "RFC 9421 authorizes the agent" <!-- claim-check-ignore-line: banned wording quoted as a counter-example --> | "RFC 9421 identifies the agent; the mandate is the authority." |
| "we implement x402", "built on Rekor", "WebMCP support" <!-- claim-check-ignore-line: banned wording quoted as a counter-example --> | These are not used; say nothing or say they are not used. |
| "0 injection losses" with no scope <!-- claim-check-ignore-line: counter-example for the harness-scope rule, not machine checked --> | State the loss per $100 "in our harness". |

## Re-check dates

- 2 May 2027: `draft-ietf-webbotauth-httpsig-protocol-01` expires. Re-check its status and update this file and `versions.json`.
- Re-checked 30 Dec 2026: the key directory -00 individual draft expired on 28 Dec. The working group draft above replaces it, and the code already follows that draft. The description in `packages/contracts/schemas/quote-request.json` still names -00 (`docs/CONTRACT_CHANGES.md`, P3).
