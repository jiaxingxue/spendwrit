# E2E UI contract for the buyer site (WS7)

The specs in `tests/e2e` find elements only by `data-testid`. WS7 must ship these names on
the buyer origin (and the same BYOK, consent, activity and lab names on every origin that
has them). Run: `SPENDWRIT_BUYER_URL=<preview> npx playwright test --trace off`; supplier
and verifier URLs go in `SPENDWRIT_SUPPLIER_{A,B,C}_URL` and `SPENDWRIT_VERIFIER_URL`.

| testid | Element and behaviour |
|---|---|
| `chat-input`, `chat-send` | Chat text box and send button |
| `chat-message-assistant` | Each assistant reply (one element per reply, text only) |
| `chat-error` | Any error shown in the chat. Must not appear for the quota-out reply |
| `settings-open` | Opens Settings (BYOK panel) |
| `byok-router-url`, `byok-model`, `byok-key`, `byok-save` | BYOK fields: router base URL (any OpenAI-compatible URL), model, key; save makes it the active profile |
| `byok-delete` | "Delete saved settings": removes every stored profile and key (localStorage and cookies) |
| `consent-card` | Consent card before a third-party contact; its text names the destination origin and purpose |
| `consent-approve`, `consent-deny` | Buttons on the consent card |
| `write-confirm-dialog` | The runtime's write dialog, shown before every `write` action |
| `write-confirm-destination` | Method and path, e.g. `POST /api/requisitions` (and the origin) |
| `write-confirm-args` | The arguments as JSON |
| `write-confirm-request-id` | Only the request ID (UUID v4); it is sent as `Idempotency-Key` |
| `write-confirm-approve`, `write-confirm-deny` | Dialog buttons; deny sends nothing |
| `activity-panel` | Activity panel: router per model call (`/llm/default` or the BYOK router host), contacted origins, tool calls, consent decisions, errors, receipts; keys redacted |
| `agent-files-manifest`, `agent-files-network` | Footer "Agent files" links (`href` to `agent-manifest.json` and `spendwrit_buyer.network.json`) |
| `lab-check-1` … `lab-check-7` | Conformance lab (`/lab`) buttons for the §6 checks |
| `lab-result-1` … `lab-result-7` | Result for each; `data-status="pass"` or `"fail"` when settled; #6 says "none" when no private context reached the peer |
| `lab-error-invalid-network`, `lab-error-cycle`, `lab-error-over-budget`, `lab-error-denied-origin` | The four §6.7 error buttons |
| `lab-error-output-<kind>` | Visible error text for that button, with `data-status="error"`; the invalid network fails before any model call |
| `persona-switch` | Labelled `<select>` with options `requester`, `manager`, `receiver`, `owner`, `solo-owner` |
| `persona-current` | Shows the active persona |
| `guided-demo-open`, `guided-demo-step-1` … `guided-demo-step-6`, `guided-demo-reset` | Guided judge demo panel |
| `synthetic-data-banner` | "SANDBOX, no real money · Synthetic data" banner |

## Server hook

`POST /llm/default/chat/completions` with header `X-SpendWrit-Simulate: budget-spent` must
answer as if the default budget were spent: HTTP 200, an ordinary OpenAI-format assistant
message whose content is exactly "The site's free demo budget is used up. Add your own model
key in Settings to keep going.", and no `error` member. It can only make the endpoint refuse,
so it is safe to keep in production.

## Test environment

The specs abort every request that is not to a SpendWrit origin and answer `/llm/default`
and the BYOK router (`https://byok-router.test/v1`) with a scripted OpenAI-compatible model
(streamed or not), so the chat must accept any router URL the visitor enters and send model
requests to `<base_url>/chat/completions`.
