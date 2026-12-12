-- Mark IDOF rows that need follow-up because some required fields are
-- missing or wrong. Null = clean, non-null = flagged with the supplied
-- reason. Toggling lives behind the IDOF row Actions menu.
ALTER TABLE idof_entries
  ADD COLUMN IF NOT EXISTS flag_missing_data_reason TEXT NULL;

COMMENT ON COLUMN idof_entries.flag_missing_data_reason IS
  'When non-null, this IDOF row is flagged as having missing/incorrect data. Value is the free-text reason. NULL = unflagged. Only admins can clear via UI.';
