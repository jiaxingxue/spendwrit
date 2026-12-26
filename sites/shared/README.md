# Other origins: Supplier A/B/C storefronts and the Verifier (WS7 skeletons)

Four Cloudflare Pages projects next to the Buyer Desk (`sites/buyer`), one per origin in
design v3 §1. Sandbox only, no real money; all sample data is synthetic.

| Site | Pages project | Network (front agent) | Read actions | Functions forward to |
|---|---|---|---|---|
| `sites/supplier-a` | `spendwrit-supplier-a` | `spendwrit_supplier_a` (`storefront`) | `get_catalogue`, `get_supplier_facts` | `SUPPLIER_KIT` → `spendwrit-supplier-kit-a` |
| `sites/supplier-b` | `spendwrit-supplier-b` | `spendwrit_supplier_b` (`storefront`) | same | `SUPPLIER_KIT` → `spendwrit-supplier-kit-b` |
| `sites/supplier-c` | `spendwrit-supplier-c` | `spendwrit_supplier_c` (`storefront`) | same | `SUPPLIER_KIT` → `spendwrit-supplier-kit-c` |
| `sites/verifier` | `spendwrit-verifier` | `spendwrit_verifier` (`verifier_desk`) | `get_receipt_chain`, `get_receipt` | `RECEIPTS` → `spendwrit-authority` (GET only) |

What every one of them is:

- **Read-only to agents.** Storefronts are Q&A only (design §2.3 step 3): read actions
  only, no partner networks, no MCP server, no private-context allow rules,
  `allowed_peers: []`, `peer_policy.mode: closed`. The build refuses anything else.
- **No route can receive a visitor key.** There is no `/llm` route. Each manifest names a
  third-party HTTPS router that the browser calls directly, with `publisher_funded: false`.
  Supplier B names a different, foreign router on purpose (design §3 BYOK row, §6 check 5).
  The Functions in `forward.ts` forward a fixed list of paths and methods and drop
  credential headers. Every other path is a 404 (`public/404.html`, which has no script).
- **Connected through service bindings.** Production binds the production Worker, previews only
  its `-preview` Worker. Without a binding, every forwarded route answers 503 problem+json.
- **Public keys come from one place per deployment** (`keys.ts`, also on the Buyer Desk). A PR
  preview forwards `/.well-known/jwks.json` to its `-preview` Worker. Everywhere else only the
  committed file is served; a missing file, a preview key or a private key member is a 503.

The Verifier's `src/verify/` checks a purchase's receipts in the browser. It trusts only the keys
published by the buyer for its own address (production, or the same PR's preview), whatever the
export says. The build bundles it to `public/verify.js` with esbuild.

## Shared with the Buyer Desk, not copied

`origin-build.mjs` reuses `sites/buyer/scripts/build.mjs` (HOCON parser, validator and
network checks), the one pinned and patched runtime in `sites/buyer/runtime/vendor/`, the
action dispatch in `sites/buyer/src/actions/dispatch.js`, the page core and the styles.
The page core is `sites/buyer/public/assistant.js` (runtime boot, network guard, chat test IDs)
with `sites/buyer/public/settings.js` (AI model settings, BYOK straight from the browser). The
page script, `sites/shared/src/origin-site.js` (built to `public/site.js`), draws the AI model
settings panel and starts the chat; it has no persona switch, guided demo or activity panel.
These sites have no default model, so the chat runs only on a visitor's own key: the router
field starts with the router the manifest names (OpenRouter for A, C and the Verifier, Otari
for B), and the key goes from the browser only to the router the visitor saves, never to a
SpendWrit origin (`settings.js` refuses a SpendWrit router and guards every request to a
SpendWrit host, `spendwrit-pv-*` previews included). The runtime's own settings panel stays
hidden, since it would keep keys in localStorage.
`forward.ts` reuses the Buyer Desk's header scrubbing. The supplier routes forward their own explicit
allowlist (`SUPPLIER_FORWARDED_HEADERS`: the RFC 9421 Web Bot Auth and UCP 2026-08-25 headers the
Supplier Kit reads); the Verifier uses the Buyer Desk's `/api` allowlist.

## Files per site

| Path | What |
|---|---|
| `network/<network>.hocon` | Network source. Edit this, never the JSON |
| `src/actions/read-actions.json` | The manifest's `actions` block plus each action's definition and same-origin GET path (protected) |
| `public/agent-manifest.json`, `public/links.json`, `public/index.html` | Hand-written |
| `public/<network>.network.json`, `public/_headers`, `public/bridge/*`, `public/404.html` | Generated and committed; `--check` fails if they are stale. On the suppliers, `bridge/bridge-actions.js` shares the reads listed in `read-actions.json` `shared_with_buyer` with production's Buyer Desk only; a preview build names the same PR's Buyer Desk instead |
| `functions/` | Thin route files that call `sites/shared/forward.ts` |

## Commands (from the repository root)

```shell
npm run build --workspace sites/supplier-a   # or supplier-b, supplier-c, verifier
npm run check --workspace sites/supplier-a
npx vitest run --project unit sites/shared
npx vitest run --project conformance
```
