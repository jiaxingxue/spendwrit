/**
 * Checkout session and idempotency state. One logic class over a tiny key-value interface:
 * - `MemoryKv` for unit tests;
 * - the `SupplierState` Durable Object (state-do.ts) in the Worker, where storage calls run behind
 *   the object's input gate, so each operation below is atomic (one compare-and-set winner).
 */
import type { UcpCheckout } from "@spendwrit/contracts";

export interface KvLike {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export class MemoryKv implements KvLike {
  private readonly map = new Map<string, unknown>();
  async get(key: string): Promise<unknown> {
    const value = this.map.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
}

/** What the supplier keeps per session: the signed checkout it last returned, and its version. */
export interface SessionRecord {
  checkout: UcpCheckout;
  version: number;
  /** Set once an authorization was sent (complete). */
  payment?: { authorize_id: string; mandate_id: string; card_ref: string; amount_minor: number; outcome: "approved" | "declined" | "unknown"; authorization_ref?: string };
}

export interface StoredResponse {
  status: number;
  body: unknown;
}

export type IdempotencyClaim = { state: "new" } | { state: "replay"; response: StoredResponse } | { state: "conflict" } | { state: "in_flight" };

/** The store operations the handlers use (local logic or a Durable Object client). */
export interface SessionStore {
  get(id: string): Promise<SessionRecord | undefined>;
  /** Insert a new session; false if the id exists. */
  create(record: SessionRecord): Promise<boolean>;
  /** Replace the session if its version is still `expectedVersion`; false otherwise. */
  compareAndSet(expectedVersion: number, next: SessionRecord): Promise<boolean>;
  /** Claim an idempotency key for one operation scope (e.g. "complete:chk_x"). */
  claim(scope: string, key: string, bodyHash: string): Promise<IdempotencyClaim>;
  finish(scope: string, key: string, response: StoredResponse): Promise<void>;
  release(scope: string, key: string): Promise<void>;
  /** RFC 9421 nonce ledger for admission: true on first use of `key`, false while it is remembered. */
  claimNonce(key: string, expiresAt: number, now: number): Promise<boolean>;
}

interface IdemRow {
  body_hash: string;
  response?: StoredResponse;
}

const sessionKey = (id: string) => `s:${id}`;
const idemKey = (scope: string, key: string) => `i:${scope}:${key}`;
const nonceKey = (key: string) => `n:${key}`;

export class KvSessionStore implements SessionStore {
  constructor(private readonly kv: KvLike) {}

  async get(id: string): Promise<SessionRecord | undefined> {
    return (await this.kv.get(sessionKey(id))) as SessionRecord | undefined;
  }

  async create(record: SessionRecord): Promise<boolean> {
    if ((await this.kv.get(sessionKey(record.checkout.id))) !== undefined) return false;
    await this.kv.put(sessionKey(record.checkout.id), record);
    return true;
  }

  async compareAndSet(expectedVersion: number, next: SessionRecord): Promise<boolean> {
    const current = (await this.kv.get(sessionKey(next.checkout.id))) as SessionRecord | undefined;
    if (!current || current.version !== expectedVersion || next.version !== expectedVersion + 1) return false;
    await this.kv.put(sessionKey(next.checkout.id), next);
    return true;
  }

  async claim(scope: string, key: string, bodyHash: string): Promise<IdempotencyClaim> {
    const row = (await this.kv.get(idemKey(scope, key))) as IdemRow | undefined;
    if (!row) {
      await this.kv.put(idemKey(scope, key), { body_hash: bodyHash } satisfies IdemRow);
      return { state: "new" };
    }
    if (row.body_hash !== bodyHash) return { state: "conflict" };
    return row.response ? { state: "replay", response: row.response } : { state: "in_flight" };
  }

  async finish(scope: string, key: string, response: StoredResponse): Promise<void> {
    const row = (await this.kv.get(idemKey(scope, key))) as IdemRow | undefined;
    if (!row) throw new Error("finish without a claim");
    await this.kv.put(idemKey(scope, key), { ...row, response } satisfies IdemRow);
  }

  async release(scope: string, key: string): Promise<void> {
    await this.kv.delete(idemKey(scope, key));
  }

  async claimNonce(key: string, expiresAt: number, now: number): Promise<boolean> {
    const seen = (await this.kv.get(nonceKey(key))) as { expires_at: number } | undefined;
    if (seen && seen.expires_at > now) return false;
    await this.kv.put(nonceKey(key), { expires_at: expiresAt });
    return true;
  }
}
