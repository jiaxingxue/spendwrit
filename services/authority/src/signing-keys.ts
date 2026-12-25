/**
 * The authority's signing keys, one per purpose, each with its own kid (DECISIONS #10):
 *
 *   receipt       ES256    RECEIPT_SIGNING_JWK        seals every receipt
 *   mandate       ES256    MANDATE_SIGNING_JWK        issues ap2.checkout_mandate
 *   approval      ES256    APPROVAL_SIGNING_JWK       signs what a named approver approved
 *   web_bot_auth  Ed25519  WEB_BOT_AUTH_SIGNING_JWK   RFC 9421 requests to suppliers
 *
 * Production: keys are Worker secrets made by the Generate keys workflow. A missing or unusable
 * secret means no signer (null), and the caller fails closed. It never makes a key itself.
 *
 * Preview and local: no production secret ever reaches a preview, so the deployment makes its own
 * throwaway keys on first use and keeps them in its own D1 (preview_signing_keys). They sign
 * synthetic sandbox records only, and are never trusted in production, which reads neither them nor
 * the table. Any other DEPLOYMENT value is treated like production.
 */
import type { PublicJwk } from "@spendwrit/contracts";
import type { D1DatabaseLike } from "./d1.js";
import { base64url } from "./ids.js";

export type KeyPurpose = "receipt" | "mandate" | "approval" | "web_bot_auth";

export interface SigningKeyEnv {
  DEPLOYMENT: string;
  RECEIPT_SIGNING_JWK?: string;
  MANDATE_SIGNING_JWK?: string;
  APPROVAL_SIGNING_JWK?: string;
  WEB_BOT_AUTH_SIGNING_JWK?: string;
}

export interface SigningKey {
  kid: string;
  /** Not extractable. */
  privateKey: CryptoKey;
  /** Public members only. */
  publicJwk: PublicJwk;
}

const SECRET = { receipt: "RECEIPT_SIGNING_JWK", mandate: "MANDATE_SIGNING_JWK", approval: "APPROVAL_SIGNING_JWK", web_bot_auth: "WEB_BOT_AUTH_SIGNING_JWK" } as const satisfies Record<KeyPurpose, keyof SigningKeyEnv>;
/** Same kid prefixes as the Generate keys workflow (.github/deploy/targets.json `purpose`), marked preview. */
const PREVIEW_KID = { receipt: "preview-buyer-receipt", mandate: "preview-buyer-mandate", approval: "preview-buyer-approval" } as const;
const ES256_PURPOSES = ["receipt", "mandate", "approval"] as const satisfies readonly KeyPurpose[];
const B64U_32 = /^[A-Za-z0-9_-]{43}$/;

interface PrivateJwk {
  kty?: unknown;
  crv?: unknown;
  x?: unknown;
  y?: unknown;
  d?: unknown;
  kid?: unknown;
}

/** RFC 7638 thumbprint of a public EC or OKP key. */
async function thumbprint(jwk: { kty: string; crv: string; x: string; y?: string }): Promise<string> {
  const text = jwk.kty === "EC" ? JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }) : JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** Import a private JWK for its purpose, or null when it is not a usable key. Never logs key material. */
async function importKey(purpose: KeyPurpose, text: string): Promise<SigningKey | null> {
  try {
    const jwk = JSON.parse(text) as PrivateJwk;
    const { x, y, d, kid } = jwk;
    if (typeof x !== "string" || typeof d !== "string" || !B64U_32.test(x) || !B64U_32.test(d)) return null;
    if (purpose === "web_bot_auth") {
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") return null;
      const privateKey = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x, d }, "Ed25519", false, ["sign"]);
      // Web Bot Auth names a key by its thumbprint, whatever the stored kid says.
      const id = await thumbprint({ kty: "OKP", crv: "Ed25519", x });
      return { kid: id, privateKey, publicJwk: { kty: "OKP", crv: "Ed25519", x, use: "sig", kid: id } };
    }
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof y !== "string" || !B64U_32.test(y)) return null;
    if (typeof kid !== "string" || kid.length === 0 || kid.length > 128) return null;
    const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y, d }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { kid, privateKey, publicJwk: { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig", kid } };
  } catch {
    return null;
  }
}

async function generate(purpose: KeyPurpose): Promise<{ kid: string; text: string }> {
  const algorithm = purpose === "web_bot_auth" ? "Ed25519" : { name: "ECDSA", namedCurve: "P-256" };
  const pair = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { kty: string; crv: string; x: string; y?: string; d: string };
  const thumb = await thumbprint(jwk);
  const kid = purpose === "web_bot_auth" ? thumb : `${PREVIEW_KID[purpose]}-${thumb.slice(0, 8)}`;
  return { kid, text: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, ...(jwk.y !== undefined ? { y: jwk.y } : {}), d: jwk.d, kid }) };
}

export class SigningKeys {
  readonly #cache = new Map<KeyPurpose, Promise<SigningKey | null>>();

  constructor(
    private readonly env: SigningKeyEnv,
    private readonly db: D1DatabaseLike
  ) {}

  /** True where the deployment makes its own throwaway keys. */
  get selfProvisioned(): boolean {
    return this.env.DEPLOYMENT === "preview" || this.env.DEPLOYMENT === "local";
  }

  /** The current signing key for a purpose, or null when this deployment has none (fail closed). */
  signer(purpose: KeyPurpose): Promise<SigningKey | null> {
    let entry = this.#cache.get(purpose);
    if (!entry) {
      entry = this.#load(purpose);
      this.#cache.set(purpose, entry);
      // A missing key or a database error is not remembered: the next request looks again.
      entry.then(
        (key) => key ?? this.#cache.delete(purpose),
        () => this.#cache.delete(purpose)
      );
    }
    return entry;
  }

  async #load(purpose: KeyPurpose): Promise<SigningKey | null> {
    const secret = this.env[SECRET[purpose]];
    if (secret) {
      const key = await importKey(purpose, secret);
      if (!key) console.error(`authority: ${SECRET[purpose]} is not a usable key`);
      return key;
    }
    if (!this.selfProvisioned) return null;
    const read = () => this.db.prepare("SELECT private_jwk FROM preview_signing_keys WHERE purpose = ?").bind(purpose).first<{ private_jwk: string }>();
    let row = await read();
    if (!row) {
      const made = await generate(purpose);
      // Two isolates may race: the first insert wins and both read that one back.
      await this.db.prepare("INSERT INTO preview_signing_keys (purpose, kid, private_jwk, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (purpose) DO NOTHING").bind(purpose, made.kid, made.text, new Date().toISOString()).run();
      row = await read();
    }
    return row ? importKey(purpose, row.private_jwk) : null;
  }

  /** Public ES256 keys this deployment signs with now, for /.well-known/jwks.json. */
  async publicEs256(): Promise<PublicJwk[]> {
    const keys = await Promise.all(ES256_PURPOSES.map((p) => this.signer(p)));
    return keys.filter((k): k is SigningKey => k !== null).map((k) => k.publicJwk);
  }
}
