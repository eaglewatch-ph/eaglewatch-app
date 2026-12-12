-- Idempotency key for offline-submit replay (PWA PR3b). A queued UIR carries a
-- client-minted UUID; the action returns the original success if a row with the
-- same key already exists, so a replayed request is a no-op (never a duplicate
-- incident report). Nullable + partial-unique so pre-existing rows are unaffected
-- and online submits that omit it (there should be none after PR3b) don't collide.
ALTER TABLE guard_uirs ADD COLUMN IF NOT EXISTS client_submission_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS guard_uirs_client_submission_id_key
  ON guard_uirs (client_submission_id) WHERE client_submission_id IS NOT NULL;
