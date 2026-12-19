// Key generation and JWK helpers (node:crypto only).
import { createHash, generateKeyPairSync } from "node:crypto";

/** Members that only private (or symmetric) JWKs carry. */
export const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];

/** RFC 7638 JWK SHA-256 thumbprint, base64url. */
export function thumbprint(jwk) {
  let members;
  if (jwk.kty === "EC") members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  else if (jwk.kty === "OKP") members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  else throw new Error(`unsupported kty ${jwk.kty}`);
  return createHash("sha256").update(JSON.stringify(members)).digest("base64url");
}

/**
 * Generate a key pair as JWKs.
 * ES256: P-256, kid "<purpose>-<yyyymmdd>-<first 8 of thumbprint>", alg ES256.
 * Ed25519 (RFC 9421 / Web Bot Auth): kid is the full RFC 7638 thumbprint,
 * which is what Web Bot Auth uses as the signature keyid.
 * @param {"ES256" | "Ed25519"} alg
 * @param {string} purpose
 * @param {Date} [now]
 */
export function generateJwkPair(alg, purpose, now = new Date()) {
  let privateJwk;
  if (alg === "ES256") {
    privateJwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  } else if (alg === "Ed25519") {
    privateJwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  } else {
    throw new Error(`unsupported alg ${alg}`);
  }
  const thumb = thumbprint(privateJwk);
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const kid = alg === "Ed25519" ? thumb : `${purpose}-${date}-${thumb.slice(0, 8)}`;
  const meta = alg === "ES256" ? { kid, alg: "ES256", use: "sig" } : { kid, use: "sig" };
  const priv = { ...privateJwk, ...meta };
  const pub = toPublicJwk(priv);
  return { privateJwk: priv, publicJwk: pub };
}

/** Strip private members; throws if the result still looks private. */
export function toPublicJwk(jwk) {
  const pub = {};
  for (const [k, v] of Object.entries(jwk)) if (!PRIVATE_MEMBERS.includes(k)) pub[k] = v;
  assertPublicJwk(pub);
  return pub;
}

export function assertPublicJwk(jwk) {
  if (!jwk || typeof jwk !== "object") throw new Error("JWK is not an object");
  for (const m of PRIVATE_MEMBERS) {
    if (Object.prototype.hasOwnProperty.call(jwk, m)) throw new Error(`refusing to publish a JWK with private member "${m}"`);
  }
  if (!["EC", "OKP"].includes(jwk.kty)) throw new Error(`unexpected kty ${jwk.kty}`);
  if (typeof jwk.kid !== "string" || jwk.kid === "") throw new Error("JWK has no kid");
}

/**
 * Add public JWKs to a JWKS document (text or null), keeping existing keys
 * (rotation keeps old public keys so old signatures still verify).
 * @returns {{ text: string, added: string[] }}
 */
export function mergeJwks(existingText, newKeys) {
  let doc = { keys: [] };
  if (existingText !== null && existingText !== undefined && existingText.trim() !== "") {
    doc = JSON.parse(existingText);
    if (!doc || !Array.isArray(doc.keys)) throw new Error("existing JWKS has no keys array");
  }
  for (const k of doc.keys) assertPublicJwk(k);
  const added = [];
  for (const k of newKeys) {
    assertPublicJwk(k);
    if (doc.keys.some((e) => e.kid === k.kid)) continue;
    doc.keys.push(k);
    added.push(k.kid);
  }
  return { text: `${JSON.stringify(doc, null, 2)}\n`, added };
}
