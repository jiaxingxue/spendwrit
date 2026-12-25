/**
 * `SupplierState`: the Durable Object that holds one supplier's checkout sessions and
 * idempotency records (declared in wrangler.{a,b,c}.toml with a SQLite-backed migration). One
 * named instance per supplier Worker. Storage calls run behind the object's input gate, so every
 * operation of KvSessionStore is atomic. `DurableSessionStore` is the Worker-side client.
 * It also holds the RFC 9421 admission nonces (claimNonce: first use wins).
 * TODO(build plan Day 9, WS6): expire sessions, idempotency rows and spent nonces with an alarm.
 */
import { KvSessionStore, type IdempotencyClaim, type KvLike, type SessionRecord, type SessionStore, type StoredResponse } from "./store.js";

/** The part of DurableObjectState this class uses. */
export interface SupplierStateContext {
  storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<boolean> };
}

type Op =
  | { op: "get"; id: string }
  | { op: "create"; record: SessionRecord }
  | { op: "cas"; expectedVersion: number; next: SessionRecord }
  | { op: "claim"; scope: string; key: string; bodyHash: string }
  | { op: "finish"; scope: string; key: string; response: StoredResponse }
  | { op: "release"; scope: string; key: string }
  | { op: "nonce"; key: string; expiresAt: number; now: number }
  | { op: "preview_quote_key"; candidate: string };

const PREVIEW_QUOTE_KEY = "preview-quote-key";

export class SupplierState {
  private readonly store: KvSessionStore;
  private readonly kv: KvLike;

  constructor(ctx: SupplierStateContext) {
    const kv: KvLike = { get: (k) => ctx.storage.get(k), put: (k, v) => ctx.storage.put(k, v), delete: (k) => ctx.storage.delete(k) };
    this.kv = kv;
    this.store = new KvSessionStore(kv);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/op") return new Response("not found", { status: 404 });
    const body = (await request.json()) as Op;
    switch (body.op) {
      case "get":
        return Response.json({ value: (await this.store.get(body.id)) ?? null });
      case "create":
        return Response.json({ value: await this.store.create(body.record) });
      case "cas":
        return Response.json({ value: await this.store.compareAndSet(body.expectedVersion, body.next) });
      case "claim":
        return Response.json({ value: await this.store.claim(body.scope, body.key, body.bodyHash) });
      case "finish":
        await this.store.finish(body.scope, body.key, body.response);
        return Response.json({ value: true });
      case "release":
        await this.store.release(body.scope, body.key);
        return Response.json({ value: true });
      case "nonce":
        return Response.json({ value: await this.store.claimNonce(body.key, body.expiresAt, body.now) });
      case "preview_quote_key": {
        // Preview and local only (preview.ts): the first candidate is kept, every caller gets that one.
        const kept = await this.kv.get(PREVIEW_QUOTE_KEY);
        if (kept === undefined) await this.kv.put(PREVIEW_QUOTE_KEY, body.candidate);
        return Response.json({ value: kept ?? body.candidate });
      }
      default:
        return new Response("unknown op", { status: 400 });
    }
  }
}

export interface DurableObjectStubLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

/** Worker-side SessionStore over the SupplierState stub. Any transport error throws. */
export class DurableSessionStore implements SessionStore {
  constructor(private readonly stub: DurableObjectStubLike) {}

  private async call<T>(op: Op): Promise<T> {
    const response = await this.stub.fetch("https://supplier-state/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(op) });
    if (response.status !== 200) throw new Error(`supplier state answered ${response.status}`);
    return ((await response.json()) as { value: T }).value;
  }

  async get(id: string): Promise<SessionRecord | undefined> {
    return (await this.call<SessionRecord | null>({ op: "get", id })) ?? undefined;
  }
  create(record: SessionRecord): Promise<boolean> {
    return this.call({ op: "create", record });
  }
  compareAndSet(expectedVersion: number, next: SessionRecord): Promise<boolean> {
    return this.call({ op: "cas", expectedVersion, next });
  }
  claim(scope: string, key: string, bodyHash: string): Promise<IdempotencyClaim> {
    return this.call({ op: "claim", scope, key, bodyHash });
  }
  async finish(scope: string, key: string, response: StoredResponse): Promise<void> {
    await this.call({ op: "finish", scope, key, response });
  }
  async release(scope: string, key: string): Promise<void> {
    await this.call({ op: "release", scope, key });
  }
  /** The deployment's kept throwaway quote key; `candidate` becomes it if there is none yet. */
  previewQuoteKey(candidate: string): Promise<string> {
    return this.call({ op: "preview_quote_key", candidate });
  }
  claimNonce(key: string, expiresAt: number, now: number): Promise<boolean> {
    return this.call({ op: "nonce", key, expiresAt, now });
  }
}
