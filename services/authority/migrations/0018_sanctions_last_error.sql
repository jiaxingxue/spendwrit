-- Why the last attempt to read the sanctions list failed, for GET /api/sanctions-list. NULL once one worked.
ALTER TABLE sanctions_read ADD COLUMN last_error TEXT;
