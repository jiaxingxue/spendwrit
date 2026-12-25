# SpendWrit Buyer Desk (`sites/buyer`, WS7)

The submitted site: the purchasing desk of the fictional Juniper Bakery Co. Sandbox only,
no real money; all sample data is synthetic. Cloudflare Pages project `spendwrit-buyer`:
static files in `public/` plus same-origin Pages Functions (DECISIONS S3).

Day 3 skeleton: shell, pinned runtime with the write-confirm patch, network, manifest and
public files, plus the judge-path surfaces: synthetic-data banner, labelled persona switch on
the authority's signed session, and the six-step guided demo with "Reset demo". Not here yet:
BYOK settings panel and `/llm/default` (Day 5), activity panel (Day 6), Conformance lab,
approver inbox, zero-key replay.

## Layout

| Path | What |
|---|---|
| `runtime/vendor/` | Pinned agentic-web runtime (`c664b0f`) with the SpendWrit patch. Protected. See [`runtime/PATCH.md`](runtime/PATCH.md) and [`runtime/write-confirm.patch`](runtime/write-confirm.patch) |
| `network/spendwrit_buyer.hocon` | Network source (design §2.2): `front_desk` + `requisition_agent`, `quote_collector`, `policy_explainer`, `receipt_explainer` |
| `src/actions/dispatch.js` | Site-action dispatch for the frozen contract `packages/contracts/site-actions/buyer-actions.json`. Protected |
| `public/persona.js` | Labelled persona switch. `POST /api/session {persona}` makes the authority sign the HttpOnly session cookie; `GET /api/session` reads it back; only a persona the authority confirmed is shown as acting; a failed switch re-reads the session and shows an error; without the authority (503) the persona shows as "unsigned" |
| `public/guided-demo.js` | Guided judge demo (design §1): six steps, step buttons that use the persona switch and the chat, "Reset demo" (`POST /api/session/reset`, a fresh sandbox run, then reload). Steps 1 and 6's prompts match the scripted no-key fallback's `GUIDED_PROMPTS` (PR #27, `functions/llm/lib/script.ts`). A step stops if its persona switch fails |
| `src/server/forward.ts` | Pages Functions helper: forwards to the authority Worker binding; answers 503 until WS4 binds it |
| `functions/` | `/api/*` and `/mcp` only. No `/llm` route yet, and never a BYOK proxy |
| `scripts/build.mjs` | HOCON → `public/spendwrit_buyer.network.json` with the runtime's parser and validator; assembles `public/` |
| `public/` | Pages output: `index.html`, `site.js`, `styles.css`, `agent-manifest.json`, `spendwrit_buyer.network.json` (generated, committed), `links.json`, `bridge/`, `404.html` (no script, strict CSP; Pages serves it for unknown paths instead of `index.html`), `_headers` |

`public/runtime/`, `public/actions/` and `public/site-actions.js` are build output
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
