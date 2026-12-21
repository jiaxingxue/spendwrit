/**
 * JWKS publication (RFC 7517) for /.well-known/jwks.json (authority OpenAPI `getJwks`, schema
 * `Jwks`). Receipts, mandates and approvals use separate kids in one buyer JWKS (DECISIONS #10);
 * old public keys stay after rotation so old receipts keep verifying. Only public members are
 * ever published.
 */
import type { HttpsOrigin, PublicJwk } from "@spendwrit/contracts";
import { PINNED_ALG, type Jwks } from "@spendwrit/mandates";
import { checkPublicEs256Jwk } from "./jws.js";

export const JWKS_PATH = "/.well-known/jwks.json";
export const JWKS_CONTENT_TYPE = "application/jwk-set+json";

/** Response headers for the public JWKS: any origin may read it, and it is fetched without cookies. */
export const JWKS_HEADERS: Readonly<Record<string, string>> = {
  "content-type": JWKS_CONTENT_TYPE,
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=300"
};

const ORIGIN = /^https:\/\/[a-z0-9.-]+$/;

/** The jwks_uri a chain export names for an issuer origin. */
export function jwksUriFor(issuer: HttpsOrigin): string {
  if (!ORIGIN.test(issuer)) throw new Error(`jwksUriFor: ${JSON.stringify(issuer)} is not a bare https origin`);
  return `${issuer}${JWKS_PATH}`;
}

/**
 * Build the published JWKS from public keys (current and retired). Each key must be an ES256 P-256
 * public key with a kid; kids must be unique; private members are refused. Output members are
 * whitelisted (kty, crv, x, y, alg, use, kid) so nothing else can leak into the file.
 */
export function buildJwks(keys: readonly PublicJwk[]): Jwks & { keys: PublicJwk[] } {
  if (keys.length === 0) throw new Error("buildJwks: at least one key is required");
  const seen = new Set<string>();
  const out: PublicJwk[] = [];
  for (const key of keys) {
    const checked = checkPublicEs256Jwk(key);
    if (!checked.ok) throw new Error(`buildJwks: ${checked.detail}`);
    if (typeof key.kid !== "string" || key.kid.length === 0 || key.kid.length > 128) throw new Error("buildJwks: every key needs a kid of 1 to 128 characters");
    if (seen.has(key.kid)) throw new Error(`buildJwks: duplicate kid ${JSON.stringify(key.kid)}`);
    seen.add(key.kid);
    out.push({ kty: "EC", crv: "P-256", x: key.x as string, y: key.y as string, alg: PINNED_ALG, use: "sig", kid: key.kid });
  }
  return { keys: out };
}

/** A Workers/Fetch Response serving the JWKS with the contract's headers. */
export function jwksResponse(jwks: Jwks): Response {
  return new Response(JSON.stringify(jwks), { status: 200, headers: { ...JWKS_HEADERS } });
}
