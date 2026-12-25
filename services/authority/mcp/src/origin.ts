/**
 * Which browser origins may call /mcp (MCP 2026-07-28 Streamable HTTP: servers MUST validate
 * Origin; a present, invalid Origin gets 403). The server is same-origin only: the buyer site's
 * own pages, never a supplier, the Verifier or any other site, and it sends no CORS headers.
 *
 *   - production: exactly BUYER_ORIGIN.
 *   - preview: BUYER_ORIGIN and its per-PR Pages aliases `https://pr-<N>.<buyer host>` (the CI
 *     preview deploys to branch pr-<N>, .github/scripts/deploy.mjs).
 *   - local: also http://127.0.0.1:<port> and http://localhost:<port> (`wrangler pages dev`).
 *
 * A request with no Origin (a non-browser MCP client such as an inspector, or curl) is allowed:
 * browsers always send Origin on a POST, so a missing Origin is not a cross-site page.
 */
export type OriginPolicy = (origin: string) => boolean;

export function originPolicy(buyerOrigin: string, deployment: string): OriginPolicy {
  const buyer = new URL(buyerOrigin);
  const exact = buyer.origin;
  const host = buyer.host.replace(/[.]/g, "\\.");
  const preview = new RegExp(`^https://pr-[1-9][0-9]{0,5}\\.${host}$`);
  const local = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}$/;
  return (origin) => {
    if (origin === exact) return true;
    if (deployment !== "production" && preview.test(origin)) return true;
    return deployment === "local" && local.test(origin);
  };
}
