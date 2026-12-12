-- Idempotent-commit support for the 201 importer.
-- The commit computes a diff (record writes + events) against fresh DB state on
-- the FIRST attempt and stores it here; a retry replays the SAME stored plan
-- rather than re-diffing against a half-written DB (which would drop new_record
-- events). Cleared once the batch flips to 'committed'.
ALTER TABLE public.doc201_import_batches
  ADD COLUMN IF NOT EXISTS commit_plan jsonb;
