/**
 * Detached ES256 JWS (RFC 7515 Appendix F) for receipts and approver signatures, on WebCrypto only.
 *
 * The algorithm is pinned by configuration: the header must say ES256 (string compare, never used to
 * pick an algorithm), must name the key by kid, and must carry nothing outside {alg, kid, typ}, so
 * jku, jwk, x5u, x5c and crit are refused (contracts common.json#/$defs/es256_jws_header). Keys come
 * only from a pinned JWKS, selected by kid.
 *
 * JCS, base64url and the pinned-alg constants are reused from @spendwrit/mandates. Its compact-JWS
 * sign/verify helpers are module-internal there (not exported), so the few lines that build and check
 * a detached JWS live here; see README "Proposals".
 */
import type { PublicJwk } from "@spendwrit/contracts";
import { FORBIDDEN_HEADER_MEMBERS, PINNED_ALG, b64uDecode, b64uEncode, canonicalize, sha256B64u, type Jwks } from "@spendwrit/mandates";

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SHA256 = { name: "ECDSA", hash: "SHA-256" } as const;
const ALLOWED_HEADER_MEMBERS = ["alg", "kid", "typ"] as const;
const B64U_43 = /^[A-Za-z0-9_-]{43}$/;
const DETACHED = /^([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)$/;
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export type { Jwks };

/** A private ES256 key and the kid it is published under. Production keys come from Worker secrets. */
export interface Es256Signer {
  kid: string;
  privateKey: CryptoKey;
}

export type CheckOutcome = { ok: true } | { ok: false; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytes(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text) as Uint8Array<ArrayBuffer>;
}

/** The protected header SpendWrit writes: exactly {alg, kid}, matching the contracts fixtures. */
export function detachedHeader(kid: string): { alg: "ES256"; kid: string } {
  return { alg: PINNED_ALG, kid };
}

/**
 * Sign `payload` (UTF-8 text, e.g. a JCS string) and return `header..signature`: the payload is
 * detached and the verifier re-attaches it from the record.
 */
export async function signDetached(payload: string, signer: Es256Signer): Promise<string> {
  if (typeof signer.kid !== "string" || signer.kid.length === 0 || signer.kid.length > 128) throw new Error("signDetached: signer kid must be 1 to 128 characters");
  const headerB64 = b64uEncode(bytes(JSON.stringify(detachedHeader(signer.kid))));
  const signingInput = `${headerB64}.${b64uEncode(bytes(payload))}`;
  const signature = await crypto.subtle.sign(ECDSA_SHA256, signer.privateKey, bytes(signingInput));
  return `${headerB64}..${b64uEncode(new Uint8Array(signature))}`;
}

/** Check a public JWK is a usable ES256 verification key (EC P-256, no private members). */
export function checkPublicEs256Jwk(jwk: unknown): CheckOutcome {
  if (!isRecord(jwk)) return { ok: false, detail: "not a JWK object" };
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") return { ok: false, detail: "not an EC P-256 key" };
  if (jwk.alg !== undefined && jwk.alg !== PINNED_ALG) return { ok: false, detail: "alg is not ES256" };
  if (jwk.use !== undefined && jwk.use !== "sig") return { ok: false, detail: "use is not sig" };
  for (const member of PRIVATE_MEMBERS) {
    if (Object.prototype.hasOwnProperty.call(jwk, member)) return { ok: false, detail: `carries private member ${member}` };
  }
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string" || !B64U_43.test(jwk.x) || !B64U_43.test(jwk.y)) return { ok: false, detail: "malformed coordinates" };
  return { ok: true };
}

// Imported keys are cached by the key's RFC 7638 thumbprint (its content), never by the JWKS object:
// the kid is looked up in the JWKS passed on every call, so a JWKS changed in place (or a new object
// with the same keys) always resolves to the key material it holds now. Bounded, so untrusted JWKS
// input can't grow it without limit.
const KEY_CACHE_LIMIT = 256;
const keyCache = new Map<string, Promise<CryptoKey | string>>();

/** Empty the imported-key cache (benchmarks use it to measure a cold start). */
export function clearKeyCache(): void {
  keyCache.clear();
}

/** RFC 7638 JWK thumbprint of an EC key: base64url(SHA-256(JCS of {crv, kty, x, y})). */
export async function jwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): Promise<string> {
  return sha256B64u(canonicalize({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
}

/** Resolve exactly one ES256 key by kid from a pinned JWKS. Returns the key or a failure detail. */
export async function resolveKey(jwks: Jwks, kid: string): Promise<CryptoKey | string> {
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const matches = keys.filter((key) => key.kid === kid);
  if (matches.length !== 1) return `kid ${JSON.stringify(kid)} is ${matches.length === 0 ? "not in" : "ambiguous in"} the pinned JWKS`;
  const jwk = matches[0] as PublicJwk;
  const checked = checkPublicEs256Jwk(jwk);
  if (!checked.ok) return `key ${kid}: ${checked.detail}`;
  const thumbprint = await jwkThumbprint({ crv: jwk.crv as string, kty: jwk.kty as string, x: jwk.x as string, y: jwk.y as string });
  let pending = keyCache.get(thumbprint);
  if (!pending) {
    if (keyCache.size >= KEY_CACHE_LIMIT) keyCache.clear();
    pending = importPublic(jwk, kid);
    keyCache.set(thumbprint, pending);
  }
  return pending;
}

async function importPublic(jwk: PublicJwk, kid: string): Promise<CryptoKey | string> {
  try {
    return await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string, ext: true }, ECDSA_P256, false, ["verify"]);
  } catch {
    return `key ${kid} is not a valid P-256 point`;
  }
}

/**
 * Verify a detached JWS over `payload`. `expectedKid` is the kid the record names next to the JWS;
 * the header must carry the same kid, and only a kid in `allowedKids` may sign: being in the JWKS is
 * not enough (an empty or missing list fails closed). Never throws: any failure is returned with a
 * detail for the report.
 */
export async function verifyDetached(jws: unknown, payload: string, jwks: Jwks, expectedKid: unknown, allowedKids: readonly string[]): Promise<CheckOutcome> {
  try {
    if (!Array.isArray(allowedKids) || allowedKids.length === 0) return { ok: false, detail: "no allowed kids configured for this signature (fail closed)" };
    if (typeof jws !== "string") return { ok: false, detail: "jws is not a string" };
    const match = DETACHED.exec(jws);
    if (!match) return { ok: false, detail: "jws is not a detached JWS (header..signature)" };
    const [, headerB64, signatureB64] = match as unknown as [string, string, string];
    let header: unknown;
    try {
      header = JSON.parse(decoder.decode(b64uDecode(headerB64)));
    } catch {
      return { ok: false, detail: "jws header is not base64url JSON" };
    }
    if (!isRecord(header)) return { ok: false, detail: "jws header is not a JSON object" };
    if (header.alg !== PINNED_ALG) return { ok: false, detail: `jws alg ${JSON.stringify(header.alg)} is not the pinned ES256` };
    for (const name of FORBIDDEN_HEADER_MEMBERS) {
      if (Object.prototype.hasOwnProperty.call(header, name)) return { ok: false, detail: `jws header carries a forbidden ${name} member` };
    }
    for (const name of Object.keys(header)) {
      if (!(ALLOWED_HEADER_MEMBERS as readonly string[]).includes(name)) return { ok: false, detail: `jws header carries an unexpected ${name} member` };
    }
    if (typeof header.kid !== "string" || header.kid !== expectedKid) return { ok: false, detail: "jws header kid does not match the record's kid" };
    if (!allowedKids.includes(header.kid)) return { ok: false, detail: `kid ${JSON.stringify(header.kid)} is not allowed to sign here` };
    const key = await resolveKey(jwks, header.kid);
    if (typeof key === "string") return { ok: false, detail: key };
    let signature: Uint8Array;
    try {
      signature = b64uDecode(signatureB64);
    } catch {
      return { ok: false, detail: "signature is not canonical base64url" };
    }
    if (signature.length !== 64) return { ok: false, detail: "signature is not a 64-byte ES256 r||s value" };
    const signingInput = `${headerB64}.${b64uEncode(bytes(payload))}`;
    const valid = await crypto.subtle.verify(ECDSA_SHA256, key, signature as Uint8Array<ArrayBuffer>, bytes(signingInput));
    return valid ? { ok: true } : { ok: false, detail: "ES256 signature does not verify" };
  } catch (err) {
    return { ok: false, detail: `verification error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Import an ES256 private key from a private JWK (as stored in a Worker secret) and derive the public
 * JWK to publish. The private key is imported non-extractable; the public JWK never carries `d`.
 */
export async function importEs256PrivateJwk(privateJwk: JsonWebKey, kid: string): Promise<{ signer: Es256Signer; publicJwk: PublicJwk }> {
  if (privateJwk.kty !== "EC" || privateJwk.crv !== "P-256" || typeof privateJwk.d !== "string") throw new Error("importEs256PrivateJwk: expected an EC P-256 private JWK");
  const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: privateJwk.x, y: privateJwk.y, d: privateJwk.d, ext: false }, ECDSA_P256, false, ["sign"]);
  const publicJwk: PublicJwk = { kty: "EC", crv: "P-256", x: privateJwk.x as string, y: privateJwk.y as string, alg: PINNED_ALG, use: "sig", kid };
  const checked = checkPublicEs256Jwk(publicJwk);
  if (!checked.ok) throw new Error(`importEs256PrivateJwk: ${checked.detail}`);
  return { signer: { kid, privateKey }, publicJwk };
}
