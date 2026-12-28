/**
 * Checks of what a passkey device returns (W3C Web Authentication Level 3, sections 7.1 and 7.2), with
 * Web Crypto only. Pure: no storage, no clock. passkeys.ts decides what an answer is good for.
 *
 *   - Only for this site: the page's exact origin and the hash of its host name must match.
 *   - Only with the person there and checked by the device (fingerprint, face or PIN).
 *   - ES256 and RS256, because Windows Hello can make RS256 keys.
 *   - No attestation: the device doesn't prove its make. Anyone can register their own.
 */
import type { PasskeyStepUp } from "@spendwrit/contracts";

export const ES256 = -7;
export const RS256 = -257;
export type PasskeyAlg = typeof ES256 | typeof RS256;
export const PASSKEY_ALGS: readonly PasskeyAlg[] = [ES256, RS256];

/** Where the page that asks the device is served. */
export interface Site {
  origin: `https://${string}`;
}
export const rpId = (site: Site): string => new URL(site.origin).hostname;

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_CREDENTIAL = 0x40;
const MIN_RSA_BITS = 2048;
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** The answer is not acceptable. The message says why in plain words and holds nothing secret. */
export class PasskeyError extends Error {}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new PasskeyError("The device's answer is malformed.");
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    throw new PasskeyError("The device's answer is malformed.");
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The part the browser wrote: what was asked, by which page. */
function checkClientData(bytes: Uint8Array, type: "webauthn.create" | "webauthn.get", challenge: string, site: Site): void {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
  } catch {
    throw new PasskeyError("The device's answer is malformed.");
  }
  if (typeof data !== "object" || data === null || data.type !== type) throw new PasskeyError("The device answered a different kind of question.");
  if (data.challenge !== challenge) throw new PasskeyError("The device answered another question than the one asked for this purchase.");
  if (data.origin !== site.origin || data.crossOrigin === true) throw new PasskeyError("The passkey was used on another site.");
}

/** The part the device wrote: for which site, and whether the person was checked. */
async function checkAuthenticatorData(data: Uint8Array, site: Site): Promise<{ flags: number; sign_count: number }> {
  if (data.length < 37) throw new PasskeyError("The device's answer is malformed.");
  const host = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId(site))));
  if (!same(data.subarray(0, 32), host)) throw new PasskeyError("The passkey belongs to another site.");
  const flags = data[32]!;
  if (!(flags & USER_PRESENT) || !(flags & USER_VERIFIED)) throw new PasskeyError("The device did not check who is using it. Use a fingerprint, face or PIN.");
  return { flags, sign_count: new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0) };
}

async function importKey(public_key: string, alg: PasskeyAlg): Promise<CryptoKey> {
  const algorithm = alg === ES256 ? { name: "ECDSA", namedCurve: "P-256" } : RSA;
  const key = await crypto.subtle.importKey("spki", fromBase64url(public_key), algorithm, false, ["verify"]).catch(() => {
    throw new PasskeyError("This kind of passkey can't be used here.");
  });
  if (alg === RS256 && (key.algorithm as { modulusLength?: number }).modulusLength! < MIN_RSA_BITS) throw new PasskeyError("This kind of passkey can't be used here.");
  return key;
}

/** An ASN.1 DER ECDSA signature as the 64 bytes Web Crypto reads. */
function rawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const bad = () => new PasskeyError("The device's signature is malformed.");
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw bad();
  const out = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1] ?? 0;
    const start = at + 2;
    if (der[at] !== 0x02 || length < 1 || length > 33 || start + length > der.length || der[start]! & 0x80 || (length === 33 && der[start] !== 0)) throw bad();
    const number = der.subarray(length === 33 ? start + 1 : start, start + length);
    out.set(number, end - number.length);
    at = start + length;
  }
  if (at !== der.length) throw bad();
  return out;
}

export interface Registration {
  credential_id: string;
  public_key: string;
  alg: PasskeyAlg;
  client_data_json: string;
  authenticator_data: string;
}

/** A new passkey made for this site and this challenge. */
export async function verifyRegistration(r: Registration, challenge: string, site: Site): Promise<{ sign_count: number }> {
  checkClientData(fromBase64url(r.client_data_json), "webauthn.create", challenge, site);
  const data = fromBase64url(r.authenticator_data);
  const { flags, sign_count } = await checkAuthenticatorData(data, site);
  // After the counter: the device model (16 bytes), then the ID's length (2 bytes) and the ID.
  const id = fromBase64url(r.credential_id);
  const length = data.length >= 55 ? new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0) : -1;
  if (!(flags & HAS_CREDENTIAL) || length !== id.length || !same(data.subarray(55, 55 + length), id)) throw new PasskeyError("The device's answer is malformed.");
  await importKey(r.public_key, r.alg);
  return { sign_count };
}

/** The device's signature over this challenge, with a passkey that was registered before. */
export async function verifyAssertion(assertion: PasskeyStepUp["assertion"], passkey: { public_key: string; alg: PasskeyAlg; sign_count: number }, challenge: string, site: Site): Promise<{ sign_count: number }> {
  const client = fromBase64url(assertion.client_data_json);
  checkClientData(client, "webauthn.get", challenge, site);
  const data = fromBase64url(assertion.authenticator_data);
  const { sign_count } = await checkAuthenticatorData(data, site);
  const signed = new Uint8Array(data.length + 32);
  signed.set(data);
  signed.set(new Uint8Array(await crypto.subtle.digest("SHA-256", client)), data.length);
  const signature = fromBase64url(assertion.signature);
  const key = await importKey(passkey.public_key, passkey.alg);
  const ok = passkey.alg === ES256 ? await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(signature), signed) : await crypto.subtle.verify(RSA, key, signature, signed);
  if (!ok) throw new PasskeyError("The device's signature does not match the registered passkey.");
  // Devices that count must count up; a copy would fall behind. Synced passkeys always say 0.
  if ((sign_count !== 0 || passkey.sign_count !== 0) && sign_count <= passkey.sign_count) throw new PasskeyError("This passkey may have been copied, so it can't be used.");
  return { sign_count };
}
