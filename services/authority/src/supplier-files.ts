/**
 * What a supplier signs, and how it is read: quotes, AgentFacts and payout details are compact JWS,
 * each with its own type label in the signed header, so that one can never pass for another.
 */
import type { PublicJwk } from "@spendwrit/contracts";
import { readCapped } from "@spendwrit/supplier-kit/web-bot-auth";
import { base64url } from "./ids.js";

export type SignedType = "spendwrit-quote+jws" | "spendwrit-agentfacts+jws" | "spendwrit-payout+jws";

export type CompactVerdict =
  | { ok: true; kid: string; payload: Uint8Array<ArrayBuffer> }
  | { ok: false; at: "format" | "header" | "signature"; detail: string };

const MAX_JWS_LENGTH = 65536;
/** A key ID is shown on the approval card too: printable ASCII only. */
const KID = /^[\x21-\x7e]{1,128}$/;

export function decodeSegment(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function sha256b64uOf(text: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

const keyCache = new WeakMap<PublicJwk, Promise<CryptoKey>>();
function importEs256(jwk: PublicJwk): Promise<CryptoKey> {
  let key = keyCache.get(jwk);
  if (!key) {
    key = crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    keyCache.set(jwk, key);
  }
  return key;
}

/**
 * Verify one compact JWS against a supplier's key set. ES256 is pinned here, never read from the
 * token. The header must be exactly { alg: "ES256", kid, typ }: another type label, or any jku, jwk,
 * x5u, x5c or crit, is refused. The payload is returned as bytes: the caller checks what it says.
 */
export async function verifyCompact(jws: unknown, typ: SignedType, keys: readonly PublicJwk[]): Promise<CompactVerdict> {
  if (typeof jws !== "string" || jws.length > MAX_JWS_LENGTH || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jws)) {
    return { ok: false, at: "format", detail: "not a compact JWS" };
  }
  const [h, p, s] = jws.split(".") as [string, string, string];
  const headerBytes = decodeSegment(h);
  const header = headerBytes ? parseJsonObject(headerBytes) : null;
  if (!header || Object.keys(header).sort().join(",") !== "alg,kid,typ" || header.alg !== "ES256" || header.typ !== typ || typeof header.kid !== "string" || !KID.test(header.kid)) {
    return { ok: false, at: "header", detail: `header must be exactly alg ES256, kid, typ ${typ}` };
  }
  const { kid } = header;
  const jwk = keys.find((k) => k.kid === kid && k.kty === "EC" && k.crv === "P-256" && (k.alg === undefined || k.alg === "ES256") && typeof k.x === "string" && typeof k.y === "string");
  const signature = decodeSegment(s);
  if (!jwk || !signature || signature.length !== 64) {
    return { ok: false, at: "signature", detail: "unknown kid for this supplier, or a malformed signature" };
  }
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await importEs256(jwk), signature, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    valid = false;
  }
  const payload = valid ? decodeSegment(p) : null;
  return payload ? { ok: true, kid, payload } : { ok: false, at: "signature", detail: "signature does not verify" };
}

/** The kid that signed a quote whose signature was already verified. */
export function signerKid(jws: string): string {
  const header = JSON.parse(atob(jws.slice(0, jws.indexOf(".")).replace(/-/g, "+").replace(/_/g, "/"))) as { kid: string };
  return header.kid;
}

/** Two tries of this long end well inside the time a supplier has to quote. */
export const READ_ATTEMPT_MS = 2500;
const READ_ATTEMPTS = 2;
const MAX_FILE_BYTES = 64 * 1024;

/**
 * Read a supplier's signed file, `{ "jws": "..." }`, or null when it can't be read. A try that fails
 * in any way (no answer in time, another status, too large, not that shape) is made once more. `send`
 * is called anew for each try, because a signed request may be sent only once; it must not follow
 * redirects. Never throws.
 */
export async function readSignedFile(send: (signal: AbortSignal) => Promise<Response>, attemptMs = READ_ATTEMPT_MS): Promise<string | null> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, attemptMs);
    });
    const read = async (): Promise<string | null> => {
      const response = await send(controller.signal);
      const bytes = response.status === 200 ? await readCapped(response, MAX_FILE_BYTES) : undefined;
      const jws = bytes && parseJsonObject(bytes)?.jws;
      return typeof jws === "string" ? jws : null;
    };
    try {
      const jws = await Promise.race([read().catch(() => null), late]);
      if (jws !== null) return jws;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
