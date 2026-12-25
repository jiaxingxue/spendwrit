/**
 * The supplier's ES256 signing key (quotes and UCP checkout merchant_authorization; design v3 §5,
 * one JWKS per origin). The private JWK lives only in the Worker secret QUOTE_SIGNING_JWK, which
 * the Generate keys workflow writes (.github/deploy/targets.json); nothing here holds key
 * material. Previews make their own throwaway key (preview.ts). Tests generate throwaway keys in memory.
 */
import type { PublicJwk } from "@spendwrit/contracts";
import { b64uEncode, canonicalize, type Jwks } from "@spendwrit/mandates";

export interface SupplierSigner {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
}

const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Import QUOTE_SIGNING_JWK (a private EC P-256 JWK with a kid). Throws on anything else. */
export async function signerFromJwk(raw: unknown): Promise<SupplierSigner> {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("QUOTE_SIGNING_JWK is not set");
  let jwk: Record<string, unknown>;
  try {
    jwk = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("QUOTE_SIGNING_JWK is not JSON");
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("QUOTE_SIGNING_JWK must be a private EC P-256 JWK");
  if (typeof jwk.kid !== "string" || jwk.kid.length === 0) throw new Error("QUOTE_SIGNING_JWK has no kid");
  if (jwk.alg !== undefined && jwk.alg !== "ES256") throw new Error("QUOTE_SIGNING_JWK alg must be ES256");
  const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d } as JsonWebKey, ES256, false, ["sign"]);
  const publicJwk: PublicJwk = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, alg: "ES256", use: "sig", kid: jwk.kid };
  return { kid: jwk.kid, privateKey, publicJwk };
}

/** The public JWKS (never a private member). */
export function publicJwks(signer: SupplierSigner): Jwks {
  const key = signer.publicJwk as unknown as Record<string, unknown>;
  for (const member of PRIVATE_MEMBERS) if (member in key) throw new Error("refusing to publish a private JWK member");
  return { keys: [signer.publicJwk] };
}

const encoder = new TextEncoder();

/**
 * Compact JWS (RFC 7515), ES256, over the JCS (RFC 8785) form of `payload`. WebCrypto ECDSA
 * returns the raw r‖s signature JWS needs. Header members are fixed by the caller.
 */
export async function signCompactJcs(header: { alg: "ES256"; kid: string; typ?: string }, payload: unknown, privateKey: CryptoKey): Promise<string> {
  const signingInput = `${b64uEncode(encoder.encode(JSON.stringify(header)))}.${b64uEncode(encoder.encode(canonicalize(payload)))}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, encoder.encode(signingInput));
  return `${signingInput}.${b64uEncode(new Uint8Array(signature))}`;
}
