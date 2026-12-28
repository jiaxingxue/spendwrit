-- SpendWrit QuickBooks Online sync. Intuit sandbox company only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- The one connection. Both tokens are encrypted (AES-GCM, QBO_TOKEN_KEY) before they get here.
-- refresh_lease lets one caller refresh at a time, because Intuit replaces the refresh token.
CREATE TABLE qbo_connection (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  realm_id TEXT NOT NULL,
  access_token TEXT NOT NULL,
  access_expires_at INTEGER NOT NULL,
  refresh_token TEXT NOT NULL,
  refresh_lease INTEGER NOT NULL DEFAULT 0,
  connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row per paid purchase that was, or is being, written to QuickBooks. The rows are what the
-- limits count (src/quickbooks.ts). A failure here never changes the purchase.
CREATE TABLE qbo_syncs (
  requisition_id TEXT PRIMARY KEY NOT NULL REFERENCES requisitions (requisition_id),
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  attach_tried INTEGER NOT NULL DEFAULT 0 CHECK (attach_tried IN (0, 1)),
  bill_unlinked INTEGER NOT NULL DEFAULT 0 CHECK (bill_unlinked IN (0, 1)),
  purchase_order_id TEXT,
  bill_id TEXT
);
CREATE INDEX qbo_syncs_by_time ON qbo_syncs (created_at);
CREATE INDEX qbo_syncs_by_run ON qbo_syncs (org_id, demo_run);
