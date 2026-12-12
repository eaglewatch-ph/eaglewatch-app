-- Migration: gm_status_machine
-- Extends guard_movement_reports to support the 'cancelled' status, adds
-- cancellation audit columns, adds option-(b) prior-state snapshot columns
-- for revert-on-cancel, and creates a composite index for queue-page sorting.

-- 1. Extend the review_status CHECK constraint to allow 'cancelled'.
--    The original constraint only covers pending/acknowledged/flagged
--    (migration 032_guard_movement_reports.sql). Drop and re-add with the
--    full four-value set.
ALTER TABLE guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_review_status_check;

ALTER TABLE guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_review_status_check
  CHECK (review_status IN ('pending', 'acknowledged', 'flagged', 'cancelled'));

-- 2. Cancellation audit columns.
--    cancelled_at  — timestamp the cancellation was recorded.
--    cancelled_by  — auth.users FK (matches reviewer_id / submitted_by pattern).
--    cancel_reason — free-form admin note; no parallel admin_note column —
--                    all reviewer commentary reuses reviewer_notes pattern.
ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS cancelled_at  timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by  uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS cancel_reason text;

-- 3. Option-(b) snapshot columns for revert-on-cancel.
--    When a movement is acknowledged and employees.status is materialized,
--    the guard's prior state is snapshotted here so it can be restored if
--    the acknowledgment is later cancelled.
--
--    prior_status: employees.status value at acknowledgment time.
--    prior_detachment_id: employees.detachment_id at acknowledgment time
--      (only meaningful for assignment_order which re-points the guard's
--      posting). ON DELETE SET NULL so a terminated detachment doesn't block
--      a cancel revert — the revert leaves detachment_id NULL and admin
--      reassigns.
ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS prior_status        text,
  ADD COLUMN IF NOT EXISTS prior_detachment_id uuid REFERENCES detachments(id) ON DELETE SET NULL;

COMMENT ON COLUMN guard_movement_reports.prior_status IS
  'Snapshot of employees.status taken at acknowledgment time, used to revert on cancel-from-acknowledged. NULL for movements that did not materialize (applied_to_status=false), or for legacy rows acknowledged before this column existed.';

COMMENT ON COLUMN guard_movement_reports.prior_detachment_id IS
  'Snapshot of employees.detachment_id taken at acknowledgment time (only for assignment_order, which re-points the guard''s posting). ON DELETE SET NULL so a terminated detachment does not block a cancel revert — the revert leaves detachment_id NULL and admin reassigns.';

-- 4. Composite index on (review_status, created_at DESC) for the queue-page
--    sort pattern. A single-column status index already exists (gmv_status_idx
--    from migration 032). The composite index serves the new shell which sorts
--    pending/flagged rows by created_at DESC within each status bucket.
CREATE INDEX IF NOT EXISTS gmv_status_created_idx
  ON guard_movement_reports (review_status, created_at DESC);
