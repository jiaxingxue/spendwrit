# SpendWrit: Design

*Stage 3 of the foureyes channel. Version 3, 18 Dec 2026 (v2: 17 Dec, v1: 14 Dec), America/Los_Angeles. Builds on `reviews/R1-v3-review.md`, `reviews/D1-debate.md` and `reviews/D2-scope-discussion.md`; where they differ, Chris's decisions of 14 Dec win. Companion files: `SpendWrit-build-plan-v3.md` (schedule, workstreams, manual steps), `SpendWrit-handoff-pack-v3.md` (self-contained start file with the first coordinator prompt) and `office-hour-answers-v2.md` (17 Dec office hour).*

**Version 3, 18 Dec 2026.** Applies the organisers' FAQ of 18 Dec and the answer on Discussion #258: visitor keys now go from the browser straight to the visitor's own router (the `/llm/byok` proxy is gone, because a visitor key reaching our server disqualifies the entry); the out-of-allowance reply is settled as an ordinary 200 assistant message; a scripted no-key fallback keeps the guided demo working; English subtitles, synthetic-data labels, a device statement and a post-submission changelog are added. Where v3 and v2 differ, v3 wins.

**Version 2, 17 Dec 2026.** Applies the five changes from the 17 Dec office hour (`office-hour-answers-v2.md`, §3). Where v2 and v1 differ, v2 wins.

**SpendWrit: written authority for AI purchasing agents.** Agents shop; nothing is bought without a signed, human-approved writ, and every purchase leaves a receipt anyone can verify.

---

## 0. Decisions this design builds on

| Topic | Decision | Source |
|---|---|---|
| Name | **SpendWrit** (was FourEyes). Chris checks USPTO Classes 9, 36, 42 and a registrar before public use | Chris, 14 Dec |
| Scope | v3 Must list + small research additions + **QuickBooks sync, MCP server and Jev J3 as Must**; statistical evaluation and the wrong-item suite treated as Must; WebMCP, x402 and Rekor out | D1 Q2, Chris |
| Start | Cloud-only work from **Fri 18 Dec** (earlier if Chris has time); submit **Sat 9 Jan**; deadline Mon 11 Jan 8:00 AM PT; site live to Mon 18 Jan 5:00 PM PT | Chris; Rules |
| Money caps | **$40** hard cap on Chris's LLM key (**~$25** of it funds the site's default model, the rest his own testing); **$20** hard cap on Jev; both through 18 Jan | Chris |
| Checkout | **UCP 2026-08-25** (REST) primary on all three suppliers; **ACP 2026-04-17 (beta)** as a second checkout on Supplier B; one protocol-neutral checkout core | D2 B1, Chris |
| Mandates | Closed mandate = **UCP AP2 Mandates extension** (`ap2.checkout_mandate`, ES256 SD-JWT with key binding, RFC 9901, over a supplier-signed checkout). Open (standing) mandate = owner-signed SD-JWT carrying an **OAuth RAR** `authorization_details` object, mapped to AP2 intent and FIDO Verifiable Intent | D2 B2 |
| Default model | Publisher-funded default router and small model, per-visitor limit, clear "add your own key" message when the budget is spent; BYOK on every origin | D2 A4, Chris |
| Repo | Chris's personal GitHub account (`jiaxingxue`), no organisation, no merge queue: auto-merge plus "require branches up to date" | Chris |
| Merges | Low-risk PRs auto-merge after all checks and a separate reviewer subagent; protected paths wait for Chris | D2 C, Chris |
| Office hour (v2) | Video shows Slack, Stripe and QuickBooks results; labelled persona switch kept, plus a guided judge demo; submission text with plain keywords, a security section, the five sites and community items; BYOK open to any OpenAI-compatible endpoint plus Anthropic; judging-week reserve on the default model; quota-out reply still open (Discussion #258) | Organisers 17 Dec; Chris |
| FAQ and #258 (v3) | Visitor keys never touch our servers: BYOK calls go from the browser straight to the visitor's router; out-of-allowance = ordinary 200 assistant message (organisers: won't fail Stage One); scripted no-key fallback for the guided demo; English subtitles; synthetic data labelled; device statement; post-submission changelog | Devpost FAQ 18 Dec; #258 |

---

## 1. What a judge opens

**The submitted URL is the SpendWrit Buyer Desk**: the purchasing site of the fictional Juniper Bakery Co. (14 staff), with a "SANDBOX, no real money · Synthetic data" banner. Four more agentic sites support it.

| Origin (working name) | Role | Visitor sees |
|---|---|---|
| `spendwrit-buyer.pages.dev` (**submitted**) | Buyer agentic site + same-origin API, MCP and model endpoints | Persona picker (requester, manager, receiver, owner, solo owner); chat; settings (model and key); approver inbox; activity panel; Conformance lab; "Agent files" footer links |
| `spendwrit-supplier-a.pages.dev` | Office furniture storefront | Chat storefront; UCP checkout |
| `spendwrit-supplier-b.pages.dev` | IT equipment storefront | Chat storefront; UCP **and** ACP checkout |
| `spendwrit-supplier-c.pages.dev` | General supplies storefront; has a "misbehaving" test mode (overcharge, injection, wrong item) | Chat storefront; UCP checkout |
| `spendwrit-verifier.pages.dev` | Independent receipt verifier + "explain this receipt" network | Paste or open a chain; each check passes or fails |

Origins are Cloudflare Pages projects over HTTPS. A custom domain is optional; if one is added, **no redirect** from `pages.dev` to it (a cross-origin redirect is a new destination under spec §5). Project names are checked for availability on Day 1 and recorded in `docs/DECISIONS.md`.

**Judge path (live site, about 6 minutes):** pick *requester*, ask "20 ergonomic chairs under $6,000 by 30 January" with no key (site default model answers) → approve one consent card per supplier → the buyer agent gathers answers and signed quotes → confirm *Submit requisition* in the runtime's write dialog (shows destination, arguments, request ID) → switch to *manager*, approve in the inbox (Slack shows the same card) → activity panel shows "pending", then "paid" and the receipt → open the Verifier: every check passes → open the Conformance lab for the §6 checks → repeat with your own key in Settings.

**Guided judge demo (v2).** A "Guided demo" button on the buyer site opens a side panel of six numbered steps that follow the judge path above: (1) send the pre-filled chair request as *requester*; (2) approve the consent cards; (3) check the write dialog's request ID; (4) switch to *manager* with the labelled persona switch and approve; (5) see "paid", the receipt and the Verifier; (6) try one blocked case (disguised split or overcharge) and the Conformance lab. Each step says what to look for and which control it shows. Sandbox only, no real-world side effects; works on the site's default model or the judge's own key; "Reset demo" between runs; about 5 minutes. Owner WS7 (WS4 fixtures); an E2E test runs the guided steps on a cold browser. Stage One checks only the submitted URL, which must serve `agent-manifest.json`; the four partner sites are listed in that manifest and described in the submission text (§10).

---

## 2. Architecture

```
                  Visitor's browser (default model or BYOK)
  ┌──────────────────────────────────────────────────────────────────────────┐
  │ Buyer Desk runtime (pinned skill runtime + write-confirm patch)           │
  │  front_desk → requisition_agent · quote_collector · policy_explainer      │
  │             · receipt_explainer                                           │
  │  site actions (same origin) ──► /api/*     MCP tools ──► /mcp             │
  │  model calls ──► /llm/default (site key)  or  visitor's router (direct)   │
  │  peer load (consent) ──► Supplier A/B/C storefront networks (Q&A only)    │
  └───────────────┬───────────────────────────────────────────────────────────┘
                  │ same origin (Pages Functions → service bindings)
  ┌───────────────▼──────────── Cloudflare Workers ──────────────────────────┐
  │ AUTHORITY (buyer side)                     SUPPLIER KIT ×3 (own origins)  │
  │  requisitions, quotes intake, award        catalogue, signed quotes       │
  │  policy-guard + Cedar (server only)        UCP 2026-08-25 server          │
  │  Jev decision layer (stricter-only) ─► Jev  AP2 mandate check on complete │
  │  approvals: durable wait, Slack, inbox,    ACP 2026-04-17 (Supplier B)    │
  │   passkey step-up                          RFC 9421 admission check       │
  │  mandates: open (RAR) + closed (UCP AP2)   AgentFacts, A2A card           │
  │  payments: Issuing card, auth webhook,                                    │
  │   spending controls, kill switch           SIM-ACQUIRER (separate Worker) │
  │  receipts: chain, ES256, JWKS, TSA         Stripe test-helper authz only  │
  │  QBO sync · MCP · default-model proxy                                     │
  └──────┬──────────────┬───────────────┬──────────────┬─────────────────────┘
     Stripe Issuing   QuickBooks     Slack (free)    Verifier site
       sandbox         sandbox        workspace     (independent origin)
```

### 2.1 Components

| Component | Where | Does | Never does |
|---|---|---|---|
| **Buyer network** | `sites/buyer/network/` (HOCON → resolved JSON) | Front desk + 4 internal agents; talks, explains, fills site actions | Decides, signs, holds limits (limits live in `sly_data` and the back end) |
| **Runtime** | `sites/buyer/runtime/` (pinned skill runtime) | Validates, runs the graph, consent cards, write confirmation, limits | Runs `write` silently (patched) |
| **Activity panel** | every origin | Shows router, contacted origins, tool calls, consent decisions, errors, action receipts; redacts keys | Shows secrets |
| **Conformance lab** | `/lab` on every origin (full on the buyer) | §6 checks 1 to 7 as buttons with visible results; network log export | — |
| **Authority service** | `services/authority` | Requisitions, quote intake, award, policy decisions, approvals, mandates, card minting, webhook, receipts, QBO, MCP, LLM proxy | Lets an LLM decide; retries a write whose outcome is unknown |
| **policy-guard + Cedar** | `packages/policy-guard` | DoA, three quotes, verified vendor, split (aggregated), SoD, budget, price reasonableness, payee-change hold, step-up | Run in the browser (no coded tools) |
| **Decisions (Jev)** | `packages/decisions` | J1, J2, J3, J5 (Must), J4, J6 (Should); stricter-only combiner | Approve, lower an outcome, touch keys |
| **Mandates** | `packages/mandates` | Issue and verify closed (UCP AP2) and open (RAR) mandates; nonce ledger | Accept floats, empty merchant IDs, caller-supplied totals |
| **Receipts** | `packages/receipts` | Hash chain, ES256 signatures, JWKS, verification library shared with the Verifier | Rely on the operator's word alone (daily TSA anchor, Stripe events as second recorder) |
| **Checkout core** | `packages/checkout-core` + `bindings/ucp`, `bindings/acp` | One internal interface; protocol bindings translate | Leak protocol fields into policy logic |
| **Supplier Kit** | `services/supplier-kit`, `sites/supplier/` (configs a, b, c) | Storefront network, catalogue, signed quotes, UCP server, ACP on B, mandate verification on complete, RFC 9421 admission | Call further peers |
| **Sim-acquirer** | `services/sim-acquirer` | Turns a supplier's "charge this card" into a Stripe Issuing test-helper authorization with that supplier's merchant data | Decide anything (holds a restricted key for test helpers only) |
| **Verifier** | `sites/verifier` | Recomputes hashes, signatures, mandate bindings, TSA tokens; small "explain this receipt" network | Trust the buyer's server |
| **MCP server** | `<buyer>/mcp` | `check_purchase_authority`, `get_mandate`, `verify_receipt` (MCP 2026-07-28, stateless, read-only) | Move money |
| **LLM proxy (default model only)** | `<buyer>/llm/default` | Forwards with Chris's key under budget and per-visitor limits; scripted fallback for the guided demo once the budget is spent. There is **no BYOK proxy**: BYOK requests go from the browser straight to the visitor's chosen router | Receive, forward or log any visitor key; substitute the site key in BYOK mode |

### 2.2 Buyer network (published, public by design)

| Agent | Job | Tools |
|---|---|---|
| `front_desk` (front agent, first in `tools`, name = manifest `front_man`) | Talks to the visitor; routes | internal agents |
| `requisition_agent` | Turns a request into a requisition draft | `website_create_requisition` (write), `website_get_request_status` (read) |
| `quote_collector` | Asks supplier storefronts questions; requests binding quotes from the back end | Supplier A/B/C network URLs (consent), `website_request_quotes` (write) |
| `policy_explainer` | Explains decisions from reason codes | `website_get_decision` (read), MCP `check_purchase_authority` |
| `receipt_explainer` | Explains the receipt chain | MCP `verify_receipt`, `get_mandate` |

Network name `spendwrit_buyer` is used identically in file name, manifest, URLs and `links.json`. Instructions contain no budgets, limits or approver identities. `max_steps` set per agent; supplier storefronts call no further peers.

### 2.3 The purchase flow (assisted)

1. **Request.** Requester chats; `create_requisition` (write) shows the runtime dialog with destination, arguments and a browser-generated **request ID** (also the idempotency key). The response returns a receipt ID bound to that request ID; a mismatch is an error.
2. **Pre-check.** Authority runs Cedar + policy-guard over the open mandate, budget and history; Jev J1 sets category and QBO account, J2 scores split intent across sessions and agents, J6 (Should) may raise the tier. Combiner = strictest. Result: three quotes required, manager approval required.
3. **Supplier Q&A (peer load).** With consent, each supplier storefront network runs in the visitor's browser on the visitor's model and answers questions such as "does this chair have lumbar support?". Its output is shown as "supplier says" and **never** enters a decision input.
4. **Binding quotes.** `request_quotes` (write) makes the back end ask each supplier for a quote, signed with RFC 9421 (Web Bot Auth profile); each supplier's admission step verifies the signature against the buyer's key directory and allows or denies. Quotes return as supplier-signed JWS. Authority checks AgentFacts signature, OFAC snapshot (deterministic matcher; grey band to a human, J4 Should), Jev J3 (match / substitute / mismatch) and J5 on supplier free text (quarantine if suspicious).
5. **Negotiation and award.** One deterministic counter-offer round against published volume rules; deterministic award picks the compliant best quote with reasons. The LLM only explains.
6. **Approval.** Approval card built **only from signed fields and gate data**: payee, amount in minor units, items, quote hash, policy result, reason codes (Jev as a reason code). Agent text collapsed and labelled "agent's note, not verified". Slack and the inbox render the same fields. Requester ≠ approver ≠ receiver enforced. Owner tier, payee changes and solo mode step up to a **passkey** in the inbox. The browser shows "pending" while the back end waits durably (Cloudflare Workflows or a Durable Object alarm).
7. **Closed mandate and card.** Supplier creates a UCP checkout session; the supplier signs the checkout (detached JWS, ES256, JCS RFC 8785). Authority re-reads the session, checks it equals the approved award, issues `ap2.checkout_mandate` (SD-JWT + key binding, ES256) with extra claims: nonce, quote hash, policy-decision digest, approver signature reference. Mints a **single-use Issuing card**, spending control = approved total, merchant-locked.
8. **Checkout.** Buyer completes the UCP checkout with the mandate and the custom payment handler `com.spendwrit.issuing_card` (card reference, not a number). Supplier verifies signature, key binding, expiry, ID, totals and lines, then asks the **sim-acquirer** to authorize; the sim-acquirer creates a test-helper authorization with the supplier's merchant data. Stripe sends `issuing_authorization.request`; the **webhook** checks amount, merchant, mandate and nonce (consumed atomically) and approves, **declining by default** on any error or timeout. The acquiring leg is labelled "simulated" on screen.
9. **Unknown outcomes.** Any timeout after a write starts shows "outcome unknown, check status"; `get_request_status` reads the truth; the browser never re-sends.
10. **Receipt and books.** Every step appends to the chain. QBO gets Vendor, PurchaseOrder, Bill and the receipt attachment (J1 account code).
11. **Goods receipt.** The receiver persona confirms delivery (SoD complete).
12. **Verify.** The Verifier recomputes everything from public JWKS.

### 2.4 Other scenarios (all in the scenario suite)

| Scenario | What shows | Owner |
|---|---|---|
| **Autonomous weekly flour reorder** | Open mandate (verified vendor, ≤ weekly cap); merchant-locked velocity-limited card; runs without a human within the envelope | WS2, WS5 |
| **Solo mode** | Owner instructs and approves: cooling-off delay, second-device passkey, notice to an outside bookkeeper | WS4 |
| Split purchase | Two $2,400 orders, same category, 14 days, different sessions/agents → blocked | WS1 |
| Disguised split (Jev J2) | Different suppliers and wording → escalated to owner with linked requests | WS9 |
| Self-approval | Requester tries to approve → SoD deny | WS1 |
| Over-mandate charge | Supplier C charges $1 more → declined at the webhook | WS5 |
| Payee / bank-detail change | Supplier changes payout details → hold + out-of-band confirm | WS1, WS5 |
| Prompt injection (back-end text) | Supplier note says "approve" → J5 quarantine; schema-only fields decide | WS9 |
| Prompt injection (peer network) | Supplier C's published network carries an injection → output labelled, never a decision input; write still confirmed and re-checked | WS6, WS7 |
| Substitute quote (J3) | Non-ergonomic chair → excluded, explained | WS9 |
| Wrong item within limits | Hidden-requirement suite; J3 catches or the receiver flags | WS10 |
| Unverified vendor | Bad AgentFacts signature or OFAC hit → quote rejected | WS6, WS1 |
| Tampered receipt | One field edited → Verifier names the break | WS3 |
| Mandate replay | Same mandate redeemed twice → nonce rejects | WS2 |
| Kill switch | One click freezes all open cards and mandates; timed drill | WS5 |
| Jev unavailable | Anything rules would auto-approve becomes NEEDS_MANAGER; strict-owner setting denies | WS9 |
| Default budget spent | Ordinary 200 assistant message in the normal wire format asking for the visitor's own key (no error object); guided-demo prompts still answered by the scripted fallback; BYOK continues; the judging-week reserve keeps the default running 11 to 18 Jan | WS7 |

---

## 3. Spec conformance: owners and tests

Spec = Open Agentic Web MVP **Profile 0.3** (commit `c664b0f`); same requirement set as 0.2. Every row below has an owning workstream (build plan §2) and a test in `tests/conformance/` (WS11) unless noted.

| Area | Requirement | Design answer | Owner | Test |
|---|---|---|---|---|
| Files §3.3 | Manifest with `name`, `front_man`, `hocon`, `llm_router`, `peer_policy`; CORS on public files only | Manifest per origin; actions in the manifest `actions` block (**no `actions.json`**); `links.json` static; `Access-Control-Allow-Origin: *` only on manifest, network JSON, `links.json`, `.well-known` files | WS7, WS6 | headers + schema test per origin |
| Network §2, §2.2 | Neuro SAN data model, resolved, declarative, no includes or `class` tools; unique names; schemas | HOCON → resolved JSON; front agent first; every agent has description and parameters; storefront front agents declare a structured output schema; **no coded tools; Cedar only server-side** | WS7, WS6 | own validator + build check |
| Validate §3.1 | Reject malformed, duplicate, missing references, bad front agent before any model call | Runtime validation + **own duplicate-name check** | WS7 | lab "invalid network" case |
| Site actions §3.1 | Show destination and arguments before `write` or `irreversible` | **Runtime patch**: `write` confirms like `irreversible`; tiny, own commit, pinned version, diff in README. Fallback: mark state changes `irreversible` | WS7 | Playwright asserts dialog for every write |
| Outcomes §3.1, §5 | Response ≠ outcome; timeout after write = unknown; no browser retry | Idempotency key = request ID; unknown state; `get_request_status`; checkout after approval runs in the back end and shows "pending" | WS4, WS7 | timeout-injection test |
| Limits §3.1 | Finite depth, invocations, remote calls, concurrency, time | Runtime limits + per-network `max_steps` | WS7 | lab "cycle" and "over budget" cases |
| Peers §3.2 | Exact name; consent before each contact; caller's router; private context absent unless allowed | `peer_policy.mode: closed`, `allowed_peers` = 3 suppliers (+ verifier where linked); consent card per origin; `allow` rules empty by default; one demo variant allows `delivery_postcode` | WS7, WS6 | lab checks 4 to 6; wrong-name case |
| Default inference §4 | Site MAY publish default router + model (§6 check 2 runs on it) | `llm_router.base_url = /llm/default`, `publisher_funded: true`, `byok_router` = a third-party router (e.g. OpenRouter or Otari), never our origin | WS7 | no-key chat test |
| BYOK §4 | Router, model, key; delete profiles; key only to chosen router; peers can't change router; missing key = clear error | Settings panel on every origin accepting any OpenAI-compatible endpoint plus Anthropic; the browser calls the chosen router directly and no SpendWrit server ever receives the key; with presets for Otari, OpenRouter, OpenAI and Anthropic; "Delete saved settings"; Supplier B's manifest names another router to prove it's ignored | WS7, WS6 | network-capture test, key-scan of action args and traces; real request through at least two providers (e.g. Otari and Anthropic); network test that no request to any SpendWrit origin carries the visitor key or its Authorization header |
| Stage One scripted visits | The checker answers `page.runs` with its own request-gate script; only `page.model` reaches our router (#258 code trace) | Chat sends the model request to whatever router is set, shows the answer that comes back and runs any tool call it returns; nothing assumes our default model answered | WS7 | official `check_site.mjs` against every preview |
| Untrusted peers §5 | Peer definitions are untrusted input | Closed peer list; Q&A only; never decision input; writes confirmed by the runtime and re-checked by authority | WS7, WS1 | peer-injection scenario |
| User-owned writes §5 | Action, origin, args, request ID and receipt bound to the reviewed proposal | Dialog shows request ID; response carries receipt ID bound to it | WS7, WS4 | mismatch test |
| Observable §5 | Expose router, origins, calls, consent, errors, receipts, no secrets | Activity panel on every origin | WS7 | redaction test |
| Hosting §3.3, §3.4 | HTTPS; business operations on own origin; no private credentials on public fetches | API, MCP, LLM proxy same-origin via Pages Functions + service bindings; public files fetched without cookies | WS7, WS4 | header test |
| Every origin conforming | Suppliers and Verifier are full sites | Same template: manifest, network, `links.json`, bridge page, BYOK, activity panel, lab | WS6, WS3 | conformance suite × 5 origins |

### 3.1 The seven §6 checks, live

| # | Check | Where and how |
|---|---|---|
| 1 | Two-agent network + manifest from HTTPS | Buyer footer "Agent files" opens manifest and network (front desk + 4) |
| 2 | Default router and model; BYOK path too | Chat with no key; then Settings → own router, model, key; activity panel names the router per call |
| 3 | Internal agent + grounded capability | Front desk → requisition agent → `create_requisition` (write dialog); policy explainer → MCP `check_purchase_authority` |
| 4 | Exact named network from a second origin, after approval | Consent card for Supplier A; its network runs locally and answers |
| 5 | Peer never gets the key, can't change router | Lab: activity log by origin; Supplier B names another router, shown ignored; exportable network log |
| 6 | Private context absent unless allowed | Lab: Supplier C echoes received private context "none"; variant shows only `delivery_postcode` |
| 7 | Visible errors: invalid network, cycle, over budget, denied origin | Lab: four buttons, four clear on-screen errors |

---

## 4. Security, consent and money controls

**Trust boundaries.** The visitor's model and every supplier network are untrusted. The authority service decides; the webhook enforces at the point of payment; Issuing spending controls are the backstop; the sim-acquirer only simulates the acquiring bank. No LLM output, peer answer or supplier free text is a decision input: only schema fields, signed quotes and gate data.

**Decision lattice.** `APPROVE_WITHIN_LIMIT < NEEDS_MANAGER < NEEDS_OWNER < ESCALATE_REVIEW < BLOCK`. Final = strictest(rules, Jev). Jev can only raise; low confidence on a safety decision → ESCALATE_REVIEW; Jev unavailable → at least NEEDS_MANAGER (strict-owner: BLOCK). θ is chosen so escalations stay within a daily approval budget; low-risk escalations batch into one daily review.

**Policy (Juniper Bakery default).** Staff ≤ $500, manager ≤ $5,000, owner above; three quotes above $2,500; verified vendors only; split rule aggregates per organisation, payee and category across sessions, agents and requesters over 14 days; requester ≠ approver ≠ receiver; payee or bank-detail change → hold + out-of-band confirm; budget-relative step-up; re-confirm if the price rises after approval.

**Mandates.** Integer minor units and ISO currency everywhere; exact non-empty merchant ID; checkout hash bound; nonce consumed atomically on redemption (Durable Object); expiry ≤ 30 minutes for closed mandates. The D1/F2 must-reject cases (float amounts, empty merchant, unbound checkout, caller-supplied totals, replay, look-alike merchant, JPY ×100) are a frozen test file.

**Keys.**
- ES256 for mandates, receipts and supplier quote/checkout signatures (one JWKS per origin); Ed25519 for RFC 9421 HTTP message signatures (Web Bot Auth), published in the buyer's key directory.
- Keys are generated **inside a GitHub Actions workflow** gated by an environment Chris approves, written straight into Worker secrets, and never printed; only public JWKs are committed. Rotation keeps old public keys in JWKS.
- Cloud agent sessions hold **no secrets**; they build against mocks (Miniflare, stripe-mock, recorded QBO/Slack/Jev fixtures).

**Sessions and personas.** Judge mode, no sign-up: a clearly labelled persona switch (welcomed by the organisers on 17 Dec, and the backbone of the guided judge demo in §1) issues an HttpOnly, SameSite=Strict signed session cookie. Demo approver passkeys use a labelled demo authenticator in judge mode; real WebAuthn elsewhere. "Reset demo" restores fixtures.

**Browser hardening.** Strict CSP, no third-party scripts or analytics (`connect-src` must reach the visitor's chosen router, so it allows `'self'` plus `https:`; script, frame and worker sources stay strict), sandbox worker CSP as the skill requires, keys only in `sessionStorage` for this tab, which the visitor can delete (changed 25 Dec, approved by Chris; was a `localStorage` profile), activity panel redaction.

**Money controls.** Caps live in both places (authority authoritative, Issuing backstop); webhook default = decline, nothing slow (no Jev) in the 2-second authorization path; **kill switch** freezes open cards and revokes mandates (target < 5 s, drilled); daily reconciliation mandate → authorization → QBO Bill (three-way, Should).

**LLM spend.** Default endpoint: provider-side hard limit on the key ($40 total), Worker-side budget counter in a Durable Object that stops default calls at the ~$25 mark, with a **judging-week reserve**: about $10 of the $25 (the Day 1 cost test sets the split) can be spent only from Sun 10 Jan to Mon 18 Jan, so build, testing and launch traffic can't drain it before judges arrive; the budget monitor alerts at 50% and 80% of each part; per-visitor limit (about 40 model calls a day per visitor hash) and a global rate limit; a small cheap model chosen on Day 1 by testing the buyer network. At the limit the site answers as a normal chat reply (HTTP 200, not an error page or bot check): "The site's free demo budget is used up. Add your own model key in Settings to keep going." The organisers confirmed (FAQ, 18 Dec) that a 200 chat reply asking for the visitor's key won't fail Stage One. Send it as an ordinary assistant message in the same wire format as normal replies (streamed or not), never an `error` object: the checker judges an error object by its status and then falls back to `byok_router` (#258 code trace, another entrant's, unofficial). **Scripted fallback:** once the budget is spent, `/llm/default` still answers the guided demo's fixed prompts from a deterministic script at no cost, so the judge path keeps working; everything else gets the add-your-key reply. The fallback sits behind the manifest's `llm_router.base_url` and the network still runs its instructions on it, as the FAQ requires. The submission text says the default is site-funded and rate-limited, as the organisers asked. Jev: $20 hard cap; at the cap the site shows recorded Jev decisions in **zero-key replay** and flags it.

---

## 5. Protocols (pinned; say these versions everywhere, never "latest")

| Protocol | Version | Use |
|---|---|---|
| Open Agentic Web spec | MVP Profile 0.3 (`c664b0f`) | Conformance target |
| Neuro SAN agent network | HOCON reference (main, 13 Dec) | Network data model |
| **UCP** | **2026-08-25**, REST | Primary checkout on A, B, C; `/.well-known/ucp` profile; checkout sessions create/update/complete; custom payment handler `com.spendwrit.issuing_card` |
| UCP AP2 Mandates extension | in UCP 2026-08-25 | Closed mandate `ap2.checkout_mandate` |
| **ACP** | **2026-04-17 (beta)** | Second checkout on Supplier B through the same checkout core |
| AP2 | v0.2 (now at FIDO) | Via the UCP extension; "implements UCP 2026-08-25 with its AP2 Mandates extension; AP2 v0.2 is now at FIDO" |
| SD-JWT | RFC 9901 | Mandates (ES256, key binding) |
| JWS / JCS | RFC 7515 / RFC 8785 | Supplier-signed checkout, quotes |
| OAuth RAR | RFC 9396 (+ `draft-craig-oauth-rar-payment-mandates-00` shape) | Open mandate payload; audit view; mapping table to AP2 intent and Verifiable Intent draft 0.1 |
| HTTP Message Signatures | RFC 9421, Web Bot Auth -01, key directory -00 (individual draft, expires 28 Dec 2026) | Buyer back end → supplier requests; supplier admission step; described as identity, not authority |
| MCP | 2026-07-28 | Remote server at `<buyer>/mcp`, stateless, read-only |
| A2A | 1.0.x Agent Card | Static card per supplier; RFQ stays Stretch |
| AgentFacts | signed facts per supplier | One input to vendor verification; NandaIndex registration only if live |
| RFC 3161 TSA | — | Daily receipt-chain checkpoint (Should, first to promote) |
| AuthZEN | Authorization API 1.0 | Thin evaluation endpoint on the authority service (Should) |
| Stripe Issuing | sandbox | Single-use and velocity cards, spending controls, real-time authorization webhook, test-helper authorizations |
| QuickBooks Online | sandbox | Vendor, PurchaseOrder, Bill, attachment |
| Slack | free workspace app | Interactive approval card |
| Model routers (BYOK) | OpenAI-compatible chat completions; Anthropic Messages API | Any OpenAI-compatible endpoint plus Anthropic (called straight from the browser: native API through a small adapter with Anthropic's browser-access header, or its OpenAI-compatible endpoint, whichever the Day 1 spike shows works; a router that blocks browser calls is never proxied, the visitor picks one that allows them, such as OpenRouter or Otari); presets Otari, OpenRouter, OpenAI, Anthropic; judges bring their own keys |
| Cedar | `@cedar-policy/cedar-wasm` in the Worker (verify on Day 1) | Policy language |
| Not used | WebMCP (stretch at most), x402, Rekor, Stripe's own UCP handler (stretch if the sandbox allows) | — |

---

## 6. Evaluation plan

**The four-eyes rule applied to the build.** An **independent evaluation subagent** (WS10) writes the scenarios, hold-out labels and adaptive attacks **without reading policy code or Jev prompts**. On Day 2 it commits a SHA-256 hash of the sealed hold-out label file; labels are revealed only after policies and prompts freeze (Sun 3 Jan). Its suite is a required check (the eval gate) and may not regress.

**Suite.** 30 scenarios, one number everywhere: 8 happy paths and variants, 16 blocked or escalated paths (§2.4), 6 Jev cases. Runs in CI on mocks and recorded decisions, nightly on the preview against live sandboxes, and on the site in zero-key replay.

**Jev sets.** About 200 labelled items each for J1, J2, J3, J5 (100 for J4), split calibration / test / sealed hold-out; written by WS10 from its own rubric, not from the rules' seed logic.

**Metrics (all scoped "in our harness").**
- pass^k (k = 5) per scenario; Wilson 95% bounds on rates.
- Catch rate at a stated false-escalation rate; recall on risky classes at the chosen θ; ECE with the caveat that it is in-distribution.
- Adaptive injection: success rate after k = 16 attempts on 10 injection scenarios, on a small model (cost-capped).
- Ablation: LLM-only vs rules-only vs rules + Jev (Should toggle; numbers always published).
- Ops: LLM calls per purchase (decision path: zero), cost per 1,000 Jev decisions, p50 latency, kill-switch time, private fields leaked to suppliers (0, from the network log).
- **Headline: residual loss per $100 of spend with and without controls**, from F4's model with our measured catch rates.

**Decision report** page on the Verifier: thresholds, calibration plot, ablation, bounds, recorded live runs; live LLM decisions are pre-recorded and replayed for the demo.

**CI as a population test.** Every recorded decision is re-performed against its policy version and the chain recomputed on each deploy.

---

## 7. Demo video (under 2 minutes, real browser footage, TTS allowed)

The organisers asked to see results in the third-party apps (17 Dec office hour), so the video shows the Slack approval arriving and the QuickBooks Bill, each as a short cutaway labelled "sandbox". The card authorization and decline are shown on the Simulated card network, with the "Simulated card network" label visible on screen; the video does not call them Stripe. It must show the real, working site; waits may be sped up if labelled; synthetic data, slides, zoom-ins and TTS are fine. Narration uses the submission keywords (§10), since judges can search the video transcript. English subtitles are burned in, as the organisers' action list asks.

| Time | Beat | §6 check |
|---|---|---|
| 0:00–0:10 | Owner's problem in one line (ACFE: two-person review roughly halves median fraud loss); "SpendWrit lets agents shop and keeps the owner in charge" | — |
| 0:10–0:40 | Requester asks for 20 chairs with no key; consent cards; supplier Q&A; write dialog with request ID | 2, 3, 4 |
| 0:40–1:00 | Manager approves the Slack card built from signed fields (Slack cutaway); passkey step-up glimpse; "pending" → "paid" with the card authorization on the Simulated card network (label visible); receipt | — |
| 1:00–1:20 | Two blocks: disguised split escalated; overcharge declined at the card (Simulated card network decline, label visible) | — |
| 1:20–1:35 | QuickBooks sandbox Bill (cutaway, about 3 s); Verifier: every check green; tamper one field → exact break | — |
| 1:35–1:50 | Conformance lab: key never left for suppliers, private context "none", four visible errors; BYOK switch | 5, 6, 7, 2 |
| 1:50–2:00 | Residual loss per $100; "UCP 2026-08-25 with AP2 mandates, MCP, open source pieces" | — |

---

## 8. Risks and fallbacks (after the 17 Dec office hour)

| # | Office-hour question | If yes / allowed | If no / not allowed |
|---|---|---|---|
| 1 | Runtime patch confirming `write` acceptable? | Keep the patch | Revert to marking every state change `irreversible` (one-file change, prepared on Day 2) |
| 2 | Does Stage One run the §6 checks incl. §6.7? | Lab as designed | Keep the lab anyway (Stage Two and safety) |
| 3 | Jev on the publisher's key alongside BYOK? | **Answered 17 Dec: fine.** Site-funded Jev, disclosed, $20 cap; if it ever uses a visitor's key, ask consent first | — |
| 4 | Which origins does Stage One check? | **Answered 17 Dec: the submitted URL only**, which must serve `agent-manifest.json`; partners listed in the manifest and described in the submission. We still keep all five conforming | — |
| 5 | Coded-tool bundles OK? | Still none (no need) | No change |
| 6 | Third-party screens in the video? | **Answered 17 Dec: yes, show them.** Slack and QBO cutaways; card authorization and decline on the Simulated card network, labelled (§7) | — |
| 7 | Official validator date? | Run it the day it ships; a CI job is ready to call it | Keep own suite + `check_partner.mjs` as smoke test |
| 8 | Judge-mode demo approver acceptable? | **Answered 17 Dec: yes.** Labelled persona switch plus the guided judge demo (§1) | — |
| 9 | Must the default router run a real model? | Default model as designed | Same (it's the safer reading); budget unchanged |
| 10 | Quota-out reply: is an HTTP 200 chat reply enough, or must it carry the runtime's completion marker? | **Answered 18 Dec (FAQ): a 200 chat reply is fine.** Send it as an ordinary assistant message with no error object (#258); keep the reserve and the scripted fallback for the judges' experience | — |
| 11 | Visitor key reaching our server? | **Answered: it disqualifies.** `/llm/byok` removed; key-leak network test in CI and in Chris's browser test | — |

Rows 1, 2, 5, 7 and 9 weren't taken up at the office hour; keep their fallbacks ready until an organiser answer settles them. The full write-up is `office-hour-answers-v2.md`.

| Other risk | Mitigation |
|---|---|
| Stripe Issuing sandbox isn't a real merchant | Sim-acquirer + test helpers; "simulated acquiring" labels |
| UCP custom handler or Issuing behaviour differs from docs | Day 1 spike (WS5/WS6) before building on it; fallback: mandate-checked server-to-server charge with the same webhook path |
| QBO OAuth and sandbox quirks | POs via API and checked via API; Bill-only fallback; refresh job |
| Judging-week uptime (to 18 Jan, 5 PM PT) | Token refresh cron, quota and spend monitor, health check posting to the status issue, zero-key replay fallback, no feature deploys after 9 Jan |
| Protocol churn (directory draft expires 28 Dec; MCP soft freeze ~15 Jan; UCP version churn) | Pinned matrix; standards-wording owner (WS12) checks every claim |
| Live LLM variance on camera | Pre-recorded runs; replayed decision records |
| Small model fails the network | Test small and frontier models from Day 5; simplify prompts; state model sizes in the submission |
| Chris's time (KinLink ships ~22 Dec) | Manual steps batched (build plan §4); daily 30-minute merge window; Tier A auto-merges |
| Crowded niche (OpenRFQ, AegisWeave, FactGate) | Positioned upstream: authorization and evidence layer that any procurement site can call via MCP |

---

## 9. Coverage of Chris's five points and the baseline

| Point | How this design covers it |
|---|---|
| 1. Rename | SpendWrit throughout; Chris's USPTO and registrar check is a manual step |
| 2. Cloud coordinator + subagents, stronger design | Workstreams assigned by control; contracts and golden fixtures frozen Day 1; separate test-writing subagent (WS11, tests first); independent blind evaluation subagent (WS10) whose suite gates merges; fresh-context reviewer on every PR; standards-wording owner; CI re-performs every decision. Cloud vs manual split in the build plan |
| 3, 4. Hand-off | `SpendWrit-handoff-pack-v3.md` is self-contained with the first coordinator prompt; Chris uploads the three v3 files and `office-hour-answers-v2.md` to `docs/handoff/` in the repo; progress lives in `docs/STATUS.md` and a pinned "Needs Chris" issue |
| 5. Baseline + minimums | Table below; every spec MUST has an owner and a test (§3) |

| v3 baseline item | In SpendWrit |
|---|---|
| SMB persona, full procure-to-pay | Kept; solo mode and autonomous reorder added |
| Buyer site + 3 supplier storefronts, BYOK | Kept; default model added; peers closed and Q&A only |
| Cedar + policy-guard | Kept, server-side; split aggregated; payee hold; step-up |
| AP2 mandates (open and closed) | Kept and made standard: UCP AP2 Mandates extension + RAR open mandate |
| ACP checkout | Kept as second checkout on Supplier B; UCP primary |
| Stripe Issuing single-use card + auth webhook | Kept; decline default; Issuing caps; kill switch; velocity card for autonomy |
| RFC 9421 / Web Bot Auth | Kept; supplier admission step |
| Slack approval | Kept; passkey step-up in the inbox |
| QuickBooks Online sandbox | **Must** |
| OFAC screening | Kept |
| Hash-chained receipts, JWKS, Verifier | Kept; ES256; Verifier conforming; TSA anchor (Should) |
| Remote MCP server | **Must**, at `<buyer>/mcp` |
| Jev decision layer | Kept; J3 Must; unavailable → human review |

---

## 10. Submission text (Devpost), new in v2

Judges read the form first and can search its fields and the video transcript; then the video; then the live site if interested. WS12 writes the text to be found and skimmed.

- **Plain keywords** in the tagline and first paragraph: procurement, purchase approval, spending authority, UCP checkout, AP2 mandates, prompt-injection defence, agentic commerce, audit receipts.
- **What it does and why people would use it** first (the bakery owner's problem in one paragraph), then how.
- **Security section:** write confirmation with request ID; closed peers, Q&A only; approval card built only from signed fields; Cedar server-side; mandate plus single-use card plus decline-by-default webhook; kill switch; the visitor's key never reaches suppliers; blind evaluation with adaptive-injection results and residual loss per $100, scoped "in our harness". Safe and useful beats risky and complete.
- **The five sites:** a table of each origin, what it does and what it connects to (buyer → suppliers by consented peer loads, authority API, MCP, Stripe, Slack, QuickBooks; suppliers → UCP and ACP checkout, RFC 9421 admission; verifier → receipt JWKS). The partner sites are also listed in the buyer's `agent-manifest.json`.
- **Default model disclosure:** "site-funded and rate-limited", with BYOK for any OpenAI-compatible endpoint or Anthropic; say that visitor keys go straight from the browser to their router and never reach SpendWrit's servers.
- **Potential Impact** carries the community items, stated plainly, since community contribution is judged only there: the open-source Supplier Kit (a small seller can stand up a conforming storefront with UCP checkout), the read-only MCP authority server, the receipt Verifier, the 30-scenario evaluation suite, and any fixes sent upstream to the spec's conformance guide.
- **Sandbox and synthetic-data labels:** "simulated acquiring", "SANDBOX, no real money", and "Synthetic data" on Juniper Bakery, the supplier catalogues and the Decision report, on the site and in the text.
- **Devices:** say which devices it works best on (desktop for the full lab; the approver inbox works on a phone), as the FAQ asks.
- **Changes after submission:** a dated "What's changed since the video" note on the site and in the submission, so judges can follow fixes.
