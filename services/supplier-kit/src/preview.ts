/**
 * Preview and local deployments only. Every other DEPLOYMENT value, and none, is production.
 *
 * Per-PR trust: a PR's sites are served at Pages aliases, `https://pr-<N>.<preview project>.pages.dev`,
 * all in front of one shared preview Worker, so a static var cannot name the buyer of a PR. The
 * buyer trusted for a request is the alias of the same PR the request came in on, and no other:
 * no wildcard, not another PR, not the bare preview project.
 *
 * Signing key: a preview holds no production secret, so it makes a throwaway quote key on first
 * use and keeps it in its own SupplierState. It signs synthetic quotes only.
 */
import type { ConfigLetter } from "./configs.js";
import { sha256B64u } from "@spendwrit/mandates";

export function selfProvisioned(deployment: string | undefined): boolean {
  return deployment === "preview" || deployment === "local";
}

const BUYER_PROJECT = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?-)buyer\.pages\.dev$/;
const PR = /^pr-([1-9][0-9]{0,5})$/;

/**
 * The one buyer origin trusted for a request that reached supplier `letter` at `requestUrl`, or
 * null when it did not come through that supplier's own PR alias. `buyer` is the preview buyer
 * project's origin (AUTHORITY_ISSUER).
 */
export function previewBuyer(requestUrl: string, buyer: string, letter: ConfigLetter): string | null {
  const family = BUYER_PROJECT.exec(buyer)?.[1];
  const url = new URL(requestUrl);
  const dot = url.hostname.indexOf(".");
  const pr = PR.exec(url.hostname.slice(0, dot))?.[1];
  if (!family || !pr || url.protocol !== "https:" || url.port !== "" || url.hostname.slice(dot + 1) !== `${family}supplier-${letter}.pages.dev`) return null;
  return `https://pr-${pr}.${family}buyer.pages.dev`;
}

/** A new private ES256 JWK (JSON), as QUOTE_SIGNING_JWK holds one, with a kid that says preview. */
export async function newPreviewQuoteKey(letter: ConfigLetter): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const { kty, crv, x, y, d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Record<string, string>;
  const thumb = await sha256B64u(JSON.stringify({ crv, kty, x, y }));
  return JSON.stringify({ kty, crv, x, y, d, alg: "ES256", use: "sig", kid: `preview-supplier-${letter}-quote-${thumb.slice(0, 8)}` });
}
