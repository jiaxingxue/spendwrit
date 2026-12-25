/**
 * Web Bot Auth key directory (draft-ietf-webbotauth-httpsig-protocol-01 §5.5): a JWK Set of
 * the agent's public keys, served at `/.well-known/http-message-signatures-directory` with
 * media type `application/http-message-signatures-directory+json`.
 *
 * `KeyDirectoryCache` is the supplier's keyid lookup: it fetches a trusted agent's directory
 * (no redirects; 200 only), keeps it for the response's `max-age` clamped to [60 s, 1 h], keeps a
 * failure for at most 60 s (the draft says no more than five minutes), and refetches once when a
 * keyid is not in a cached copy, so a rotated key is picked up without waiting for expiry.
 * A failed refetch never evicts keys still within their copy's validity (§6.10). Each fetch has a
 * wall-clock timeout, and no request waits on a shared fetch for longer than that (§6.7).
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
/** Most keys one directory may list (§6.7 SHOULD bound it); a longer directory is refused. */
export const MAX_DIRECTORY_KEYS = 32;
/** Wall-clock limit on one directory fetch (§6.7). */
export const FETCH_TIMEOUT_MS = 5000;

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
  /** The last good copy's keys; kept across failed refetches until `keysValidUntil`. */
  keys?: Map<string, DirectoryKey>;
  keysValidUntil: number;
  /** When the last fetch attempt (good or failed) started or settled. */
  fetchedAt: number;
  /** When the next scheduled fetch is due. */
  retryAt: number;
  error?: string;
}

class DirectoryTooManyKeys extends Error {}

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
  if (doc.keys.length > MAX_DIRECTORY_KEYS) throw new DirectoryTooManyKeys(`key directory lists more than ${MAX_DIRECTORY_KEYS} keys`);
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

/** Result of one directory fetch, before it is merged with what the cache already holds. */
type Fetched = { keys: Map<string, DirectoryKey>; ttl: number } | { error: string };

export interface KeyDirectoryCacheOptions {
  /** Wall-clock limit on one directory fetch, body included (§6.7). Default 5 s. */
  fetchTimeoutMs?: number;
}

export class KeyDirectoryCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, { promise: Promise<Entry>; startedAt: number }>();
  private readonly fetchTimeoutMs: number;
  /** Fetches made, for tests and logs. */
  fetches = 0;

  constructor(
    private readonly fetcher: FetchLike,
    private readonly now: () => number,
    options: KeyDirectoryCacheOptions = {}
  ) {
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  }

  private async load(url: string): Promise<Fetched> {
    this.fetches++;
    try {
      const response = await this.fetcher(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(this.fetchTimeoutMs), headers: { accept: `${DIRECTORY_MEDIA_TYPE}, application/json;q=0.5` } });
      if (response.status !== 200) return { error: `key directory answered ${response.status}` };
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== DIRECTORY_MEDIA_TYPE && type !== "application/json") return { error: `key directory has media type ${type || "(none)"}` };
      const bytes = await readCapped(response, MAX_DIRECTORY_BYTES);
      if (!bytes) return { error: "key directory is too large" };
      const keys = await parseDirectory(new TextDecoder().decode(bytes));
      const ttl = Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, maxAge(response.headers.get("cache-control")) ?? MIN_TTL_S));
      return { keys, ttl };
    } catch (err) {
      return { error: err instanceof DirectoryTooManyKeys ? err.message : "key directory could not be fetched or parsed" };
    }
  }

  /**
   * Merge a fetch result into the cache. A failure never evicts keys that are still within the
   * validity of the copy they came from (§6.10): they keep answering until then, and the next
   * attempt backs off for NEGATIVE_TTL_S (or until those keys expire, if sooner).
   */
  private settle(url: string, fetched: Fetched, at: number): Entry {
    let entry: Entry;
    if ("keys" in fetched) {
      entry = { keys: fetched.keys, keysValidUntil: at + fetched.ttl, fetchedAt: at, retryAt: at + fetched.ttl };
    } else {
      const previous = this.entries.get(url);
      const now = this.now();
      if (previous?.keys && previous.keysValidUntil > now) {
        entry = { keys: previous.keys, keysValidUntil: previous.keysValidUntil, fetchedAt: now, retryAt: Math.min(now + NEGATIVE_TTL_S, previous.keysValidUntil), error: fetched.error };
      } else {
        entry = { keysValidUntil: now, fetchedAt: now, retryAt: now + NEGATIVE_TTL_S, error: fetched.error };
      }
    }
    this.entries.set(url, entry);
    return entry;
  }

  /** The shared fetch for `url`, started if none is running (or the running one has stalled). */
  private refresh(url: string): Promise<Entry> {
    const now = this.now();
    const running = this.inflight.get(url);
    // A fetch that has outlived its own timeout by a wide margin is stuck (for example its
    // request was cancelled before it settled); start a new one rather than wait forever.
    if (running && (now - running.startedAt) * 1000 < 2 * this.fetchTimeoutMs) return running.promise;
    const slot = { startedAt: now, promise: undefined as unknown as Promise<Entry> };
    slot.promise = this.load(url).then((fetched) => {
      const entry = this.settle(url, fetched, now);
      if (this.inflight.get(url) === slot) this.inflight.delete(url);
      return entry;
    });
    this.inflight.set(url, slot);
    return slot.promise;
  }

  /** Wait for the shared fetch, but never longer than the fetch timeout. */
  private async awaitRefresh(url: string): Promise<Entry | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.fetchTimeoutMs);
    });
    try {
      return await Promise.race([this.refresh(url), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Find `keyid` in the directory at `url`, valid at `at` (unix seconds). */
  async lookup(url: string, keyid: string, at: number): Promise<LookupResult> {
    const now = this.now();
    let entry = this.entries.get(url);
    const usable = (e: Entry | undefined): Map<string, DirectoryKey> | undefined => (e?.keys && e.keysValidUntil > this.now() ? e.keys : undefined);
    const due = !entry || entry.retryAt <= now;
    const unknownAndStale = !!usable(entry) && !usable(entry)!.has(keyid) && now - entry!.fetchedAt >= REFETCH_GAP_S;
    if (due || unknownAndStale) {
      const fresh = await this.awaitRefresh(url);
      if (fresh) entry = fresh;
      else {
        // The fetch did not finish in time. Known keys still answer from the cached copy;
        // anything else fails closed.
        entry = this.entries.get(url);
        if (!usable(entry)?.has(keyid)) return { ok: false, code: "directory_unavailable", detail: "key directory fetch timed out" };
      }
    }
    const keys = usable(entry);
    if (!keys) return { ok: false, code: "directory_unavailable", detail: entry?.error ?? "key directory unavailable" };
    const key = keys.get(keyid);
    if (!key) return { ok: false, code: "key_unknown", detail: "keyid is not in the agent's key directory" };
    if ((key.nbf !== undefined && at < key.nbf) || (key.exp !== undefined && at >= key.exp)) return { ok: false, code: "key_unknown", detail: "the key is outside its nbf/exp validity" };
    return { ok: true, key };
  }
}

/** Read a body, or undefined if it is longer than `max` bytes (stops reading once it is). */
export async function readCapped(source: Request | Response, max: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = Number(source.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (!source.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      // Not awaited: cancelling one branch of a tee (a cloned body) settles only once both are.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
