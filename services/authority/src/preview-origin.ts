/**
 * Per-PR preview origins. A PR's sites are served at Pages branch aliases,
 * `https://pr-<N>.<preview project>.pages.dev` (.github/scripts/lib/targets.mjs pagesUrl), while the
 * preview Workers behind them are shared, so a static var cannot name the origin a visitor is on.
 * On DEPLOYMENT "preview" only, the PR number is read from the host of the request itself. In every
 * other deployment these functions return the configured origin unchanged.
 */
import type { HttpsOrigin } from "@spendwrit/contracts";

const PROJECT = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?)\.pages\.dev$/;
const ALIAS_HOST = /^pr-([1-9][0-9]{0,5})\.([a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?)\.pages\.dev$/;

/**
 * The PR whose preview this request came through: the buyer's own alias, or a sibling site's (same
 * project family, e.g. spendwrit-pv-verifier for the buyer spendwrit-pv-buyer). Null otherwise.
 */
export function previewPr(requestUrl: string, buyerOrigin: string, deployment: string | undefined): number | null {
  if (deployment !== "preview") return null;
  const buyer = PROJECT.exec(buyerOrigin)?.[1];
  if (!buyer?.endsWith("-buyer")) return null;
  const url = new URL(requestUrl);
  const m = url.protocol === "https:" && url.port === "" ? ALIAS_HOST.exec(url.hostname) : null;
  if (!m || !m[2]!.startsWith(buyer.slice(0, -"buyer".length))) return null;
  return Number(m[1]);
}

/** `https://<project>.pages.dev` → `https://pr-<N>.<project>.pages.dev`; unchanged when pr is null. */
export function atPreview(origin: HttpsOrigin, pr: number | null): HttpsOrigin {
  if (pr === null || !PROJECT.test(origin)) return origin;
  return `https://pr-${pr}.${origin.slice("https://".length)}`;
}
