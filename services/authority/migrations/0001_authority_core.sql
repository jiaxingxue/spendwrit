-- SpendWrit authority core (WS4, Day 4). D1 (SQLite). Sandbox only: every row is synthetic.
-- Money is always integer minor units plus an ISO 4217 currency column; never REAL.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Every browser write, keyed by its request ID (= the Idempotency-Key header).
-- body_hash binds the key to one action and body; ack_json is the WriteAck returned the first time.
CREATE TABLE requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create_requisition', 'request_quotes', 'approval_decision', 'kill_switch')),
  body_hash TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  requisition_id TEXT,
  receipt_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  outcome TEXT,
  reason_codes TEXT NOT NULL DEFAULT '[]',
  next TEXT,
  ack_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE requisitions (
  requisition_id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL UNIQUE REFERENCES requests (request_id),
  receipt_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  requester_role TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('assisted', 'autonomous')),
  items_json TEXT NOT NULL,
  budget_cap_minor INTEGER NOT NULL CHECK (budget_cap_minor > 0),
  currency TEXT NOT NULL,
  need_by TEXT NOT NULL,
  delivery_postcode TEXT,
  category TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Every policy decision (PolicyOutcome JSON), pre-check and award. The latest per requisition is
-- what GET /api/requisitions/{id}/decision returns.
CREATE TABLE decisions (
  decision_id TEXT PRIMARY KEY NOT NULL,
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  request_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL,
  outcome_json TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX decisions_by_requisition ON decisions (requisition_id, seq);

-- One row per supplier asked in a quote round. state: sent, received, denied, outcome_unknown.
-- outcome_unknown is final: the authority never retries a supplier call whose outcome it can't confirm.
CREATE TABLE quote_requests (
  quote_request_id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL REFERENCES requests (request_id),
  requisition_id TEXT NOT NULL REFERENCES requisitions (requisition_id),
  merchant_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sent', 'received', 'denied', 'outcome_unknown')),
  sent_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX quote_requests_by_request ON quote_requests (request_id);

-- Quotes as received (compact JWS kept verbatim) and the verdict on each.
CREATE TABLE quotes (
  quote_request_id TEXT PRIMARY KEY NOT NULL REFERENCES quote_requests (quote_request_id),
  requisition_id TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  quote_id TEXT,
  quote_hash TEXT NOT NULL,
  jws TEXT NOT NULL,
  revised_jws TEXT,
  revised_quote_hash TEXT,
  final_total_minor INTEGER,
  currency TEXT,
  compliant INTEGER NOT NULL CHECK (compliant IN (0, 1)),
  reason_codes TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE awards (
  award_id TEXT PRIMARY KEY NOT NULL,
  requisition_id TEXT NOT NULL UNIQUE REFERENCES requisitions (requisition_id),
  request_id TEXT NOT NULL,
  award_json TEXT NOT NULL,
  awarded_at TEXT NOT NULL
);

-- Spend history for the split aggregator (per org, payee and category, 14 days). One row per
-- requisition: the cap at pre-check, replaced by the awarded total and payee at award.
-- active = 0 for blocked requisitions, which are not spend.
CREATE TABLE spend_records (
  requisition_id TEXT PRIMARY KEY NOT NULL REFERENCES requisitions (requisition_id),
  request_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  category TEXT NOT NULL,
  merchant_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
);
CREATE INDEX spend_by_org_time ON spend_records (org_id, created_at);

-- Organisation flags. kill_switch_active is read here; WS5 owns engaging it (Day 5+).
CREATE TABLE org_settings (
  org_id TEXT PRIMARY KEY NOT NULL,
  solo_mode INTEGER NOT NULL CHECK (solo_mode IN (0, 1)),
  strict_owner INTEGER NOT NULL CHECK (strict_owner IN (0, 1)),
  kill_switch_active INTEGER NOT NULL CHECK (kill_switch_active IN (0, 1))
);

-- Budget per period (YYYY-Qn). A period with no row has nothing left (fail closed: BUDGET_EXCEEDED).
CREATE TABLE budgets (
  org_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  PRIMARY KEY (org_id, period)
);

-- Vendor registry snapshot: verified-vendor flag, AgentFacts result and OFAC snapshot result.
-- TODO(WS6, Day 5): AgentFacts signature check and the deterministic OFAC matcher fill these.
CREATE TABLE vendors (
  merchant_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
  agentfacts_valid INTEGER NOT NULL CHECK (agentfacts_valid IN (0, 1)),
  ofac TEXT NOT NULL CHECK (ofac IN ('clear', 'grey_band', 'match')),
  payout_details_changed INTEGER NOT NULL CHECK (payout_details_changed IN (0, 1))
);

-- Reference unit-price band per category (price list snapshot) for price reasonableness.
CREATE TABLE price_references (
  category TEXT PRIMARY KEY NOT NULL,
  unit_minor INTEGER NOT NULL,
  band_low_minor INTEGER NOT NULL,
  band_high_minor INTEGER NOT NULL,
  currency TEXT NOT NULL
);

-- Synthetic seed data (Juniper Bakery Co. is fictional).
INSERT INTO org_settings (org_id, solo_mode, strict_owner, kill_switch_active) VALUES ('org_juniper_bakery', 0, 0, 0);
INSERT INTO budgets (org_id, period, amount_minor, currency) VALUES ('org_juniper_bakery', '2026-Q4', 1200000, 'USD');
INSERT INTO budgets (org_id, period, amount_minor, currency) VALUES ('org_juniper_bakery', '2027-Q1', 1200000, 'USD');
INSERT INTO budgets (org_id, period, amount_minor, currency) VALUES ('org_juniper_bakery', '2027-Q2', 1200000, 'USD');
INSERT INTO vendors (merchant_id, name, origin, verified, agentfacts_valid, ofac, payout_details_changed) VALUES ('spendwrit-supplier-a', 'Supplier A Office Furniture (synthetic)', 'https://spendwrit-supplier-a.pages.dev', 1, 1, 'clear', 0);
INSERT INTO vendors (merchant_id, name, origin, verified, agentfacts_valid, ofac, payout_details_changed) VALUES ('spendwrit-supplier-b', 'Supplier B IT Equipment (synthetic)', 'https://spendwrit-supplier-b.pages.dev', 1, 1, 'clear', 0);
INSERT INTO vendors (merchant_id, name, origin, verified, agentfacts_valid, ofac, payout_details_changed) VALUES ('spendwrit-supplier-c', 'Supplier C General Supplies (synthetic)', 'https://spendwrit-supplier-c.pages.dev', 1, 1, 'clear', 0);
INSERT INTO price_references (category, unit_minor, band_low_minor, band_high_minor, currency) VALUES ('office_furniture', 25500, 18000, 36000, 'USD');
