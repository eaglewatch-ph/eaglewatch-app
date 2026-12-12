-- Track who last edited a guard movement report (independent of the
-- reviewer who acknowledges/flags). The existing updated_at column is
-- already maintained by updateMovementReport / updateReviewerNotes.

ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS edited_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
