/**
 * Receipt seam. Every step appends one record (contracts schemas/receipt.json) bound to the
 * browser request ID. The authority assigns receipt_id itself so the WriteAck can name it before
 * the record is sealed.
 *
 * TODO(WS3, when PR #14 merges): replace InMemoryReceiptLog with @spendwrit/receipts: persist the
 * chain head in D1, seal with `sealReceipt(head, draft, signer)` using RECEIPT_SIGNING_JWK, append
 * inside the same D1 batch as the state change it records, and serve GET /api/receipts/{id},
 * GET /api/receipts/chain and /.well-known/jwks.json. Until then nothing here is signed and
 * nothing is exported.
 */
import type { Receipt } from "@spendwrit/contracts";

/** What a caller supplies; the log adds chain_id, seq, prev_hash, hash and signature. Same shape as WS3's ReceiptDraft. */
export type ReceiptDraft = Omit<Receipt, "chain_id" | "seq" | "prev_hash" | "hash" | "signature">;

export interface AppendedReceipt {
  receipt_id: Receipt["receipt_id"];
  seq: number;
  hash: string;
}

export interface ReceiptLog {
  append(draft: ReceiptDraft): Promise<AppendedReceipt>;
}

/**
 * In-memory fake: an unsigned hash chain (SHA-256 over a stable JSON form) kept per isolate.
 * Good enough for tests and local runs; it loses everything on restart, which is why it is a fake.
 */
export class InMemoryReceiptLog implements ReceiptLog {
  readonly records: (ReceiptDraft & { seq: number; prev_hash: string; hash: string })[] = [];

  async append(draft: ReceiptDraft): Promise<AppendedReceipt> {
    if (this.records.some((r) => r.receipt_id === draft.receipt_id)) {
      throw new Error(`receipts: duplicate receipt_id ${draft.receipt_id}`);
    }
    const seq = this.records.length;
    const prev_hash = seq === 0 ? "A".repeat(43) : this.records[seq - 1]!.hash;
    const text = stableJson({ ...draft, seq, prev_hash });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
    const hash = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    this.records.push({ ...structuredClone(draft), seq, prev_hash, hash });
    return { receipt_id: draft.receipt_id, seq, hash };
  }

  forRequest(request_id: string): (ReceiptDraft & { seq: number })[] {
    return this.records.filter((r) => r.request_id === request_id);
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
