-- SpendWrit demo tests (src/demo-tests.ts). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- A purchase its own visitor asked to be a test of Supplier C. Written with the purchase and never
-- changed. A purchase without a row is a normal one.
CREATE TABLE demo_tests (
  requisition_id TEXT PRIMARY KEY NOT NULL REFERENCES requisitions (requisition_id),
  test TEXT NOT NULL CHECK (test IN ('overcharge', 'supplier_note'))
);
