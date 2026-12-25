-- SpendWrit signed receipts (WS3 chain in the authority's D1). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Sealed receipts, exactly as signed (contracts schemas/receipt.json). One chain per org and demo
-- run, so a visitor's chain stays short and holds nobody else's purchases. The primary key makes
-- seq gap-free under concurrent writers: two writers that seal the same seq cannot both commit.
CREATE TABLE receipts (
  chain_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  receipt_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  request_id TEXT NOT NULL,
  event TEXT NOT NULL,
  hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, seq)
) WITHOUT ROWID;
CREATE INDEX receipts_by_request ON receipts (request_id, seq);

-- Append-only: the database itself refuses to change or remove a sealed receipt.
CREATE TRIGGER receipts_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
-- INSERT OR REPLACE would remove the old row without firing the delete trigger. The message reads
-- like SQLite's own, because a writer that lost a race for a position tells by it (src/d1.ts).
CREATE TRIGGER receipts_no_replace BEFORE INSERT ON receipts WHEN EXISTS (SELECT 1 FROM receipts r WHERE r.receipt_id = NEW.receipt_id OR (r.chain_id = NEW.chain_id AND r.seq = NEW.seq)) BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: receipts are append-only'); END;

-- A purchase is exported by its requisition's request IDs.
CREATE INDEX requests_by_requisition ON requests (requisition_id);

-- Receipts waiting to be sealed. A step queues its receipt in the same transaction as the change it
-- records, so a committed step always has one. Sealing (chain position, hash, signature) follows
-- and removes the row. With no signing key, rows wait here: nothing unsigned is ever exported.
CREATE TABLE receipt_outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  draft_json TEXT NOT NULL,
  queued_at TEXT NOT NULL
);
CREATE INDEX receipt_outbox_by_run ON receipt_outbox (org_id, demo_run, outbox_id);

-- PREVIEW AND LOCAL ONLY. Previews hold no production secret, so each preview database makes its own
-- throwaway signing keys on first use (src/signing-keys.ts). Production never reads or writes this
-- table: its keys are Worker secrets made by the Generate keys workflow.
CREATE TABLE preview_signing_keys (
  purpose TEXT PRIMARY KEY NOT NULL CHECK (purpose IN ('receipt', 'mandate', 'approval', 'web_bot_auth')),
  kid TEXT NOT NULL UNIQUE,
  private_jwk TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- What the approver approved, carried from the closed mandate to the card, so the card_minted and
-- authorization_decided receipts can name it (contracts receipt.json approved_action_digest).
ALTER TABLE payment_cards ADD COLUMN approved_action_digest TEXT;
