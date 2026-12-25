/**
 * Which browser origins may call /mcp (MCP 2026-07-28 Streamable HTTP: servers MUST validate
 * Origin; a present, invalid Origin gets 403). The server is same-origin only: the buyer site's
 * own pages, never a supplier, the Verifier or any other site, and it sends no CORS headers.
 *
 *   - production: exactly BUYER_ORIGIN.
 *     A missing or unknown deployment value gets the same strict rule.
 *   - preview: BUYER_ORIGIN and its per-PR Pages aliases `https://pr-<N>.<buyer host>` (the CI
 *     preview deploys to branch pr-<N>, .github/scripts/deploy.mjs).
 *   - local: also http://127.0.0.1:<port> and http://localhost:<port> (`wrangler pages dev`).
 *
 * A request with no Origin (a non-browser MCP client such as an inspector, or curl) is allowed:
 * browsers always send Origin on a POST, so a missing Origin is not a cross-site page.
 */
export type OriginPolicy = (origin: string) => boolean;

export function originPolicy(buyerOrigin: string, deployment: string | undefined): OriginPolicy {
  const buyer = new URL(buyerOrigin);
  const exact = buyer.origin;
  // Exact string comparison, no regex built from the configured host: the alias is the literal
  // prefix `https://pr-` + a PR number + `.` + the buyer host, and nothing else.
  const previewPrefix = "https://pr-";
  const previewSuffix = `.${buyer.host}`;
  const local = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}$/;
  const isPreviewAlias = (origin: string): boolean => {
    if (buyer.protocol !== "https:" || !origin.startsWith(previewPrefix) || !origin.endsWith(previewSuffix)) return false;
    const pr = origin.slice(previewPrefix.length, origin.length - previewSuffix.length);
    return /^[1-9][0-9]{0,5}$/.test(pr);
  };
  return (origin) => {
    if (origin === exact) return true;
    if (deployment === "preview" && isPreviewAlias(origin)) return true;
    return deployment === "local" && local.test(origin);
  };
}
