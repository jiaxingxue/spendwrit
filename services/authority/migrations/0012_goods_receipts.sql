-- SpendWrit goods received (design 2.3 step 11). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One row per purchase whose goods someone confirmed. The primary key lets exactly one confirmation
-- commit, whatever races. The purchase itself stays "paid" in requests and requisitions, so nothing
-- that reads a paid purchase (checkout, spend, QuickBooks) changes; its status reads this table.
-- The write's request ID and first answer are kept here, as requests does for the other writes.
CREATE TABLE goods_receipts (
  requisition_id TEXT PRIMARY KEY NOT NULL REFERENCES requisitions (requisition_id),
  request_id TEXT NOT NULL UNIQUE,
  receipt_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  ack_json TEXT NOT NULL,
  received_at TEXT NOT NULL
);
