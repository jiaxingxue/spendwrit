-- SpendWrit payments (WS5, Day 5). D1 (SQLite). Sandbox only: every row is synthetic.
-- Money is integer minor units plus an ISO 4217 currency column; never REAL.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One Stripe Issuing card per closed mandate (single use). The webhook finds the mandate by card_ref.
-- state: open (mandate usable), used (its nonce was consumed by an approved authorization),
-- revoked (kill switch or expiry; never reopened). stripe_status mirrors the card status we last set
-- at Stripe (inactive = frozen); the webhook enforces state regardless of stripe_status.
CREATE TABLE payment_cards (
  card_ref TEXT PRIMARY KEY NOT NULL,
  mandate_id TEXT NOT NULL UNIQUE,
  card_kind TEXT NOT NULL CHECK (card_kind IN ('single_use', 'velocity')),
  org_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  merchant_network_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  expires_at_s INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'used', 'revoked')),
  stripe_status TEXT NOT NULL CHECK (stripe_status IN ('active', 'inactive', 'canceled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX payment_cards_by_org_state ON payment_cards (org_id, state);

-- The webhook's own nonce ledger: a nonce row is written exactly once, in the same D1 transaction
-- that moves the card from open to used. Separate from the supplier-side NonceLedger Durable Object
-- (packages/mandates), which consumes the same nonce at UCP complete.
CREATE TABLE payment_nonces (
  nonce TEXT PRIMARY KEY NOT NULL,
  mandate_id TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  expires_at_s INTEGER NOT NULL
);

-- Webhook decision records (contracts schemas/webhook-decision.json) for WS3 receipts.
CREATE TABLE payment_webhook_decisions (
  record_id TEXT PRIMARY KEY NOT NULL,
  authorization_ref TEXT NOT NULL,
  card_ref TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'decline')),
  reason_code TEXT NOT NULL,
  record_json TEXT NOT NULL,
  decided_at TEXT NOT NULL
);
CREATE INDEX payment_webhook_decisions_by_auth ON payment_webhook_decisions (authorization_ref);

-- Kill switch state per org (contracts schemas/kill-switch.json). org_settings.kill_switch_active
-- (migration 0001) is updated in the same transaction; policy and the webhook read that flag.
CREATE TABLE payment_kill_switch (
  org_id TEXT PRIMARY KEY NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  frozen_cards INTEGER NOT NULL CHECK (frozen_cards >= 0),
  revoked_mandates INTEGER NOT NULL CHECK (revoked_mandates >= 0),
  elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
  receipt_id TEXT
);

-- Network merchant directory: the synthetic network ID a supplier's sim-acquirer charge carries
-- (Stripe merchant_data.network_id) mapped to the SpendWrit merchant ID it belongs to.
CREATE TABLE payment_merchants (
  network_id TEXT PRIMARY KEY NOT NULL,
  merchant_id TEXT NOT NULL
);

-- Synthetic seed data (Juniper Bakery Co. and the three suppliers are fictional).
INSERT INTO payment_kill_switch (org_id, active, changed_at, changed_by, frozen_cards, revoked_mandates, elapsed_ms) VALUES ('org_juniper_bakery', 0, '2026-12-22T00:00:00Z', 'svc_authority', 0, 0, 0);
INSERT INTO payment_merchants (network_id, merchant_id) VALUES ('SYNTHA0001', 'spendwrit-supplier-a');
INSERT INTO payment_merchants (network_id, merchant_id) VALUES ('SYNTHB0001', 'spendwrit-supplier-b');
INSERT INTO payment_merchants (network_id, merchant_id) VALUES ('SYNTHC0001', 'spendwrit-supplier-c');
