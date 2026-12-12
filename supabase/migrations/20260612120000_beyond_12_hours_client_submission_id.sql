-- 20260612120000_beyond_12_hours_client_submission_id.sql
-- PWA PR3c offline-submit idempotency: a queued/replayed submit carries a
-- client-minted UUID; a partial unique index makes a replay a no-op (the
-- action pre-SELECTs by this key and returns the original success).
ALTER TABLE beyond_12_hours ADD COLUMN IF NOT EXISTS client_submission_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS beyond_12_hours_client_submission_id_key
  ON beyond_12_hours (client_submission_id) WHERE client_submission_id IS NOT NULL;
