-- SpendWrit approval cards posted to Slack. Sandbox only: every row is synthetic.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One Slack message per card, ever. The row is written before the message is sent, so a card is
-- never posted twice, and the rows are what the posting limits count (src/slack.ts). message_ts is
-- Slack's ID for the message; it stays null if Slack didn't clearly accept it.
CREATE TABLE slack_messages (
  card_id TEXT PRIMARY KEY NOT NULL REFERENCES approval_cards (card_id),
  org_id TEXT NOT NULL,
  demo_run TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  message_ts TEXT
);
CREATE INDEX slack_messages_by_time ON slack_messages (claimed_at);
CREATE INDEX slack_messages_by_run ON slack_messages (org_id, demo_run);
