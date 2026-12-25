-- SpendWrit payments: kill switch scoped to one demo run (PR #33 review). D1 (SQLite). Sandbox only.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- Demo run (sandbox tenant) a card was minted in. Judge-mode sessions always carry a run, so a
-- judge-mode owner's kill switch revokes and freezes only that run's cards. 'default' = no run.
ALTER TABLE payment_cards ADD COLUMN demo_run TEXT NOT NULL DEFAULT 'default';

CREATE INDEX payment_cards_by_org_run_state ON payment_cards (org_id, demo_run, state);

-- Kill switch state per (org, demo run), same columns as payment_kill_switch (contracts
-- schemas/kill-switch.json). The org-wide switch (payment_kill_switch + org_settings.kill_switch_active)
-- is unchanged and still applies to every run; a run's switch applies to that run only.
CREATE TABLE payment_run_kill_switch (
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  frozen_cards INTEGER NOT NULL CHECK (frozen_cards >= 0),
  revoked_mandates INTEGER NOT NULL CHECK (revoked_mandates >= 0),
  elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
  receipt_id TEXT,
  PRIMARY KEY (org_id, demo_run)
);
