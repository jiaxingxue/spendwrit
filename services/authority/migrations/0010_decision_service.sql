-- The outside decision check. Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Every category a purchase is checked under (JSON array). The split rule counts a purchase in each.
-- NULL on rows written before this migration: only their `category` counts.
ALTER TABLE spend_records ADD COLUMN categories TEXT;

-- What the outside decision service has cost, in billionths of a US dollar, against a fixed cap.
CREATE TABLE decision_service_spend (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  spent_nanos INTEGER NOT NULL CHECK (spent_nanos >= 0)
);
INSERT INTO decision_service_spend (id, spent_nanos) VALUES (1, 0);
