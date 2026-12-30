-- SpendWrit sanctions check (design 2.3 step 4). Adds tables only. No name on the Treasury's list is
-- stored: the list is compared with our suppliers' names while it is read, and only the results stay.
-- One statement per block, each ending in ";" at the end of a line (the test harness splits on that).

-- One row: the list in use. checked_at is when the read that gave it began.
CREATE TABLE sanctions_list (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  digest TEXT NOT NULL,
  -- Which files it came from (their ETags) and the comparing rules used: unchanged, nothing is read again.
  source TEXT NOT NULL,
  list_date TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  entries INTEGER NOT NULL CHECK (entries > 0),
  other_names INTEGER NOT NULL CHECK (other_names >= 0)
);

-- What that list says about each registered supplier's name. A name without a row was not compared.
CREATE TABLE sanctions_results (
  name TEXT PRIMARY KEY NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('clear', 'grey_band', 'match')),
  entries_json TEXT NOT NULL
);

-- One row: how far the read in progress has come (progress_json, none when idle), when the next part
-- may be asked for, and how many attempts failed since the last finished read.
CREATE TABLE sanctions_read (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  progress_json TEXT,
  next_at TEXT NOT NULL,
  failures INTEGER NOT NULL CHECK (failures >= 0)
);
INSERT INTO sanctions_read (id, progress_json, next_at, failures) VALUES (1, NULL, '', 0);
