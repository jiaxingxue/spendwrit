/**
 * The authority's receipt log: signed, hash-chained receipts (@spendwrit/receipts, WS3) kept in D1.
 *
 * Two steps, so a committed change always has its receipt:
 *   1. `stage` returns a statement that queues the receipt. The caller puts it in the same D1 batch
 *      as the change it records: both commit or neither does.
 *   2. `flush` seals what is queued (chain position, previous hash, hash, ES256 signature) and moves
 *      it to the append-only `receipts` table. Concurrent flushes are safe: the (chain_id, seq) key
 *      lets one commit and the other starts again from the new head.
 * `append` does both, for a step whose receipt can only be written afterwards.
 *
 * With no receipt key (production before Generate keys has run) receipts wait in the queue and are
 * sealed in order once there is one. Nothing unsigned is ever returned or exported.
 *
 * One chain per org and demo run: a visitor's chain is short enough to verify quickly and holds
 * nobody else's purchases.
 */
import type { ChainExport, HttpsOrigin, Receipt } from "@spendwrit/contracts";
import { checkDraft, DEFAULT_MAX_RECEIPTS, exportChain, genesisHead, headAfter, sealReceipt, type ChainHead, type ReceiptDraft } from "@spendwrit/receipts";
import { isUniqueViolation, type D1DatabaseLike, type D1PreparedStatementLike, type D1Value } from "./d1.js";
import { base64url } from "./ids.js";
import type { SigningKeys } from "./signing-keys.js";

export type { ReceiptDraft };

/** The chain a receipt belongs to. `demo_run` is DEFAULT_DEMO_RUN where the session carries none. */
export interface ReceiptScope {
  org_id: string;
  demo_run: string;
}

/** Queue the receipt only if this SELECT finds a row, evaluated inside the caller's batch. */
export interface StageCondition {
  select: string;
  values: D1Value[];
}

export interface ReceiptLog {
  /** A statement for the caller's batch. Throws at once on a draft that could never be sealed. */
  stage(scope: ReceiptScope, draft: ReceiptDraft, onlyIf?: StageCondition): D1PreparedStatementLike;
  /** Seal everything queued for the chain. Never throws: what fails stays queued for the next flush. */
  flush(scope: ReceiptScope): Promise<void>;
  /** Queue and seal. Throws only if the receipt could not even be queued. */
  append(scope: ReceiptScope, draft: ReceiptDraft): Promise<void>;
}

const FLUSH_BATCH = 20;
const FLUSH_ATTEMPTS = 10;

/** A chain's ID: derived, so writers need no lookup, and hashed, so it does not show the run ID. */
export async function chainIdFor(scope: ReceiptScope): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["spendwrit/receipt-chain/v1", scope.org_id, scope.demo_run]))));
  return `chn_${base64url(digest).slice(0, 32)}`;
}

export class D1ReceiptLog implements ReceiptLog {
  constructor(
    private readonly db: D1DatabaseLike,
    private readonly keys: Pick<SigningKeys, "signer">
  ) {}

  stage(scope: ReceiptScope, draft: ReceiptDraft, onlyIf?: StageCondition): D1PreparedStatementLike {
    checkDraft(draft);
    const columns = "INSERT INTO receipt_outbox (receipt_id, org_id, demo_run, draft_json, queued_at)";
    const values = [draft.receipt_id, scope.org_id, scope.demo_run, JSON.stringify(draft), draft.recorded_at];
    return onlyIf
      ? this.db.prepare(`${columns} SELECT ?, ?, ?, ?, ? WHERE EXISTS (${onlyIf.select})`).bind(...values, ...onlyIf.values)
      : this.db.prepare(`${columns} VALUES (?, ?, ?, ?, ?)`).bind(...values);
  }

  async append(scope: ReceiptScope, draft: ReceiptDraft): Promise<void> {
    await this.stage(scope, draft).run();
    await this.flush(scope);
  }

  async flush(scope: ReceiptScope): Promise<void> {
    try {
      await this.#seal(scope);
    } catch (error) {
      console.error("authority: receipts are queued but not sealed yet", (error as Error)?.message);
    }
  }

  async #seal(scope: ReceiptScope): Promise<void> {
    const signer = await this.keys.signer("receipt");
    if (!signer) {
      console.error("authority: no receipt signing key on this deployment; receipts stay queued");
      return;
    }
    const chain_id = await chainIdFor(scope);
    let conflicts = 0;
    for (;;) {
      const queued = (await this.db.prepare("SELECT outbox_id, draft_json FROM receipt_outbox WHERE org_id = ? AND demo_run = ? ORDER BY outbox_id LIMIT ?").bind(scope.org_id, scope.demo_run, FLUSH_BATCH).all<{ outbox_id: number; draft_json: string }>()).results;
      if (queued.length === 0) return;
      let head = await this.#head(chain_id);
      const statements: D1PreparedStatementLike[] = [];
      for (const row of queued) {
        const receipt = await sealReceipt(head, JSON.parse(row.draft_json) as ReceiptDraft, signer);
        head = headAfter(receipt);
        statements.push(
          this.db
            .prepare("INSERT INTO receipts (chain_id, seq, receipt_id, org_id, demo_run, request_id, event, hash, receipt_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(chain_id, receipt.seq, receipt.receipt_id, scope.org_id, scope.demo_run, receipt.request_id, receipt.event, receipt.hash, JSON.stringify(receipt), receipt.recorded_at),
          this.db.prepare("DELETE FROM receipt_outbox WHERE outbox_id = ?").bind(row.outbox_id)
        );
      }
      try {
        await this.db.batch(statements);
      } catch (error) {
        // Another flush sealed first: read the new head and whatever is still queued.
        if (!isUniqueViolation(error) || ++conflicts >= FLUSH_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * conflicts));
        continue;
      }
      if (queued.length < FLUSH_BATCH) return;
    }
  }

  async #head(chain_id: string): Promise<ChainHead> {
    const last = await this.db.prepare("SELECT receipt_json FROM receipts WHERE chain_id = ? ORDER BY seq DESC LIMIT 1").bind(chain_id).first<{ receipt_json: string }>();
    return last ? headAfter(JSON.parse(last.receipt_json) as Receipt) : genesisHead(chain_id);
  }

  // ---------------------------------------------------------------- reads (sealed receipts only)

  async get(scope: ReceiptScope, receipt_id: string): Promise<Receipt | null> {
    const row = await this.db.prepare("SELECT receipt_json FROM receipts WHERE receipt_id = ? AND org_id = ? AND demo_run = ?").bind(receipt_id, scope.org_id, scope.demo_run).first<{ receipt_json: string }>();
    return row ? (JSON.parse(row.receipt_json) as Receipt) : null;
  }

  /** The chain that holds a request's receipts, and the seq of the last one; null if there is none. */
  async locate(request_id: string): Promise<{ scope: ReceiptScope; last_seq: number } | null> {
    const row = await this.db.prepare("SELECT org_id, demo_run, seq FROM receipts WHERE request_id = ? ORDER BY seq DESC LIMIT 1").bind(request_id).first<{ org_id: string; demo_run: string; seq: number }>();
    return row ? { scope: { org_id: row.org_id, demo_run: row.demo_run }, last_seq: Number(row.seq) } : null;
  }

  /**
   * The signed chain export (contracts chain-export.json), oldest first, up to `to_seq` if given.
   * Null when the range holds no sealed receipt. At most DEFAULT_MAX_RECEIPTS, the most a verifier
   * accepts in one export; the rest is read with `from_seq`.
   */
  async export(scope: ReceiptScope, options: { issuer: HttpsOrigin; exported_at: string; from_seq?: number; to_seq?: number }): Promise<ChainExport | null> {
    const rows = (
      await this.db
        .prepare("SELECT receipt_json FROM receipts WHERE chain_id = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?")
        .bind(await chainIdFor(scope), options.from_seq ?? 0, options.to_seq ?? Number.MAX_SAFE_INTEGER, DEFAULT_MAX_RECEIPTS)
        .all<{ receipt_json: string }>()
    ).results;
    if (rows.length === 0) return null;
    return exportChain({ issuer: options.issuer, receipts: rows.map((r) => JSON.parse(r.receipt_json) as Receipt), exported_at: options.exported_at });
  }
}
