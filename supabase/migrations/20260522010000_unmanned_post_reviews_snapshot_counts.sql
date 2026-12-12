-- Snapshot columns for unmanned_post_reviews so the shell-driven ?type=unmanned
-- view can render expected/actual headcount alongside each review row.
--
-- The page loader materializes pending rows from live-computed gaps (IDOF
-- authorized vs DTR present). expected_count / actual_count are refreshed
-- on every load WHILE the row is still pending; once a reviewer approves /
-- denies (or admin audit-overrides), the snapshot freezes for audit trail.
--
-- Additive + rollback-safe: defaults of 0 mean existing rows (currently zero
-- in prod, but defensively) remain queryable without backfill.

ALTER TABLE unmanned_post_reviews
  ADD COLUMN IF NOT EXISTS expected_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS actual_count   integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN unmanned_post_reviews.expected_count IS
  'Authorized headcount for (detachment, work_date, shift) at the moment the gap was materialized. Refreshed on each page load while review_status=pending; frozen after first decision.';
COMMENT ON COLUMN unmanned_post_reviews.actual_count IS
  'Present headcount for (detachment, work_date, shift) at the moment the gap was materialized. Same refresh / freeze semantics as expected_count.';
