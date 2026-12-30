-- SpendWrit payout details (src/payout.ts). Sandbox only: every row is synthetic, and no reference
-- here is a bank account.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Where each supplier is paid, as known when it joined the list. Never changed: a change that the
-- owner confirmed is a row in payout_confirmations.
CREATE TABLE supplier_payouts (
  org_id TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  PRIMARY KEY (org_id, merchant_id)
);
INSERT INTO supplier_payouts (org_id, merchant_id, account_ref) VALUES
  ('org_juniper_bakery', 'spendwrit-supplier-a', 'SYNTHETIC-PAYOUT-A-0001'),
  ('org_juniper_bakery', 'spendwrit-supplier-b', 'SYNTHETIC-PAYOUT-B-0001'),
  ('org_juniper_bakery', 'spendwrit-supplier-c', 'SYNTHETIC-PAYOUT-C-0001');

-- Every signed answer that a purchase relied on: read before the award, and again before payment.
CREATE TABLE payout_reads (
  read_id TEXT PRIMARY KEY NOT NULL,
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  merchant_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('award', 'payment')),
  account_ref TEXT NOT NULL,
  -- What this buyer had accepted at that moment.
  known_ref TEXT NOT NULL,
  jws TEXT NOT NULL,
  read_at TEXT NOT NULL
);
CREATE INDEX payout_reads_by_purchase ON payout_reads (requisition_id, merchant_id);

-- New details the owner confirmed, written in the same transaction as the approval. They count for
-- later purchases of the same demo run, unless the change was a visitor's own test: then for that
-- purchase only.
CREATE TABLE payout_confirmations (
  card_id TEXT PRIMARY KEY NOT NULL REFERENCES approval_cards (card_id),
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  is_test INTEGER NOT NULL CHECK (is_test IN (0, 1)),
  actor_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);
CREATE INDEX payout_confirmations_by_run ON payout_confirmations (org_id, demo_run, merchant_id);

-- A purchase its own visitor asked to be a test of changed payout details (src/demo-tests.ts).
-- A table of its own, because demo_tests (0013) lists the tests it can hold.
CREATE TABLE payout_tests (
  requisition_id TEXT PRIMARY KEY NOT NULL REFERENCES requisitions (requisition_id)
);

-- What the check of a supplier's payout details found when its quote arrived. NULL: not checked,
-- because the quote itself was not valid or came before this migration.
ALTER TABLE quotes ADD COLUMN payout_check TEXT CHECK (payout_check IN ('same', 'changed', 'unreadable', 'bad_signature', 'wrong_details'));
