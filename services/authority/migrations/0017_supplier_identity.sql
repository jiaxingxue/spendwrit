-- SpendWrit supplier identity (src/agentfacts.ts). Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- What the check of the supplier's signed AgentFacts found when its quote arrived. NULL: not checked,
-- because the quote itself was not valid or came before this migration.
ALTER TABLE quotes ADD COLUMN identity_check TEXT CHECK (identity_check IN ('valid', 'unreadable', 'bad_signature', 'expired', 'wrong_details'));

-- The file itself, as received. NULL when it could not be read or was not checked.
ALTER TABLE quotes ADD COLUMN agentfacts_jws TEXT;
