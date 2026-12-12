-- Idempotency key for offline-submit replay (PWA PR3b). See the guard_uirs
-- migration. deployment_soundoffs has no natural-key uniqueness, so without this
-- a replayed arrival sound-off would insert a second row.
ALTER TABLE deployment_soundoffs ADD COLUMN IF NOT EXISTS client_submission_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS deployment_soundoffs_client_submission_id_key
  ON deployment_soundoffs (client_submission_id) WHERE client_submission_id IS NOT NULL;
