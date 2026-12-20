/**
 * Byte, base64url and SHA-256 helpers on WebCrypto and the Web platform only (Workers and Node 22).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Strict UTF-8 decode: invalid sequences throw. */
export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function b64uEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const B64U = /^[A-Za-z0-9_-]*$/;

/**
 * Strict base64url decode (RFC 7515 §2): no padding, no other alphabet, and the input must be the
 * canonical encoding of its bytes (unused trailing bits zero), so one value has one spelling.
 */
export function b64uDecode(text: string): Uint8Array {
  if (!B64U.test(text) || text.length % 4 === 1) {
    throw new Error("invalid base64url");
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  if (b64uEncode(bytes) !== text) {
    throw new Error("non-canonical base64url");
  }
  return bytes;
}

export function b64uEncodeText(text: string): string {
  return b64uEncode(utf8(text));
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/** base64url(SHA-256(UTF-8(text))), the form AP2 uses for checkout_hash and SD-JWT for digests. */
export async function sha256B64u(text: string): Promise<string> {
  return b64uEncode(await sha256(utf8(text)));
}

export function randomB64u(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return b64uEncode(bytes);
}

/** Constant-time comparison of two strings (used for digests and nonces). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
