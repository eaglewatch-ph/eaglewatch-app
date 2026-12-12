-- PR 3, Task 2: dar_entries PR 3 columns.
--
-- - is_late + late_reason: stamped at submit time when signed_at > deadline.
-- - updated_at + updated_by_user_id: drive the optimistic lock for the new
--   shared lib/dar/save-entry.ts action used by both DARMobileCards and the
--   admin form. Auto-touch trigger keeps updated_at fresh on any write.
-- - escalation_fired_at: sentinel for the every-15-min cron sweeper (Task 17)
--   so overlapping runs don't double-fire deadline_missed escalations.

-- Note: dar_entries.updated_at + trigger dar_entries_touch_updated_at_trg
-- already exist (from a prior migration). Only 4 new columns + escalation
-- index needed here.
ALTER TABLE dar_entries
  ADD COLUMN is_late              boolean NOT NULL DEFAULT false,
  ADD COLUMN late_reason          text,
  ADD COLUMN updated_by_user_id   uuid REFERENCES auth.users(id),
  ADD COLUMN escalation_fired_at  timestamptz;

CREATE INDEX idx_dar_entries_escalation_pending
  ON dar_entries(detachment_id, work_date)
  WHERE escalation_fired_at IS NULL
    AND draft_or_submitted = 'draft';
