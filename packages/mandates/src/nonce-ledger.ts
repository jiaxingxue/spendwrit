/**
 * Nonce ledger: each closed mandate's single nonce is consumed exactly once.
 *
 * - `NonceLedgerPort` is what verifiers use (verifyClosedMandate's `nonceLedger`).
 * - `SqlNonceStore` holds the logic over a SQLite handle shaped like Durable Object
 *   `ctx.storage.sql`; `InMemoryNonceStore` is the test/dev adapter.
 * - `NonceLedger` is the SQLite-backed Durable Object class. A Durable Object runs one request
 *   at a time and `sql.exec` is synchronous, so INSERT ... ON CONFLICT DO NOTHING followed by
 *   the rows-written check is atomic: of two concurrent consumers exactly one wins.
 * - `NonceLedgerClient` talks to the Durable Object over `stub.fetch` (no RPC class needed).
 *
 * services/nonce-ledger hosts it; Workers that use it bind it by script_name. See README "Bindings".
 */
import { PATTERNS, isRecord, isUnixSeconds, matches } from "./patterns.js";

export interface ConsumeInput {
  nonce: string;
  mandate_id: string;
  /** The mandate's exp (Unix seconds); the row is kept at least until then plus retention. */
  expires_at: number;
  /** Unix seconds; defaults to the store's clock. */
  now?: number;
}

export type ConsumeResult = { consumed: true; consumed_at: number } | { consumed: false; reason_code: "MANDATE_NONCE_REPLAYED"; consumed_at: number; mandate_id: string };

export interface NonceLedgerPort {
  /** Atomic consume-once. The first call for a nonce wins; every later call is a replay. */
  consume(input: ConsumeInput): Promise<ConsumeResult>;
  isConsumed(nonce: string): Promise<boolean>;
}

/** Rows are kept this long after the mandate's exp (a used nonce must outlive its mandate). */
export const DEFAULT_RETENTION_SECONDS = 7 * 24 * 3600;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function validate(input: ConsumeInput): void {
  if (!matches(PATTERNS.nonce, input.nonce)) throw new TypeError("nonce must be 22..86 base64url characters");
  if (!matches(PATTERNS.mandate_id, input.mandate_id)) throw new TypeError("mandate_id must match ^md[co]_");
  if (!isUnixSeconds(input.expires_at)) throw new TypeError("expires_at must be integer Unix seconds");
  if (input.now !== undefined && !isUnixSeconds(input.now)) throw new TypeError("now must be integer Unix seconds");
}

export class InMemoryNonceStore implements NonceLedgerPort {
  private readonly rows = new Map<string, { mandate_id: string; consumed_at: number; expires_at: number }>();

  constructor(private readonly clock: () => number = nowSeconds) {}

  async consume(input: ConsumeInput): Promise<ConsumeResult> {
    validate(input);
    const existing = this.rows.get(input.nonce);
    if (existing) return { consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", consumed_at: existing.consumed_at, mandate_id: existing.mandate_id };
    const consumed_at = input.now ?? this.clock();
    this.rows.set(input.nonce, { mandate_id: input.mandate_id, consumed_at, expires_at: input.expires_at });
    return { consumed: true, consumed_at };
  }

  async isConsumed(nonce: string): Promise<boolean> {
    return this.rows.has(nonce);
  }
}

/** The part of Durable Object `ctx.storage.sql` (SqlStorage) the store uses. */
export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[]; readonly rowsWritten: number };
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY NOT NULL, mandate_id TEXT NOT NULL, consumed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS nonces_expires_at ON nonces (expires_at)"
];

export class SqlNonceStore implements NonceLedgerPort {
  constructor(
    private readonly sql: SqlStorageLike,
    private readonly clock: () => number = nowSeconds,
    private readonly retentionSeconds: number = DEFAULT_RETENTION_SECONDS
  ) {
    for (const statement of SCHEMA) sql.exec(statement);
  }

  async consume(input: ConsumeInput): Promise<ConsumeResult> {
    return this.consumeSync(input);
  }

  /** Synchronous body: no await between the insert and the check, so nothing interleaves. */
  consumeSync(input: ConsumeInput): ConsumeResult {
    validate(input);
    const now = input.now ?? this.clock();
    const cursor = this.sql.exec("INSERT INTO nonces (nonce, mandate_id, consumed_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(nonce) DO NOTHING", input.nonce, input.mandate_id, now, input.expires_at);
    cursor.toArray();
    if (cursor.rowsWritten > 0) return { consumed: true, consumed_at: now };
    const row = this.sql.exec("SELECT mandate_id, consumed_at FROM nonces WHERE nonce = ?", input.nonce).toArray()[0];
    return { consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", consumed_at: Number(row?.consumed_at ?? 0), mandate_id: String(row?.mandate_id ?? "") };
  }

  async isConsumed(nonce: string): Promise<boolean> {
    return this.sql.exec("SELECT 1 AS hit FROM nonces WHERE nonce = ?", nonce).toArray().length > 0;
  }

  /** Delete rows whose mandate expired more than the retention period ago. Returns rows deleted. */
  purgeExpired(now: number = this.clock()): number {
    const cursor = this.sql.exec("DELETE FROM nonces WHERE expires_at < ?", now - this.retentionSeconds);
    cursor.toArray();
    return cursor.rowsWritten;
  }
}

/** The parts of DurableObjectState the class uses (keeps @cloudflare/workers-types optional). */
export interface DurableObjectStateLike {
  storage: { sql: SqlStorageLike; setAlarm?(scheduledTime: number): Promise<void>; getAlarm?(): Promise<number | null> };
}

const JSON_HEADERS = { "content-type": "application/json" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/**
 * SQLite-backed Durable Object. Routes (internal, called through NonceLedgerClient):
 * - POST /consume  {nonce, mandate_id, expires_at, now?} → 200 {consumed:true} | 409 {consumed:false, reason_code}
 *   (`now` is the verifier's clock, recorded as consumed_at; without it the DO uses its own.)
 * - GET  /status?nonce=...                         → 200 {consumed: boolean}
 * A daily alarm purges rows past retention.
 */
export class NonceLedger {
  readonly store: SqlNonceStore;

  /** The runtime calls new NonceLedger(ctx, env); env is not used. */
  constructor(private readonly ctx: DurableObjectStateLike) {
    this.store = new SqlNonceStore(ctx.storage.sql);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/consume") {
        const body: unknown = await request.json();
        if (!isRecord(body)) return json(400, { error: "body must be an object" });
        const input: ConsumeInput = { nonce: body.nonce as string, mandate_id: body.mandate_id as string, expires_at: body.expires_at as number };
        if (body.now !== undefined) input.now = body.now as number;
        const result = this.store.consumeSync(input);
        await this.scheduleCleanup();
        return json(result.consumed ? 200 : 409, result);
      }
      if (request.method === "GET" && url.pathname === "/status") {
        const nonce = url.searchParams.get("nonce") ?? "";
        if (!matches(PATTERNS.nonce, nonce)) return json(400, { error: "bad nonce" });
        return json(200, { consumed: await this.store.isConsumed(nonce) });
      }
      return json(404, { error: "not found" });
    } catch (err) {
      return json(400, { error: err instanceof Error ? err.message : "bad request" });
    }
  }

  async alarm(): Promise<void> {
    this.store.purgeExpired();
  }

  private async scheduleCleanup(): Promise<void> {
    const storage = this.ctx.storage;
    if (!storage.setAlarm || !storage.getAlarm) return;
    if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + 24 * 3600 * 1000);
  }
}

/** The part of a Durable Object stub the client uses. */
export interface DurableObjectStubLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** Check the DO's answer shape; anything unexpected throws, so the verifier fails closed. */
function parseConsumeResult(status: number, body: unknown): ConsumeResult {
  if (!isRecord(body) || typeof body.consumed !== "boolean" || !isUnixSeconds(body.consumed_at)) throw new Error("nonce ledger answered with a malformed consume result");
  if (body.consumed) {
    if (status !== 200) throw new Error("nonce ledger answered consumed:true with a non-200 status");
    return { consumed: true, consumed_at: body.consumed_at };
  }
  if (status !== 409 || body.reason_code !== "MANDATE_NONCE_REPLAYED" || typeof body.mandate_id !== "string") throw new Error("nonce ledger answered with a malformed replay result");
  return { consumed: false, reason_code: "MANDATE_NONCE_REPLAYED", consumed_at: body.consumed_at, mandate_id: body.mandate_id };
}

/** Verifier-side port backed by the NonceLedger Durable Object. Errors throw (callers fail closed). */
export class NonceLedgerClient implements NonceLedgerPort {
  constructor(private readonly stub: DurableObjectStubLike) {}

  async consume(input: ConsumeInput): Promise<ConsumeResult> {
    const response = await this.stub.fetch("https://nonce-ledger/consume", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ nonce: input.nonce, mandate_id: input.mandate_id, expires_at: input.expires_at, ...(input.now === undefined ? {} : { now: input.now }) })
    });
    if (response.status !== 200 && response.status !== 409) throw new Error(`nonce ledger answered ${response.status}`);
    return parseConsumeResult(response.status, await response.json());
  }

  async isConsumed(nonce: string): Promise<boolean> {
    const response = await this.stub.fetch(`https://nonce-ledger/status?nonce=${encodeURIComponent(nonce)}`);
    if (response.status !== 200) throw new Error(`nonce ledger answered ${response.status}`);
    const body = (await response.json()) as { consumed?: unknown };
    if (typeof body.consumed !== "boolean") throw new Error("nonce ledger answered without a boolean");
    return body.consumed;
  }
}
