ALTER TABLE dmc_documents
  ADD COLUMN IF NOT EXISTS prepared_by_name text,
  ADD COLUMN IF NOT EXISTS reviewed_by_name text;
