-- Precomputed snapshot-drift result per DMC, written by the dmc-drift-sweep
-- cron. A DMC re-derives its hours from LIVE DTR on every render, so a signed
-- chart can silently stop matching the database; #1001 made that checkable
-- on demand, and these columns make it visible on the list without a full DTR
-- pass per row per render.
--
-- No GRANTs needed: dmc_documents already exists and grants are table-level.

ALTER TABLE dmc_documents
  ADD COLUMN drift_checked_at  timestamptz,
  ADD COLUMN drift_state       text,
  ADD COLUMN drift_total_delta numeric,
  ADD COLUMN drift_guard_days  integer,
  ADD COLUMN drift_added       integer,
  ADD COLUMN drift_removed     integer,
  ADD COLUMN drift_error       text;

COMMENT ON COLUMN dmc_documents.drift_checked_at IS
  'When the sweep last completed a check. NULL = never checked. A TRANSIENT failure deliberately does not advance this, so the row retries first next run.';
COMMENT ON COLUMN dmc_documents.drift_state IS
  'in_sync | drifted | not_verifiable. not_verifiable is structural (>12h supplement, no snapshot, or a snapshot row with a null guard_id) - not an error.';
COMMENT ON COLUMN dmc_documents.drift_total_delta IS
  'current total minus snapshot total, in hours. Can be 0 on a drifted chart when a shift moved between days.';

ALTER TABLE dmc_documents
  ADD CONSTRAINT dmc_documents_drift_state_check
  CHECK (drift_state IS NULL OR drift_state IN ('in_sync', 'drifted', 'not_verifiable'));

-- Matches the sweep's selection exactly: signed, live, oldest-checked first.
CREATE INDEX idx_dmc_documents_drift_sweep
  ON dmc_documents (drift_checked_at NULLS FIRST, period_end DESC)
  WHERE signed_at IS NOT NULL AND voided_at IS NULL;
