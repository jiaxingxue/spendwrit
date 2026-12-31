# E2E UI contract for the buyer site (WS7)

The specs in `tests/e2e` find elements only by `data-testid`. WS7 must ship these names on
the buyer origin (and the same BYOK, consent, activity and lab names on every origin that
has them). If `sites/buyer` exists, `SPENDWRIT_BUYER_URL` must be set or every spec fails. Run: `SPENDWRIT_BUYER_URL=<preview> npx playwright test --trace off`; supplier
and verifier URLs go in `SPENDWRIT_SUPPLIER_{A,B,C}_URL` and `SPENDWRIT_VERIFIER_URL`.

| testid | Element and behaviour |
|---|---|
| `chat-input`, `chat-send` | Chat text box and send button |
| `chat-message-assistant` | Each assistant reply (one element per reply, text only) |
| `chat-error` | Any error shown in the chat. Must not appear for the quota-out reply |
| `settings-open` | Opens Settings (BYOK panel) |
| `byok-router-url`, `byok-model`, `byok-key`, `byok-save` | BYOK fields: router base URL (any OpenAI-compatible URL), model, key; save makes it the active profile |
| `byok-delete` | "Delete saved settings": removes every stored profile and key from localStorage, sessionStorage, IndexedDB, Cache Storage and cookies (checked again after a reload) |
| `consent-card` | Consent card before a third-party contact; its text names the destination host (e.g. Supplier A's configured host) and purpose |
| `consent-approve`, `consent-deny` | Buttons on the consent card |
| `write-confirm-dialog` | The runtime's write dialog, shown before every `write` action |
| `write-confirm-summary` | What the write does, in plain words, written by the page from the arguments |
| `write-confirm-destination` | Method and path, e.g. `POST /api/requisitions` (and the origin) |
| `write-confirm-args` | The arguments as JSON |
| `write-confirm-request-id` | Only the request ID (UUID v4); it is sent as `Idempotency-Key` |
| `write-confirm-approve`, `write-confirm-deny` | Dialog buttons; deny sends nothing |
| `activity-panel` | Activity panel: router per model call (`/llm/default` or the BYOK router host), contacted origins, tool calls, consent decisions, errors, receipts; keys redacted. On the Buyer Desk each row has a time, who, what, model and result, and the visitor's own answers |
| `agent-files-manifest`, `agent-files-network` | Footer "Agent files" links (`href` to `agent-manifest.json` and `spendwrit_buyer.network.json`) |
| `lab-check-1` … `lab-check-7` | Conformance lab (`/lab`) buttons for the §6 checks |
| `lab-result-1` … `lab-result-7` | Result for each; `data-status="pass"` or `"fail"` when settled. The specs never trust the badge alone: #3 must POST to the buyer's `/mcp`; #4 fetches Supplier A's `agent-manifest.json` and `spendwrit_supplier_a.network.json`, runs it on the visitor's router and shows the peer's reply text; #5 loads Supplier B and never contacts B's own router; #6 says "none" when no private context reached the peer |
| `lab-private-context-6` | On `/lab`, a JSON object of the private context check 6 holds back (field to value). No value may appear in the peer's model calls or supplier requests, so check 6 runs only the peer |
| `lab-error-invalid-network`, `lab-error-cycle`, `lab-error-over-budget`, `lab-error-denied-origin` | The four §6.7 error buttons |
| `lab-error-output-<kind>` | Visible error text naming the reason (invalid, cycle, budget/limit, denied), with `data-status="error"` and `data-reason="<kind>"`; the invalid network fails before any model call |
| `persona-switch` | Labelled `<select>` with options `requester`, `manager`, `receiver`, `owner` |
| `persona-current` | Shows the active persona |
| `guided-demo-open`, `guided-demo-step-1` … `guided-demo-step-6`, `guided-demo-reset`, `guided-demo-reset-status`, `guided-demo-reset-done` | Guided judge demo panel. `guided-demo-reset-done` is the line at the top after a reset that worked. `guided-demo-run-2` asks for quotes on the newest request, only while it is waiting for them. `guided-demo-reworded` (with `guided-demo-run-7`) is step 6's second case, hidden while the outside decision check is off; `outside-check-notice` under "Ask the Buyer Desk" says what that check is sent |
| `guided-demo-start` | "Start the guided demo" on the first screen: opens the same panel |
| `guided-demo-owner`, `guided-demo-run-11`, `guided-demo-run-12` | Step 6's purchase over $5,000: 11 sends the request, 12 switches to the owner and opens the approvals |
| `guided-demo-supplier-tests`, `guided-demo-run-9`, `guided-demo-run-10`, `guided-demo-run-13`, `guided-demo-run-14`, `purchase-test` | Step 6's three supplier tests (overcharge, supplier note, changed payout details and its switch to the owner), and the label on a purchase that was one. The write dialog of a test starts with "Test:" |
| `guided-demo-quotes-6`, `-7`, `-9`, `-10`, `-11`, `-13` | Step 6: asks for quotes on that case's own purchase, only while it is the newest and waits for them. Each case is a `.demo-case` box with `data-case`; what its buttons did is said in the box |
| `guided-demo-reset-10`, `guided-demo-reset-13` | Reset demo inside the two cases that buy flour; the fresh page opens at that case |
| `guided-demo-note-result` | The note case's result; it says that the order was paid only once it was |
| `verify-test` | Verifier: the signed receipts say the purchase was a supplier test |
| `chat-examples` | Example requests under the empty chat. Each fills `chat-input` and sends nothing |
| `agents-row`, `agents-own`, `agents-suppliers`, `agents-supplier`, `agent`, `agents-now` | The agents under the chat: this desk's own, then one group per supplier whose call has started. Each `agent` has `data-state` `ready`, `working`, `waiting` (it handed over), `finished` or `stopped`, also in words. `agents-now` tells a screen reader who works |
| `persona-session`, `session-details`, `persona-run` | Who is signed in, in plain words; and Technical details (closed) with the sandbox run ID |
| `about-demo` | "About this demo" (closed): the persona note, where messages go, and what is shown before an action |
| `approver-inbox`, `inbox-filter`, `inbox-refresh`, `inbox-status`, `inbox-cards` | Approver inbox: which cards to show, reload, a line on what is shown, the list. In the line: `inbox-decided` (the last decision made here) and `inbox-owner-needed` (a purchase that the manager can't approve) |
| `approval-card` | One card; `data-status` is `pending`, `approved`, `denied` or `expired`. Inside it: `approval-amount`, `approval-payee`, `approval-lines`, `approval-outcome`, `approval-reasons` (in words), `approval-need-by`, `approval-delivery`, `quotes` with one `quote` per supplier asked (`approval-no-quotes` if they could not be loaded, else `approval-scope`: what the approval covers), `approval-note` (closed, labelled "agent's note, not verified") and `approval-details` (closed: `approval-quote-hash`, signing key, `approval-codes`) |
| `approval-approve`, `approval-deny`, `approval-why-not` | Open the confirmation; disabled, with the reason, where the authority would refuse |
| `approval-request-id`, `approval-digest`, `approval-confirm`, `approval-cancel` | Confirmation: the `Idempotency-Key` and decision digest that will be sent; one press sends one decision |
| `approval-result`, `approval-check-status` | What the authority answered. With no clear answer the status is read; the decision is never sent again |
| `approval-payout-change`, `approval-payout-before`, `approval-payout-now`, `approval-payout-confirm` | A card held because the supplier's payout details changed: what they were and are, and the owner's tick that they checked with the supplier another way |
| `passkey-step`, `passkey-why`, `passkey-register`, `passkey-demo-note`, `passkey-result` | The owner's passkey, inside the confirmation of a card that needs one: why, set up a passkey on this device, what the demo does and doesn't show, and what went wrong. `approval-confirm` stays hidden until this run has a passkey |
| `purchase-status`, `purchase-list`, `purchase-empty`, `purchase-refresh`, `purchase-checked` | Purchases started in this tab, and when they were last read |
| `purchase`, `purchase-state`, `purchase-text`, `purchase-network`, `purchase-what`, `purchase-reasons`, `purchase-next`, `purchase-verifier`, `purchase-details`, `purchase-codes` | One purchase; `data-state` is the authority's state and `data-tone="good"` only once paid. The network label is the authority's response header. The link opens the Verifier with the request ID in the fragment |
| `goods`, `goods-waiting`, `goods-received`, `goods-request-id`, `goods-confirm`, `goods-cancel`, `goods-check-status`, `goods-result` | Goods received, on a paid purchase. `goods-waiting` is what everyone but the receiver sees; `goods-received` opens the confirmation and `goods-confirm` sends it, once. `guided-demo-run-8` (step 5) switches to the receiver and sends nothing |
| `verify-request-id`, `verify-run`, `verify-status`, `verify-again` | Verifier: the request ID that created the purchase, what the check found and when, and a new check |
| `verify-payout` | Verifier: the owner confirmed changed payout details before the purchase went on |
| `verify-earlier`, `verify-stopped` | Verifier: the receipts of earlier purchases, folded below those of the purchase asked about, with their own numbers; and the note on a receipt that stopped a purchase at checkout |
| `verify-passkey` | Verifier: whether the owner's passkey was needed and given |
| `verify-download`, `verify-nothing-stored` | Saves the receipts, public keys, result and time of the check as one file; the note that this site stores no receipts and no results |
| `verify-verdict`, `verify-outcome`, `verify-receipt` | `data-result="pass"` only if every check passed and the chain holds that request; what the receipts record (`data-outcome` `paid`, `not_paid`, `unknown`); one per receipt |
| `tamper-run`, `tamper-result` | Edits one amount on a copy in the browser and shows the break |
| `synthetic-data-banner` | "SANDBOX, no real money · Synthetic data" banner |

## Server hook

As `packages/contracts/llm/default-endpoint.md`: `POST /llm/default/chat/completions` with
`X-SpendWrit-Simulate: budget-spent` answers, streamed (`stream: true`, SSE) and not, HTTP 200,
an ordinary assistant message whose text is exactly `QUOTA_OUT_TEXT`, `finish_reason: "stop"`
and no `error` member. The UI test adds the header to the page's real `/llm/default` calls.

## Test environment

Traffic is captured at the BrowserContext level (pages, Web Workers, service workers) plus
WebSocket frames. The specs abort every request (and refuse every WebSocket) that is not to a
configured SpendWrit origin (`SPENDWRIT_*_URL`, else `https://spendwrit-<origin>.pages.dev`), and answer `/llm/default`
and the BYOK router (`https://byok-router.test/v1`) with a scripted OpenAI-compatible model
(streamed or not), so the chat must accept any router URL the visitor enters and send model
requests to `<base_url>/chat/completions`.
