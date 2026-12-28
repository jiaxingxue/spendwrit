-- SpendWrit sanctions check (design 2.3 step 4). Adds tables only. The names are the public ones the
-- US Treasury publishes; no name on the list is part of the synthetic demo data.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One row per different list ever loaded, so that a receipt's list can be told apart later. The names
-- themselves (sanctions_parts) are kept for the newest list only.
CREATE TABLE sanctions_lists (
  digest TEXT PRIMARY KEY NOT NULL,
  list_date TEXT,
  names INTEGER NOT NULL CHECK (names > 0),
  loaded_at TEXT NOT NULL
);

-- The list's names as text, in a few pieces, because one row can't hold them all.
CREATE TABLE sanctions_parts (
  digest TEXT NOT NULL REFERENCES sanctions_lists (digest),
  part INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (digest, part)
);

-- One row: the list in use, when the Treasury was last read in full, and when that was last tried.
CREATE TABLE sanctions_state (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  digest TEXT REFERENCES sanctions_lists (digest),
  checked_at TEXT,
  tried_at TEXT
);
INSERT INTO sanctions_state (id, digest, checked_at, tried_at) VALUES (1, NULL, NULL, NULL);

-- What comparing one name with one list found. The same name and list always give the same answer.
CREATE TABLE sanctions_results (
  digest TEXT NOT NULL REFERENCES sanctions_lists (digest),
  matcher INTEGER NOT NULL,
  name TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('clear', 'grey_band', 'match')),
  entries_json TEXT NOT NULL,
  PRIMARY KEY (digest, matcher, name)
);
