/**
 * SD-JWT with key binding (RFC 9901), ES256 only, the subset SpendWrit mandates use: top-level
 * object-property disclosures, sha-256 digests, one KB-JWT. Anything outside the subset (array
 * element disclosures, nested _sd, "..." entries, unreferenced or repeated disclosures) is
 * rejected rather than half-processed.
 */
import { canonicalize } from "./jcs.js";
import { b64uDecode, b64uEncodeText, fromUtf8, randomB64u, sha256B64u, timingSafeEqual } from "./encoding.js";
import { checkPinnedHeader, decodeJsonSegment, importEs256PublicKey, keyFromJwks, parseCompactJws, signCompactEs256, verifyEs256, type Jwks } from "./jws.js";
import { reject } from "./result.js";
import { DuplicateMemberError, NonIntegerNumberError, parseStrictJson } from "./strict-json.js";

export const SD_JWT_TYP = "dc+sd-jwt" as const;
export const KB_JWT_TYP = "kb+jwt" as const;
export const SD_ALG = "sha-256" as const;

const ISSUER_HEADER_MEMBERS = ["alg", "kid", "typ"] as const;
const KB_HEADER_MEMBERS = ["alg", "typ"] as const;
const RESERVED_NAMES = new Set(["_sd", "...", "_sd_alg", "cnf", "iss", "iat", "exp", "nbf", "vct", "sub"]);
/** Claim names that touch Object.prototype machinery: rejected at every depth (fail closed). */
const PROTOTYPE_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeName(name: string, path: string): void {
  if (PROTOTYPE_NAMES.has(name)) reject("MANDATE_SIGNATURE_INVALID", `claim name ${JSON.stringify(name)} at ${path} is not allowed`);
}

export interface Disclosure {
  /** The base64url disclosure string as it appears between tildes. */
  encoded: string;
  digest: string;
  name: string;
  value: unknown;
}

export async function makeDisclosure(name: string, value: unknown): Promise<Disclosure> {
  const encoded = b64uEncodeText(JSON.stringify([randomB64u(16), name, value]));
  return { encoded, digest: await sha256B64u(encoded), name, value };
}

/**
 * Issue an ES256 SD-JWT: the named top-level claims become disclosures, the rest stay in the
 * signed payload with `_sd` (sorted digests) and `_sd_alg`. The payload is JCS-serialized.
 * Returns `<issuer-jwt>~<disclosure>~...~` (no KB-JWT yet).
 */
export async function issueSdJwt(args: { kid: string; claims: Record<string, unknown>; disclose: readonly string[]; privateKey: CryptoKey }): Promise<string> {
  const payload: Record<string, unknown> = {};
  const disclosures: Disclosure[] = [];
  for (const [name, value] of Object.entries(args.claims)) {
    if (value === undefined) continue;
    if (args.disclose.includes(name)) disclosures.push(await makeDisclosure(name, value));
    else payload[name] = value;
  }
  payload._sd = disclosures.map((d) => d.digest).sort();
  payload._sd_alg = SD_ALG;
  const jwt = await signCompactEs256({ alg: "ES256", kid: args.kid, typ: SD_JWT_TYP }, canonicalize(payload), args.privateKey);
  return `${[jwt, ...disclosures.map((d) => d.encoded)].join("~")}~`;
}

export interface SplitSdJwt {
  issuerJwt: string;
  disclosures: string[];
  /** Everything up to and including the last '~' (the sd_hash input). */
  sdPart: string;
  kbJwt: string | null;
}

export function splitSdJwt(serialized: string): SplitSdJwt {
  if (typeof serialized !== "string" || serialized.length === 0 || serialized.length > 65536) reject("MANDATE_SIGNATURE_INVALID", "SD-JWT missing or too long");
  const parts = serialized.split("~");
  if (parts.length < 2) reject("MANDATE_KEY_BINDING_MISSING", "not an SD-JWT+KB serialization (no '~')");
  const kb = parts[parts.length - 1] as string;
  const issuerJwt = parts[0] as string;
  const disclosures = parts.slice(1, -1);
  if (disclosures.some((d) => d.length === 0)) reject("MANDATE_SIGNATURE_INVALID", "empty disclosure");
  return { issuerJwt, disclosures, sdPart: serialized.slice(0, serialized.length - kb.length), kbJwt: kb.length > 0 ? kb : null };
}

/** Append a KB-JWT (RFC 9901 §4.3) for the given SD-JWT, signed by the holder (cnf) key. */
export async function appendKeyBinding(sdJwt: string, args: { aud: string; nonce: string; iat: number; holderKey: CryptoKey }): Promise<string> {
  if (!sdJwt.endsWith("~")) throw new Error("appendKeyBinding: SD-JWT must end with '~'");
  const claims = { aud: args.aud, iat: args.iat, nonce: args.nonce, sd_hash: await sha256B64u(sdJwt) };
  return `${sdJwt}${await signCompactEs256({ alg: "ES256", typ: KB_JWT_TYP }, canonicalize(claims), args.holderKey)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject `_sd` or `...` anywhere below the top level: SpendWrit issues none, so they are never processed. */
function assertNoNestedSd(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      if (isRecord(item) && Object.keys(item).length === 1 && "..." in item) reject("MANDATE_SIGNATURE_INVALID", `array element disclosure at ${path}[${i}] is not supported`);
      assertNoNestedSd(item, `${path}[${i}]`);
    });
    return;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      assertSafeName(key, path);
      if (key === "_sd" || key === "...") reject("MANDATE_SIGNATURE_INVALID", `nested ${key} at ${path} is not supported`);
      assertNoNestedSd(child, `${path}.${key}`);
    }
  }
}

/** Replace the top-level `_sd` digests with their disclosed claims. */
export async function resolveDisclosures(payload: Record<string, unknown>, encodedDisclosures: readonly string[]): Promise<Record<string, unknown>> {
  if (payload._sd_alg !== SD_ALG) reject("MANDATE_SIGNATURE_INVALID", "_sd_alg must be sha-256");
  const sd = payload._sd ?? [];
  if (!Array.isArray(sd) || sd.some((d) => typeof d !== "string")) reject("MANDATE_SIGNATURE_INVALID", "_sd must be an array of digests");
  const digests = sd as string[];
  if (new Set(digests).size !== digests.length) reject("MANDATE_SIGNATURE_INVALID", "_sd repeats a digest");
  // Null prototype and defineProperty: no claim name can reach Object.prototype.
  const resolved: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(payload)) {
    assertSafeName(key, "issuer payload");
    if (key === "_sd") continue;
    assertNoNestedSd(value, key);
    Object.defineProperty(resolved, key, { value, enumerable: true, writable: true, configurable: true });
  }
  const used = new Set<string>();
  for (const encoded of encodedDisclosures) {
    const digest = await sha256B64u(encoded);
    if (!digests.includes(digest)) reject("MANDATE_SIGNATURE_INVALID", "a disclosure is not referenced by the signed payload");
    if (used.has(digest)) reject("MANDATE_SIGNATURE_INVALID", "a disclosure is repeated");
    used.add(digest);
    let parsed: unknown;
    try {
      parsed = parseStrictJson(fromUtf8(b64uDecode(encoded)), { integersOnly: true });
    } catch (err) {
      if (err instanceof NonIntegerNumberError) reject("MANDATE_FLOAT_AMOUNT", `disclosure: ${err.message}`);
      if (err instanceof DuplicateMemberError) reject("MANDATE_SIGNATURE_INVALID", `disclosure: ${err.message}`);
      reject("MANDATE_SIGNATURE_INVALID", "disclosure is not base64url JSON");
    }
    if (!Array.isArray(parsed) || parsed.length !== 3 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
      reject("MANDATE_SIGNATURE_INVALID", "disclosure must be [salt, name, value]");
    }
    const [, name, value] = parsed as [string, string, unknown];
    assertSafeName(name, "disclosure");
    if (RESERVED_NAMES.has(name)) reject("MANDATE_SIGNATURE_INVALID", `disclosure may not carry ${name}`);
    if (Object.prototype.hasOwnProperty.call(resolved, name)) reject("MANDATE_SIGNATURE_INVALID", `disclosed claim ${name} clashes with a signed claim`);
    assertNoNestedSd(value, name);
    Object.defineProperty(resolved, name, { value, enumerable: true, writable: true, configurable: true });
  }
  return resolved;
}

export interface VerifiedSdJwt {
  header: Record<string, unknown>;
  /** Issuer-signed claims with disclosures resolved (`_sd` removed, `_sd_alg` kept). */
  claims: Record<string, unknown>;
  keyBinding: { header: Record<string, unknown>; claims: Record<string, unknown> } | null;
}

/**
 * Verify an SD-JWT(+KB) against a pinned issuer JWKS. Order: serialization, issuer header pin,
 * KB-JWT present (when required), KB header pin, issuer signature, disclosures (integers only),
 * cnf present, KB signature with cnf, KB typ and sd_hash. Claim semantics are the caller's.
 */
export async function verifySdJwt(serialized: string, opts: { issuerJwks: Jwks; requireKeyBinding: boolean }): Promise<VerifiedSdJwt> {
  const split = splitSdJwt(serialized);
  const issuer = parseCompactJws(split.issuerJwt, "issuer JWT");
  checkPinnedHeader(issuer.header, ISSUER_HEADER_MEMBERS, "issuer JWT");
  if (issuer.header.typ !== SD_JWT_TYP) reject("MANDATE_SIGNATURE_INVALID", `issuer JWT typ must be ${SD_JWT_TYP}`);

  let kb: ReturnType<typeof parseCompactJws> | null = null;
  if (split.kbJwt === null) {
    if (opts.requireKeyBinding) reject("MANDATE_KEY_BINDING_MISSING", "presentation has no KB-JWT");
  } else {
    kb = parseCompactJws(split.kbJwt, "KB-JWT");
    checkPinnedHeader(kb.header, KB_HEADER_MEMBERS, "KB-JWT");
    if (kb.header.typ !== KB_JWT_TYP) reject("MANDATE_SIGNATURE_INVALID", `KB-JWT typ must be ${KB_JWT_TYP}`);
  }

  const issuerKey = await keyFromJwks(opts.issuerJwks, issuer.header.kid, "issuer JWT");
  if (!(await verifyEs256(issuerKey, `${issuer.headerB64}.${issuer.payloadB64}`, issuer.signatureB64))) {
    reject("MANDATE_SIGNATURE_INVALID", "issuer signature does not verify");
  }
  const payload = decodeJsonSegment(issuer.payloadB64, "issuer payload", "MANDATE_SIGNATURE_INVALID", true);
  const claims = await resolveDisclosures(payload, split.disclosures);

  const cnf = claims.cnf;
  if (!isRecord(cnf) || !isRecord(cnf.jwk)) reject("MANDATE_KEY_BINDING_MISSING", "issuer-signed claims carry no cnf.jwk");
  if (kb === null) return { header: issuer.header, claims, keyBinding: null };

  const holderKey = await importEs256PublicKey((cnf as Record<string, unknown>).jwk, "cnf.jwk");
  if (!(await verifyEs256(holderKey, `${kb.headerB64}.${kb.payloadB64}`, kb.signatureB64))) {
    reject("MANDATE_SIGNATURE_INVALID", "KB-JWT signature does not verify with cnf.jwk");
  }
  const kbClaims = decodeJsonSegment(kb.payloadB64, "KB-JWT payload", "MANDATE_SIGNATURE_INVALID", true);
  const sdHash = await sha256B64u(split.sdPart);
  if (typeof kbClaims.sd_hash !== "string" || !timingSafeEqual(kbClaims.sd_hash, sdHash)) {
    reject("MANDATE_SIGNATURE_INVALID", "KB-JWT sd_hash does not match the presented SD-JWT");
  }
  return { header: issuer.header, claims, keyBinding: { header: kb.header, claims: kbClaims } };
}

/** Read the disclosed claims without verifying anything (holder side, before presenting). */
export async function peekClaims(sdJwt: string): Promise<Record<string, unknown>> {
  const split = splitSdJwt(sdJwt);
  const issuer = parseCompactJws(split.issuerJwt, "issuer JWT");
  return resolveDisclosures(decodeJsonSegment(issuer.payloadB64, "issuer payload", "MANDATE_SIGNATURE_INVALID", true), split.disclosures);
}
