# SpendWrit Buyer Desk (`sites/buyer`, WS7)

The submitted site: the purchasing desk of the fictional Juniper Bakery Co. Sandbox only,
no real money; all sample data is synthetic. Cloudflare Pages project `spendwrit-buyer`:
static files in `public/` plus same-origin Pages Functions (DECISIONS S3).

Day 3 skeleton: shell, pinned runtime with the write-confirm patch, network, manifest and
public files, plus the Conformance lab (`/lab`, below). Not here yet: BYOK settings panel and
`/llm/default` (Day 5), the chat's activity panel (Day 6), guided demo, approver inbox.

## Layout

| Path | What |
|---|---|
| `runtime/vendor/` | Pinned agentic-web runtime (`c664b0f`) with the SpendWrit patch. Protected. See [`runtime/PATCH.md`](runtime/PATCH.md) and [`runtime/write-confirm.patch`](runtime/write-confirm.patch) |
| `network/spendwrit_buyer.hocon` | Network source (design §2.2): `front_desk` + `requisition_agent`, `quote_collector`, `policy_explainer`, `receipt_explainer` |
| `src/actions/dispatch.js` | Site-action dispatch for the frozen contract `packages/contracts/site-actions/buyer-actions.json`. Protected |
| `src/server/forward.ts` | Pages Functions helper: forwards to the authority Worker binding; answers 503 until WS4 binds it |
| `public/lab.html`, `lab.js`, `lab-checks.js` | Conformance lab (`/lab`, design §3.1): buttons for the seven MVP Profile 0.3 §6 checks and the four §6.7 errors, an activity panel and an exportable network log. Each check runs the runtime's own code (validator, peer gate, cycle check, call limits, consent, routing); see "Conformance lab" below |
| `public/lab-fixtures/` | Synthetic, deliberately invalid network for the "invalid network" case. Listed in no manifest |
| `public/activity.js` | Activity panel: router per model call, origins contacted, consent, limits, errors; never a key |
| `src/consent/consent-card.js` | Consent card the runtime asks before each peer contact (`engine.onConsent`). Protected |
| `functions/` | `/api/*` and `/mcp` only. No `/llm` route yet, and never a BYOK proxy |
| `scripts/build.mjs` | HOCON → `public/spendwrit_buyer.network.json` with the runtime's parser and validator; assembles `public/` |
| `public/` | Pages output: `index.html`, `site.js`, `styles.css`, `agent-manifest.json`, `spendwrit_buyer.network.json` (generated, committed), `links.json`, `bridge/`, `404.html` (no script, strict CSP; Pages serves it for unknown paths instead of `index.html`), `_headers` |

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
`frame-src` allows `'self'` plus only the `/bridge/` folder of the three supplier origins the
network links, production `spendwrit-supplier-{a,b,c}.pages.dev` and preview
`*.spendwrit-pv-supplier-{a,b,c}.pages.dev` (CSP cannot spell `pr-<N>`), because the runtime
loads each peer's `actions.bridge` in a hidden frame after consent.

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
