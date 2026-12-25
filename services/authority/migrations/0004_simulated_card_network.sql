-- SpendWrit simulated card network (WS5, P-WS5-5). D1 (SQLite). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Which card network a card was minted on. The webhook declines an authorization for a card minted
-- on the other network (CARD_NETWORK_MODE changed since): a mode mismatch is refused, never bridged.
-- Existing rows were minted at Stripe.
ALTER TABLE payment_cards ADD COLUMN card_network TEXT NOT NULL DEFAULT 'stripe_issuing_sandbox' CHECK (card_network IN ('stripe_issuing_sandbox', 'simulated'));

-- Cards of the simulated card network (CARD_NETWORK_MODE = "simulated"): no Stripe call is made, so
-- this table records what Stripe would hold: the same spending controls, lifecycle controls and
-- metadata the Stripe card would get, and its status (inactive = frozen by the kill switch, a
-- recorded simulated step). idempotency_key plays Stripe's Idempotency-Key: one card per mandate.
CREATE TABLE payment_simulated_cards (
  card_ref TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  cardholder TEXT NOT NULL,
  currency TEXT NOT NULL,
  spending_controls_json TEXT NOT NULL,
  lifecycle_controls_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive', 'canceled')),
  frozen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
