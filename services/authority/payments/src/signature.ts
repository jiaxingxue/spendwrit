/**
 * Stripe webhook signature check (Stripe-Signature header): `t=<unix seconds>,v1=<hex>[,v1=...]`,
 * where v1 = HMAC-SHA256(secret, `${t}.${raw body}`). The raw body must be byte-for-byte what Stripe
 * sent, so the buyer site's /api forwarder has to pass the body and this header unchanged.
 *
 * Only v1 entries authenticate; other entries (v0, debug members) are ignored. Constant-time
 * comparison; a timestamp outside the tolerance is refused even with a good signature.
 */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck = { ok: true; timestamp: number } | { ok: false; reason: "missing_secret" | "missing_header" | "malformed_header" | "no_match" | "outside_tolerance" };

const encoder = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string | undefined, nowSeconds: number, toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS): Promise<SignatureCheck> {
  if (!secret) return { ok: false, reason: "missing_secret" };
  if (!header) return { ok: false, reason: "missing_header" };
  if (header.length > 4096) return { ok: false, reason: "malformed_header" };
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === "t") {
      if (!/^[0-9]{1,12}$/.test(value) || t !== undefined) return { ok: false, reason: "malformed_header" };
      t = Number(value);
    } else if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) {
      v1.push(value);
    }
  }
  if (t === undefined || v1.length === 0) return { ok: false, reason: "malformed_header" };
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  let matched = false;
  for (const candidate of v1) matched = constantTimeEqual(expected, candidate) || matched;
  if (!matched) return { ok: false, reason: "no_match" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "outside_tolerance" };
  return { ok: true, timestamp: t };
}

/** Builds a Stripe-Signature header the way Stripe does (tests and local fixtures only). */
export async function signStripePayload(rawBody: string, secret: string, timestampSeconds: number): Promise<string> {
  return `t=${timestampSeconds},v1=${await hmacHex(secret, `${timestampSeconds}.${rawBody}`)}`;
}
