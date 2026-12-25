-- SpendWrit approvals (WS4 approver inbox). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One card per award (a purchase may need a second award, and so a second card), written in the same transaction as the award and never changed. card_json is
-- the contract's approval card (schemas/approval-card.json) without its status, built only from
-- fields the supplier signed and the policy decision. approved_action_digest names exactly what an
-- approver approves (receipt.json), so nothing about the purchase can change afterwards unnoticed.
CREATE TABLE approval_cards (
  card_id TEXT PRIMARY KEY NOT NULL,
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  award_id TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  required_role TEXT NOT NULL CHECK (required_role IN ('manager', 'owner', 'reviewer')),
  decision_digest TEXT NOT NULL,
  approved_action_digest TEXT NOT NULL,
  card_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX approval_cards_by_run ON approval_cards (org_id, demo_run, created_at);
CREATE INDEX approval_cards_by_requisition ON approval_cards (requisition_id, created_at);

-- How a card ended. The primary key lets exactly one decision (or the expiry) commit, whatever races.
-- No row means the card is pending. approver_signature_json is set only on an approval.
CREATE TABLE approval_decisions (
  card_id TEXT PRIMARY KEY NOT NULL REFERENCES approval_cards (card_id),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'denied', 'expired')),
  request_id TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  method TEXT CHECK (method IN ('inbox', 'slack', 'inbox_passkey')),
  comment TEXT,
  approver_signature_json TEXT,
  receipt_id TEXT,
  decided_at TEXT NOT NULL,
  CHECK (decision = 'expired' OR (method IS NOT NULL AND request_id IS NOT NULL AND receipt_id IS NOT NULL)),
  CHECK ((decision = 'approved') = (approver_signature_json IS NOT NULL))
);
