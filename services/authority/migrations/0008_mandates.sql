-- SpendWrit closed mandates and checkout. Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One closed mandate per award, ever: a purchase is attempted once (UNIQUE award_id). The mandate
-- itself is never stored, only a summary and the digest of the presentation, so nothing here can be
-- replayed. The row is written before the mandate leaves the authority. complete_key is the
-- Idempotency-Key of the one complete request.
-- Used or not is on its card (payment_cards.state 'used'); state here is what the authority did.
CREATE TABLE mandates (
  mandate_id TEXT PRIMARY KEY NOT NULL,
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  award_id TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  checkout_session_id TEXT NOT NULL,
  complete_key TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL UNIQUE,
  approved_action_digest TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  presentation_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('issued', 'revoked')),
  order_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX mandates_by_requisition ON mandates (requisition_id);
CREATE INDEX mandates_by_run ON mandates (org_id, demo_run, state);

-- What a card can be locked to besides the amount: the merchant's category and country. The same
-- synthetic values as services/supplier-kit/src/configs.ts, which a charge carries.
ALTER TABLE payment_merchants ADD COLUMN category_code TEXT;
ALTER TABLE payment_merchants ADD COLUMN country TEXT;
UPDATE payment_merchants SET category_code = '5021', country = 'US' WHERE merchant_id = 'spendwrit-supplier-a';
UPDATE payment_merchants SET category_code = '5045', country = 'US' WHERE merchant_id = 'spendwrit-supplier-b';
UPDATE payment_merchants SET category_code = '5399', country = 'US' WHERE merchant_id = 'spendwrit-supplier-c';
