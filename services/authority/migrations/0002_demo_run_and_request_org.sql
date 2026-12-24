-- SpendWrit authority (WS4, PR #20 review). D1 (SQLite). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- The org a request belongs to, so status lookups and idempotency replays are scoped to the
-- caller's org. NULL only on rows written before this migration (treated as the requisition's org).
ALTER TABLE requests ADD COLUMN org_id TEXT;

-- Demo run (sandbox tenant) of each spend record, from the persona session's signed `run` claim.
-- The split aggregator and budget read only the active run's history, so a second guided demo
-- inside 14 days is not aggregated with the first. "Reset demo" deactivates one run only.
-- The policy and its 14-day window are unchanged.
ALTER TABLE spend_records ADD COLUMN demo_run TEXT NOT NULL DEFAULT 'default';

CREATE INDEX spend_by_org_run_time ON spend_records (org_id, demo_run, created_at);
