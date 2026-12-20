/**
 * Compact JWS (RFC 7515) with the algorithm pinned to ES256 by configuration. The verifier never
 * reads the algorithm from the token to choose how to verify: it checks the header says ES256 and
 * rejects anything else (alg none, HS256 with the public key as an HMAC secret, RS256, ...), and it
 * rejects jku, jwk, x5u, x5c and crit, and every header member outside an explicit allow-list. Keys
 * come only from a pinned JWKS, selected by kid.
 */
import type { PublicJwk } from "@spendwrit/contracts";
import { b64uDecode, b64uEncode, b64uEncodeText, fromUtf8, utf8 } from "./encoding.js";
import { reject, type MandateReasonCode } from "./result.js";
import { DuplicateMemberError, NonIntegerNumberError, parseStrictJson } from "./strict-json.js";

/** The only JWS algorithm SpendWrit accepts (contracts common.json#/$defs/jws_alg). */
export const PINNED_ALG = "ES256" as const;

/** Header members that make a verifier fetch or trust a key named by the token, or honour extensions. */
export const FORBIDDEN_HEADER_MEMBERS = ["jku", "jwk", "x5u", "x5c", "crit"] as const;

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SHA256 = { name: "ECDSA", hash: "SHA-256" } as const;

export interface Jwks {
  keys: readonly PublicJwk[];
}

export interface ParsedJws {
  /** base64url protected header, as received. */
  headerB64: string;
  payloadB64: string;
  signatureB64: string;
  header: Record<string, unknown>;
  /** UTF-8 text of the payload. */
  payloadText: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode a base64url segment holding a JSON object, strictly. */
export function decodeJsonSegment(segment: string, what: string, code: MandateReasonCode, integersOnly = false): Record<string, unknown> {
  let value: unknown;
  try {
    value = parseStrictJson(fromUtf8(b64uDecode(segment)), { integersOnly });
  } catch (err) {
    if (err instanceof NonIntegerNumberError) reject("MANDATE_FLOAT_AMOUNT", `${what}: ${err.message}`);
    if (err instanceof DuplicateMemberError) reject(code, `${what}: ${err.message}`);
    reject(code, `${what} is not valid base64url JSON`);
  }
  if (!isRecord(value)) reject(code, `${what} is not a JSON object`);
  return value as Record<string, unknown>;
}

/** Split a compact JWS and decode its header (payload kept as text). */
export function parseCompactJws(token: string, what: string, code: MandateReasonCode = "MANDATE_SIGNATURE_INVALID"): ParsedJws {
  const parts = token.split(".");
  if (parts.length !== 3) reject(code, `${what} is not a compact JWS`);
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const header = decodeJsonSegment(headerB64, `${what} header`, code);
  let payloadText: string;
  try {
    payloadText = fromUtf8(b64uDecode(payloadB64));
  } catch {
    reject(code, `${what} payload is not base64url UTF-8`);
  }
  return { headerB64, payloadB64, signatureB64, header, payloadText: payloadText! };
}

/**
 * Check a protected header against the pin. alg must equal ES256 (string compare, never used to
 * pick an algorithm); forbidden members are rejected; so is any member outside `allowed`.
 */
export function checkPinnedHeader(header: Record<string, unknown>, allowed: readonly string[], what: string, code: MandateReasonCode = "MANDATE_ALG_NOT_ALLOWED"): void {
  if (header.alg !== PINNED_ALG) reject(code, `${what} alg ${JSON.stringify(header.alg)} is not the pinned ES256`);
  for (const name of FORBIDDEN_HEADER_MEMBERS) {
    if (Object.prototype.hasOwnProperty.call(header, name)) reject(code, `${what} carries a forbidden ${name} header`);
  }
  for (const name of Object.keys(header)) {
    if (!allowed.includes(name)) reject(code, `${what} carries an unexpected ${name} header`);
  }
}

const B64U_43 = /^[A-Za-z0-9_-]{43}$/;

/** Import a public P-256 JWK for ES256 verification. Private members are refused. */
export async function importEs256PublicKey(jwk: unknown, what: string, code: MandateReasonCode = "MANDATE_SIGNATURE_INVALID"): Promise<CryptoKey> {
  if (!isRecord(jwk)) reject(code, `${what} is not a JWK`);
  const key = jwk as Record<string, unknown>;
  if (key.kty !== "EC" || key.crv !== "P-256") reject(code, `${what} is not an EC P-256 key`);
  if (key.alg !== undefined && key.alg !== PINNED_ALG) reject(code, `${what} is not an ES256 key`);
  if (key.use !== undefined && key.use !== "sig") reject(code, `${what} is not a signing key`);
  for (const priv of ["d", "p", "q", "dp", "dq", "qi", "k"]) {
    if (priv in key) reject(code, `${what} carries private member ${priv}`);
  }
  if (typeof key.x !== "string" || typeof key.y !== "string" || !B64U_43.test(key.x) || !B64U_43.test(key.y)) reject(code, `${what} has malformed coordinates`);
  try {
    return await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: key.x as string, y: key.y as string, ext: true }, ECDSA_P256, false, ["verify"]);
  } catch {
    return reject(code, `${what} is not a valid P-256 point`);
  }
}

/** Find exactly one key with this kid in a pinned JWKS. */
export async function keyFromJwks(jwks: Jwks, kid: unknown, what: string, code: MandateReasonCode = "MANDATE_SIGNATURE_INVALID"): Promise<CryptoKey> {
  if (typeof kid !== "string" || kid.length === 0 || kid.length > 128) reject(code, `${what} has no usable kid`);
  const matches = jwks.keys.filter((key) => key.kid === kid);
  if (matches.length !== 1) reject(code, `${what} kid ${JSON.stringify(kid)} is ${matches.length === 0 ? "not in" : "ambiguous in"} the pinned JWKS`);
  return importEs256PublicKey(matches[0], `${what} key ${kid}`, code);
}

/** ES256 verify over `signingInput` (RFC 7518 §3.4: raw 64-byte r||s). */
export async function verifyEs256(key: CryptoKey, signingInput: string, signatureB64: string): Promise<boolean> {
  let signature: Uint8Array;
  try {
    signature = b64uDecode(signatureB64);
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;
  return crypto.subtle.verify(ECDSA_SHA256, key, signature as Uint8Array<ArrayBuffer>, utf8(signingInput) as Uint8Array<ArrayBuffer>);
}

export async function signEs256(privateKey: CryptoKey, signingInput: string): Promise<string> {
  const signature = await crypto.subtle.sign(ECDSA_SHA256, privateKey, utf8(signingInput) as Uint8Array<ArrayBuffer>);
  return b64uEncode(new Uint8Array(signature));
}

/** Build header.payload.signature with an ES256 signature. Header is serialized as given. */
export async function signCompactEs256(header: Record<string, unknown>, payloadJson: string, privateKey: CryptoKey): Promise<string> {
  if (header.alg !== PINNED_ALG) throw new Error("signCompactEs256: header alg must be ES256");
  const signingInput = `${b64uEncodeText(JSON.stringify(header))}.${b64uEncodeText(payloadJson)}`;
  return `${signingInput}.${await signEs256(privateKey, signingInput)}`;
}

/** Generate a throwaway ES256 key pair (tests, demos). Production keys come from Worker secrets. */
export async function generateEs256KeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDSA_P256, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
}

/** Export the public half of a key as a public JWK (kty, crv, x, y plus the given members). */
export async function exportPublicJwk(key: CryptoKey, extra: { kid: string } & Partial<PublicJwk>): Promise<PublicJwk> {
  const jwk = await crypto.subtle.exportKey("jwk", key);
  return { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string, alg: PINNED_ALG, use: "sig", ...extra };
}
