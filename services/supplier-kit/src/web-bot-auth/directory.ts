/**
 * Web Bot Auth key directory (draft-ietf-webbotauth-httpsig-protocol-01 §5.5): a JWK Set of
 * the agent's public keys, served at `/.well-known/http-message-signatures-directory` with
 * media type `application/http-message-signatures-directory+json`.
 *
 * `KeyDirectoryCache` is the supplier's keyid lookup: it fetches a trusted agent's directory
 * (no redirects; 200 only), keeps it for the response's `max-age` clamped to [60 s, 1 h], keeps a
 * failure for at most 60 s (the draft says no more than five minutes), and refetches once when a
 * keyid is not in a cached copy, so a rotated key is picked up without waiting for expiry.
 * Only public Ed25519 keys (`kty` OKP, `crv` Ed25519, no `d`) are kept, indexed by their
 * RFC 8037 thumbprint; a key's `nbf` / `exp` (if present) bound when it is accepted.
 */
import { ed25519Thumbprint, type Ed25519PublicJwk } from "./message.js";

export const DIRECTORY_PATH = "/.well-known/http-message-signatures-directory";
export const DIRECTORY_MEDIA_TYPE = "application/http-message-signatures-directory+json";

export const MIN_TTL_S = 60;
export const MAX_TTL_S = 3600;
export const NEGATIVE_TTL_S = 60;
/** Smallest gap between two refetches of one directory forced by an unknown keyid. */
export const REFETCH_GAP_S = 30;
const MAX_DIRECTORY_BYTES = 64 * 1024;

export interface DirectoryKey {
  keyid: string;
  jwk: Ed25519PublicJwk;
  key: CryptoKey;
  nbf?: number;
  exp?: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type LookupResult = { ok: true; key: DirectoryKey } | { ok: false; code: "key_unknown" | "directory_unavailable"; detail: string };

interface Entry {
  keys?: Map<string, DirectoryKey>;
  fetchedAt: number;
  expiresAt: number;
  error?: string;
}

/** The agent's directory URL from a Signature-Agent value (origin form or the full well-known URL). */
export function directoryUrl(agent: string): string | undefined {
  let url: URL;
  try {
    url = new URL(agent);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return undefined;
  if (url.pathname === "/" && !url.search) return `${url.origin}${DIRECTORY_PATH}`;
  if (url.pathname === DIRECTORY_PATH && !url.search) return url.href;
  return undefined;
}

function maxAge(cacheControl: string | null): number | undefined {
  if (!cacheControl) return undefined;
  if (/(^|,)\s*(no-store|no-cache)\s*(,|$)/i.test(cacheControl)) return 0;
  const m = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl);
  return m ? Number(m[1]) : undefined;
}

/** Parse a directory body into the keys it holds (public Ed25519 only). Throws on a bad document. */
export async function parseDirectory(raw: string): Promise<Map<string, DirectoryKey>> {
  const doc = JSON.parse(raw) as { keys?: unknown };
  if (typeof doc !== "object" || doc === null || !Array.isArray(doc.keys)) throw new Error("directory is not a JWK Set");
  const out = new Map<string, DirectoryKey>();
  for (const entry of doc.keys as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const jwk = entry as Record<string, unknown>;
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string" || "d" in jwk) continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    } catch {
      continue;
    }
    const keyid = await ed25519Thumbprint({ kty: "OKP", crv: "Ed25519", x: jwk.x });
    out.set(keyid, { keyid, jwk: jwk as Ed25519PublicJwk, key, ...(typeof jwk.nbf === "number" ? { nbf: jwk.nbf } : {}), ...(typeof jwk.exp === "number" ? { exp: jwk.exp } : {}) });
  }
  return out;
}

/** The directory document an agent publishes for its public keys (kid = thumbprint). */
export async function directoryDocument(publicJwks: { kty: string; crv: string; x: string; nbf?: number; exp?: number }[]): Promise<{ keys: Ed25519PublicJwk[] }> {
  const keys: Ed25519PublicJwk[] = [];
  for (const jwk of publicJwks) {
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || "d" in jwk) throw new Error("only public Ed25519 keys belong in the directory");
    keys.push({ kty: "OKP", crv: "Ed25519", x: jwk.x, kid: await ed25519Thumbprint(jwk), use: "sig", ...(jwk.nbf === undefined ? {} : { nbf: jwk.nbf }), ...(jwk.exp === undefined ? {} : { exp: jwk.exp }) });
  }
  return { keys };
}

export class KeyDirectoryCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  /** Fetches made, for tests and logs. */
  fetches = 0;

  constructor(
    private readonly fetcher: FetchLike,
    private readonly now: () => number
  ) {}

  private async load(url: string): Promise<Entry> {
    const now = this.now();
    this.fetches++;
    try {
      const response = await this.fetcher(url, { method: "GET", redirect: "manual", headers: { accept: `${DIRECTORY_MEDIA_TYPE}, application/json;q=0.5` } });
      if (response.status !== 200) return { fetchedAt: now, expiresAt: now + NEGATIVE_TTL_S, error: `key directory answered ${response.status}` };
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== DIRECTORY_MEDIA_TYPE && type !== "application/json") return { fetchedAt: now, expiresAt: now + NEGATIVE_TTL_S, error: `key directory has media type ${type || "(none)"}` };
      const body = await response.text();
      if (body.length > MAX_DIRECTORY_BYTES) return { fetchedAt: now, expiresAt: now + NEGATIVE_TTL_S, error: "key directory is too large" };
      const keys = await parseDirectory(body);
      const ttl = Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, maxAge(response.headers.get("cache-control")) ?? MIN_TTL_S));
      return { keys, fetchedAt: now, expiresAt: now + ttl };
    } catch {
      return { fetchedAt: now, expiresAt: now + NEGATIVE_TTL_S, error: "key directory could not be fetched or parsed" };
    }
  }

  private refresh(url: string): Promise<Entry> {
    let pending = this.inflight.get(url);
    if (!pending) {
      pending = this.load(url).then((entry) => {
        this.entries.set(url, entry);
        this.inflight.delete(url);
        return entry;
      });
      this.inflight.set(url, pending);
    }
    return pending;
  }

  /** Find `keyid` in the directory at `url`, valid at `at` (unix seconds). */
  async lookup(url: string, keyid: string, at: number): Promise<LookupResult> {
    const now = this.now();
    let entry = this.entries.get(url);
    if (!entry || entry.expiresAt <= now) entry = await this.refresh(url);
    else if (entry.keys && !entry.keys.has(keyid) && now - entry.fetchedAt >= REFETCH_GAP_S) entry = await this.refresh(url);
    if (!entry.keys) return { ok: false, code: "directory_unavailable", detail: entry.error ?? "key directory unavailable" };
    const key = entry.keys.get(keyid);
    if (!key) return { ok: false, code: "key_unknown", detail: "keyid is not in the agent's key directory" };
    if ((key.nbf !== undefined && at < key.nbf) || (key.exp !== undefined && at >= key.exp)) return { ok: false, code: "key_unknown", detail: "the key is outside its nbf/exp validity" };
    return { ok: true, key };
  }
}
