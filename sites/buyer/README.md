# SpendWrit Buyer Desk (`sites/buyer`, WS7)

The submitted site: the purchasing desk of the fictional Juniper Bakery Co. Sandbox only,
no real money; all sample data is synthetic. Cloudflare Pages project `spendwrit-buyer`:
static files in `public/` plus same-origin Pages Functions (DECISIONS S3).

Day 3 skeleton: shell, pinned runtime with the write-confirm patch, network, manifest and
public files, plus the judge-path surfaces: synthetic-data banner, labelled persona switch on
the authority's signed session, the six-step guided demo with "Reset demo", and the Conformance
lab (`/lab`, below). Day 5: BYOK straight from the browser (AI model settings), `/llm/default`
(site-funded default model with budget, reserve and limits) and the `/api/*` header allowlist.
Not here yet: approver
inbox, zero-key replay.

## Layout

| Path | What |
|---|---|
| `runtime/vendor/` | Pinned agentic-web runtime (`c664b0f`) with the SpendWrit patch. Protected. See [`runtime/PATCH.md`](runtime/PATCH.md) and [`runtime/write-confirm.patch`](runtime/write-confirm.patch) |
| `network/spendwrit_buyer.hocon` | Network source (design §2.2): `front_desk` + `requisition_agent`, `quote_collector`, `policy_explainer`, `receipt_explainer` |
| `src/actions/dispatch.js` | Site-action dispatch for the frozen contract `packages/contracts/site-actions/buyer-actions.json`. Protected |
| `public/persona.js` | Labelled persona switch. `POST /api/session {persona}` makes the authority sign the HttpOnly session cookie; `GET /api/session` reads it back; only a persona the authority confirmed is shown as acting; a failed switch re-reads the session and shows an error; without the authority (503) the persona shows as "unsigned" |
| `public/guided-demo.js` | Guided judge demo (design §1): six steps, step buttons that use the persona switch and the chat, "Reset demo" (`POST /api/session/reset`, a fresh sandbox run, then reload). Step 2's button asks for quotes when the assistant stopped before them, never twice. Step 6 has a second case, a split in other words, hidden while the outside decision check is off. Each case of step 6 is a box with its own quotes button, which works only for that case's own newest purchase; the two cases that buy flour also have their own "Reset demo". The prompts of steps 1, 2 and 6 match the scripted no-key fallback's `QUOTES_PROMPT` and `GUIDED_PROMPTS` (PR #27, `functions/llm/lib/script.ts`). A step stops if its persona switch fails |
| `src/server/forward.ts` | Pages Functions helper: forwards to the authority Worker binding with an explicit request-header allowlist (with MCP 2026-07-28's `Origin`, `Mcp-Method`, `Mcp-Name` and `Mcp-Param-*`) and the raw body (Stripe-Signature and Stripe-Version, and no cookie, only on `POST /api/stripe/issuing-authorization`; X-Slack-Signature and X-Slack-Request-Timestamp, and no cookie, only on `POST /api/slack/interactions`); answers 503 until WS4 binds it |
| `public/lab.html`, `lab.js`, `lab-checks.js` | Conformance lab (`/lab`, design §3.1): buttons for the seven MVP Profile 0.3 §6 checks and the four §6.7 errors, an activity panel and an exportable network log. Each check runs the runtime's own code (validator, peer gate, cycle check, call limits, consent, routing); see "Conformance lab" below |
| `public/lab-fixtures/` | Synthetic, deliberately invalid network for the "invalid network" case. Listed in no manifest |
| `public/activity-log.js` | The Buyer Desk's activity list: time, agent, action, model and result from the runtime's trace, plus what the trace does not hold: the visitor's own answers (consent, write dialog, approval), and each approval, denial and payment the purchase status sees happen, also one decided in Slack. Never a key, message or argument; the signed receipts stay the audit record |
| `public/agents-row.js` | The row of agents under the chat: names from the running network (a supplier's once it is contacted), states from the same trace as the activity list. It fetches nothing; `desk.css` hides the runtime's own cards |
| `public/reasons.js`, `public/quotes.js` | Reason codes in plain words, and a purchase's items and quotes (`GET /api/requests/{id}/purchase`) as the purchase status and the approval card show them. Display only |
| `public/activity.js` | The lab's activity panel: router per model call, origins contacted, consent, limits, errors; never a key |
| `src/consent/consent-card.js` | Consent card the runtime asks before each peer contact (`engine.onConsent`). Protected |
| `public/goods.js` | Goods received: on a paid purchase, the receiver confirms once that the goods arrived. The authority decides who may |
| `public/demo-test.js` | The guided demo's two supplier tests (step 6). A test goes only with the request its button sent, and only if the write dialog said "Test:". The authority checks it again |
| `public/inbox.js`, `public/purchase.js` | Approver inbox and purchase status. A decision or status is never guessed: with no clear answer the page reads the request's status and sends nothing again |
| `functions/` | `/api/*`, `/mcp`, `/llm/default/*` (`functions/llm/`, protected) and the two public key files (`../shared/keys.ts`). Never a BYOK proxy |
| `public/site.js`, `public/assistant.js` | Page script: the buyer-only persona switch and guided demo (`site.js`) on the page core shared with the other origins (`assistant.js`: runtime boot, settings, chat test IDs; `sites/shared/origin-build.mjs` copies it) |
| `public/settings.js` | AI model settings (BYOK), router names for the activity list; network guard. Also copied to the other origins, which use its `siteRouter` mode (no default model) |
| `scripts/build.mjs` | HOCON → `public/spendwrit_buyer.network.json` with the runtime's parser and validator; assembles `public/` |
| `public/` | Pages output: `index.html`, `site.js`, `styles.css` (shared with the other origins and the lab), `desk.css` (the Buyer Desk page's own look), `agent-manifest.json`, `spendwrit_buyer.network.json` (generated, committed), `links.json`, `bridge/`, `404.html` (no script, strict CSP; Pages serves it for unknown paths instead of `index.html`), `_headers` |

`public/runtime/`, `public/actions/`, `public/consent/` and `public/site-actions.js` are build output
(git-ignored copies of the protected sources).

## Commands (from the repository root)

```shell
npm run build --workspace sites/buyer    # compile the network and assemble public/
npm run check --workspace sites/buyer    # fail if the network JSON is stale or inconsistent
npx vitest run --project unit sites/buyer
npx vitest run --project conformance     # serves public/ locally with its _headers
cd sites/buyer && npx wrangler pages dev --ip 127.0.0.1 --port 8788   # after the build
SPENDWRIT_BUYER_URL=http://127.0.0.1:8788 npx playwright test
```

Edit `network/spendwrit_buyer.hocon`, never the generated JSON. The published network,
manifest and instructions are public by design (spec MVP Profile 0.3 §1.1): no budgets,
limits, approver identities, keys or personal data in them.

## Headers

`public/_headers`: CORS (`Access-Control-Allow-Origin: *`) only on `agent-manifest.json`,
the network JSON, `links.json` and `.well-known/*`; Pages adds it to every static asset by
default, so the HTML pages detach it. Strict CSP on HTML (`script-src 'self'`, Trusted
Types with the runtime's `agentify-website` policy, `connect-src 'self' https:` so a
visitor's own router is reached straight from the browser). `bridge/` stays framable.
`frame-src` on `/`, `/index.html`, `/lab` and `/lab.html` is `'self'` plus exactly the three
supplier bridge folders (Chris's choice on the PR #34 review), with no wildcards:
`https://spendwrit-supplier-{a,b,c}.pages.dev/bridge/` in production, and on a preview built for
`https://pr-<N>.spendwrit-pv-buyer.pages.dev` that PR's
`https://pr-<N>.spendwrit-pv-supplier-{a,b,c}.pages.dev/bridge/` only. `scripts/build.mjs`
writes them from `SITE_ORIGIN`, `.github/deploy/targets.json` and each supplier manifest's
`actions.bridge`; the committed `_headers` is the production build and `--check` keeps it so
(after a local preview build, `git checkout sites/buyer/public/_headers`).
The same build names the peer sites for its origin: a preview for PR <N> rewrites every supplier
and Verifier origin in the network (tools, `link_labels`), `allowed_peers`, `links.json` and
`index.html` to `https://pr-<N>.spendwrit-pv-<site>.pages.dev`, and refuses to build if any of
those files still names a production host or another PR's host. Production output is
byte-identical to the committed files (`src/preview-peers.test.ts`).

## Conformance lab (`/lab`)

| Button | What runs (pinned runtime) | Needs |
|---|---|---|
| 1 | `fetchManifest`, the network JSON: front desk + 4 agents, HTTPS | nothing |
| 2 | One `LlmClient.chat` on the active router (`/llm/default`, or the visitor's saved router) | `/llm/default` (PR #27) or a saved key |
| 3 | `engine.resolveMcp` → `McpClient.listTools` on the same-origin `/mcp`: `check_purchase_authority` | own origin in `allowed_peers` (P-WS7-1, #31) and the `AUTHORITY` binding (#30) |
| 4 to 6 | `runner.js` `dispatchToolCall` on the `links.json` supplier link: limits, consent card, exact-name fetch, validation, the peer's agents on the caller's router; 6 passes the private context shown on the page as `sly_data`, and the runtime's allow rules send none. When the visitor's own router is on the host Supplier B's manifest names (say both Otari), check 5 says the two cannot be told apart instead of failing | the supplier origins (#21) and a router |
| Invalid network | `engine._compile` on `lab-fixtures/lab_invalid_network.network.json`: the validator (with the duplicate-name patch) throws before a model client exists | nothing |
| Cycle | `engine.resolveRemote` for a network already in the call chain: `RemoteRegistry.checkCycle` throws `COMPOSITION_CYCLE` | nothing |
| Over budget | The message's third-party call budget spent with `consumeRemoteBudget` (the limits `engine.js` sets per message), then one more `dispatchToolCall`: skipped at the limit, before consent or contact | nothing |
| Denied origin | `engine.resolveRemote` to a host in no `allowed_peers`: the peer gate refuses it before any request | nothing |

Each error output shows a short label naming the reason, then the runtime's own message.

The suppliers' manifests (#21) declare `actions.bridge` (`./bridge/action-bridge.html`), and
after consent the runtime frames that bridge on the supplier's origin
(`registerRemoteActions`), so the pages' `frame-src` allows it (see Headers).

## BYOK: a visitor's own key

The AI model settings panel (`public/settings.js`) takes any OpenAI-compatible router base URL
(presets: Otari, OpenRouter, OpenAI, Anthropic's OpenAI-compatible endpoint), a model and a key.
The browser sends the key straight to that router as `Authorization: Bearer`; no SpendWrit
origin ever receives it (spec MVP Profile 0.3 §4; organisers' FAQ 18 Dec). The key is kept in
memory and this tab's `sessionStorage` only (the runtime's tab slots, so a reload keeps it),
never in `localStorage`, cookies or the URL; "Delete saved settings" removes every copy,
including anything the stock runtime panel saved earlier. A router on any SpendWrit origin is
refused after host normalisation (lowercase, IDNA as the URL parser maps it, trailing dots
removed, any port), and a fetch/sendBeacon/XMLHttpRequest guard refuses any request to a
SpendWrit host that carries a credential header or the key (in the URL, a header value or the body). After saving, the panel asks the router's `/models` once and says
plainly if the router blocks browser calls (DECISIONS S6); it never proxies.
`tests/e2e/byok.spec.ts` and `src/byok.test.ts` check all of this.

The runtime's own settings panel stays mounted but hidden (its slot sits in a `hidden` wrapper):
it would save profiles to `localStorage` (and, on loopback hosts, a cookie).

## `/llm/default`

`functions/llm/lib/handler.ts`: `POST /llm/default/chat/completions`, OpenAI wire format,
streamed or not. It forwards to `LLM_DEFAULT_BASE_URL` with `LLM_DEFAULT_KEY` and the model
`LLM_DEFAULT_MODEL` (server-side environment; nothing the visitor sends picks the upstream,
model or provider options; `max_tokens` is capped by `LLM_MAX_TOKENS`, default 1024). No request
header is forwarded. The body is rebuilt from an allowlist: text messages (system, developer,
user, assistant with function tool calls, tool), `type: "function"` tools, `tool_choice`,
`temperature`, `top_p` and `parallel_tool_calls`. Provider server tools (web search and the
like) and image, audio or file parts get a 400; every other field is dropped. Only
`Content-Type: application/json` is accepted (415 otherwise), and a browser `Origin` other than
the site's own gets 403, so another site cannot spend the budget from a visitor's browser. Budget (`functions/llm/lib/budget.ts`, a Durable Object, DECISIONS S7):
`LLM_BUDGET_TOTAL_MICROS` (default 25,000,000 = $25), of which `LLM_BUDGET_RESERVE_MICROS`
(default $10) is spendable only from `LLM_RESERVE_OPENS_AT` (default Sun 10 Jan 2027 00:00 PT); `LLM_VISITOR_DAILY_CALLS`
(default 40 per visitor hash per UTC day; the hash is an HMAC of the address and day, never the
address); `LLM_VISITOR_DAILY_MICROS` (default 1,000,000 = $1 per visitor hash per UTC day, counted
at settled cost: a call is refused when the visitor's settled spend plus their in-flight
reservations plus its own reservation would pass it, and gets the same quota-out reply);
`LLM_GLOBAL_CALLS_PER_MINUTE` (default 60). Each call reserves its worst case, never less than
`LLM_CALL_RESERVE_MICROS` (default $0.005), and is settled with the router's reported
`usage.cost`, or token prices (`LLM_PRICE_INPUT_MICROS_PER_MTOK`, `..._OUTPUT_...`) if set. A
stream the visitor aborts, a call that times out or loses its connection after it may have been
sent, an upstream timeout status (408, 504, 524) and an answer that breaks while read are all
settled at the request's worst case (the bytes of the exact body sent upstream as input tokens,
`max_tokens` as output) when prices are set, else at the reservation: a call the upstream may have billed is never refunded.
The 256 KiB cap applies both to the bytes received and to the body as re-serialised for the
upstream (a literal such as `1e20` is sent as 21 bytes, invalid UTF-8 as U+FFFD); a sent body over
it is a 413 before anything is reserved. Backstop for operators:
also set a hard credit limit on the `LLM_DEFAULT_KEY` key at the router (OpenRouter key limit),
so the budget ledger is never the only cap.

At any limit, with `X-SpendWrit-Simulate: budget-spent` (DECISIONS #12), or when the key, base
URL, model or the `LLM_BUDGET` binding is missing, it fails closed with HTTP 200 and an ordinary
assistant message: the guided demo's scripted step (`lib/script.ts`) or the exact quota-out text
(contracts `llm/default-endpoint.md`), never an `error` member. A real upstream failure, an upstream
402 or 429 (the key is out of credit or rate limited) included, is a 502 plain-text message; it is
refunded only when the upstream refused the call with a non-timeout status. It logs nothing.

Deployment: the `LlmBudget` Durable Object is exported by the `spendwrit-llm-budget` Worker
(`services/llm-budget`, whose `[vars]` set the budget limits, including `LLM_RESERVE_OPENS_AT`,
the fixed UTC time the reserve opens) and bound here as `LLM_BUDGET` (`wrangler.toml`,
`script_name`; previews bind `spendwrit-llm-budget-preview`, which has a $0 budget). The
per-call numbers for `anthropic/claude-haiku-5.5` are in `wrangler.toml` `[vars]`:
`LLM_MAX_TOKENS` 1024 and `LLM_CALL_RESERVE_MICROS` 135,000 ($0.135, the worst case of the
256 KiB request cap plus 1,024 output tokens at the 100k+ prices), with `LLM_PRICE_*` at that
higher tier. The model, `LLM_DEFAULT_MODEL = "anthropic/claude-haiku-5.5"`, is set only there,
in the production `[vars]`. The key and base URL come from the production deploy as Pages secrets
(`.github/SETUP.md`, #39); previews get no key and no model, so they answer only the no-cost replies.

