-- The owner's passkey (src/passkeys.ts). Only adds tables. Synthetic sandbox data only.

-- One-time questions to a device: to register it ("register") or to approve one card ("approve").
CREATE TABLE passkey_challenges (
  challenge_id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'approve')),
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  -- For "approve": the card, and the digest of exactly what it approves.
  card_id TEXT REFERENCES approval_cards (card_id),
  approved_action_digest TEXT,
  challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK ((purpose = 'approve') = (card_id IS NOT NULL AND approved_action_digest IS NOT NULL))
);

-- A visitor's own device, for their own demo run. Public keys only: the private key never leaves the device.
CREATE TABLE passkeys (
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  -- SubjectPublicKeyInfo, base64url. alg is the COSE number: -7 (ES256) or -257 (RS256).
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL CHECK (alg IN (-7, -257)),
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  -- A registration challenge registers one device, once.
  challenge_id TEXT NOT NULL UNIQUE REFERENCES passkey_challenges (challenge_id),
  registered_at TEXT NOT NULL,
  PRIMARY KEY (org_id, demo_run, credential_id)
);

-- Each approval challenge that was used. The primary key lets it be used once.
CREATE TABLE passkey_approvals (
  challenge_id TEXT PRIMARY KEY REFERENCES passkey_challenges (challenge_id),
  card_id TEXT NOT NULL REFERENCES approval_cards (card_id),
  credential_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  used_at TEXT NOT NULL
);
