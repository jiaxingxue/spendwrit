/**
 * Test helper: the real D1ReceiptLog over node:sqlite with self-provisioned throwaway keys, plus
 * synchronous reads of the sealed receipts for assertions. Synthetic data only.
 */
import type { Receipt } from "@spendwrit/contracts";
import { D1ReceiptLog } from "../src/receipts.js";
import { SigningKeys } from "../src/signing-keys.js";
import type { SqliteD1 } from "./sqlite-d1.js";

export class TestReceiptLog extends D1ReceiptLog {
  readonly signingKeys: SigningKeys;

  constructor(
    private readonly sqlite: SqliteD1,
    keys: SigningKeys = new SigningKeys({ DEPLOYMENT: "local" }, sqlite)
  ) {
    super(sqlite, keys);
    this.signingKeys = keys;
  }

  /** Every sealed receipt, chain by chain, in the order sealed. */
  get records(): Receipt[] {
    return (this.sqlite.db.prepare("SELECT receipt_json FROM receipts ORDER BY chain_id, seq").all() as { receipt_json: string }[]).map((r) => JSON.parse(r.receipt_json) as Receipt);
  }

  forRequest(request_id: string): Receipt[] {
    return this.records.filter((r) => r.request_id === request_id);
  }
}
