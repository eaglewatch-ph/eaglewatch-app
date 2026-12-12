-- 20260612120100_sa_accessibility_reports_client_submission_id.sql
-- PWA PR3c offline-submit idempotency: a queued/replayed submit carries a
-- client-minted UUID; a partial unique index makes a replay a no-op (the
-- action pre-SELECTs by this key and returns the original success).
ALTER TABLE sa_accessibility_reports ADD COLUMN IF NOT EXISTS client_submission_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS sa_accessibility_reports_client_submission_id_key
  ON sa_accessibility_reports (client_submission_id) WHERE client_submission_id IS NOT NULL;
