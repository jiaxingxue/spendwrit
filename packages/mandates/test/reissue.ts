/**
 * Re-issue a decoded F2 must-reject case as a real SD-JWT+KB. Test-only: unlike the library's
 * issuer, this writes whatever the case says (alg none, HS256, a float amount, no cnf, a
 * mismatched hash), because the point is to hand the verifier the real attack.
 *
 * Placeholders in the fixture are replaced, keeping every relationship the case states:
 * - the supplier's merchant_authorization and checkout_jwt are re-signed over the case's own
 *   payload bytes with a throwaway supplier key;
 * - checkout_hash is recomputed only if the fixture's hash matched its own checkout_jwt (F2-03
 *   keeps its foreign hash);
 * - cnf.jwk gets the throwaway holder key (kid, alg, use kept); a case without cnf stays without;
 * - the issuer JWT is signed as its header says: ES256 with the issuer key, `none` with an empty
 *   signature, HS256 as an HMAC keyed with the issuer's public JWK bytes;
 * - the KB-JWT keeps the case's aud, nonce and iat, gets a fresh sd_hash and the holder signature;
 *   a complete request whose mandate ended without a KB-JWT is re-issued without one.
 */
import { b64uDecode, b64uEncode, b64uEncodeText, fromUtf8, sha256B64u, utf8 } from "../src/encoding.js";
import { canonicalize } from "../src/jcs.js";
import { signEs256 } from "../src/jws.js";
import { makeDisclosure } from "../src/sd-jwt.js";
import type { TestKey } from "./helpers.js";

export interface CaseInput {
  mandate: {
    issuer_header: Record<string, unknown>;
    claims: Record<string, unknown>;
    key_binding: { header: Record<string, unknown>; claims: Record<string, unknown> };
  };
  checkout: Record<string, unknown> & { ap2: { merchant_authorization: string } };
  complete_request?: Record<string, unknown> & { ap2: { checkout_mandate: string } };
  context: { now: number; consumed_nonces: string[]; supplier_merchant_id: string; supplier_origin: string };
}

export interface ReissueKeys {
  issuer: TestKey;
  holder: TestKey;
  supplier: TestKey;
}

async function signAs(alg: unknown, signingInput: string, key: TestKey): Promise<string> {
  if (alg === "ES256") return signEs256(key.privateKey, signingInput);
  if (alg === "none") return "";
  if (alg === "HS256") {
    // The classic confusion: the verifier's public key bytes used as an HMAC secret.
    const secret = utf8(canonicalize(key.publicJwk));
    const hmac = await crypto.subtle.importKey("raw", secret as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return b64uEncode(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, utf8(signingInput) as Uint8Array<ArrayBuffer>)));
  }
  throw new Error(`reissue: no signer for alg ${String(alg)}`);
}

export function jwsHeaderKid(compactOrDetached: string): string {
  const header = JSON.parse(fromUtf8(b64uDecode(compactOrDetached.split(".")[0] as string))) as { kid: string };
  return header.kid;
}

export interface Reissued {
  presentation: string;
  checkout: Record<string, unknown>;
  completeRequest?: Record<string, unknown>;
}

export async function reissueCase(input: CaseInput, keys: ReissueKeys): Promise<Reissued> {
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

  // Supplier: detached signature over JCS(checkout without ap2), keeping the case's header bytes.
  const checkout = clone(input.checkout);
  const maHeader = checkout.ap2.merchant_authorization.split(".")[0] as string;
  const unsigned: Record<string, unknown> = { ...checkout };
  delete unsigned.ap2;
  const maInput = `${maHeader}.${b64uEncodeText(canonicalize(unsigned))}`;
  checkout.ap2 = { merchant_authorization: `${maHeader}..${await signAs("ES256", maInput, keys.supplier)}` };

  // Supplier: checkout_jwt re-signed over the case's own header and payload bytes.
  const claims = clone(input.mandate.claims);
  const fixtureJwt = claims.checkout_jwt as string;
  const [cjHeader, cjPayload] = fixtureJwt.split(".") as [string, string];
  const checkoutJwt = `${cjHeader}.${cjPayload}.${await signAs("ES256", `${cjHeader}.${cjPayload}`, keys.supplier)}`;
  const hashWasBound = claims.checkout_hash === (await sha256B64u(fixtureJwt));
  claims.checkout_jwt = checkoutJwt;
  if (hashWasBound) claims.checkout_hash = await sha256B64u(checkoutJwt);

  // Holder key in cnf (if the case has cnf at all).
  const cnf = claims.cnf as { jwk: Record<string, unknown> } | undefined;
  if (cnf) cnf.jwk = { ...cnf.jwk, x: keys.holder.publicJwk.x, y: keys.holder.publicJwk.y };

  // Issuer JWT: checkout_jwt and spendwrit as disclosures, the rest signed in the payload.
  const disclosures = [];
  const payload: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(claims)) {
    if (name === "checkout_jwt" || name === "spendwrit") disclosures.push(await makeDisclosure(name, value));
    else payload[name] = value;
  }
  payload._sd = disclosures.map((d) => d.digest).sort();
  const headerB64 = b64uEncodeText(JSON.stringify(input.mandate.issuer_header));
  // JSON.stringify (not JCS) keeps a float such as 4780.8 exactly as the case wrote it.
  const payloadB64 = b64uEncodeText(JSON.stringify(payload));
  const issuerJwt = `${headerB64}.${payloadB64}.${await signAs(input.mandate.issuer_header.alg, `${headerB64}.${payloadB64}`, keys.issuer)}`;
  const sdPart = `${[issuerJwt, ...disclosures.map((d) => d.encoded)].join("~")}~`;

  // KB-JWT: the case's claims with a real sd_hash, signed by the holder.
  const kbHeaderB64 = b64uEncodeText(JSON.stringify(input.mandate.key_binding.header));
  const kbPayloadB64 = b64uEncodeText(JSON.stringify({ ...input.mandate.key_binding.claims, sd_hash: await sha256B64u(sdPart) }));
  const kbJwt = `${kbHeaderB64}.${kbPayloadB64}.${await signAs(input.mandate.key_binding.header.alg, `${kbHeaderB64}.${kbPayloadB64}`, keys.holder)}`;

  const withoutKb = input.complete_request?.ap2.checkout_mandate.endsWith("~") ?? false;
  const presentation = withoutKb ? sdPart : `${sdPart}${kbJwt}`;
  if (!input.complete_request) return { presentation, checkout };
  const completeRequest = clone(input.complete_request);
  completeRequest.ap2 = { checkout_mandate: presentation };
  return { presentation, checkout, completeRequest };
}
