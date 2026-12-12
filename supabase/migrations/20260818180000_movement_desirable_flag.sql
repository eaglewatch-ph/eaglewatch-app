-- Deployment Statistics PR3 — "Desirable?" flag on resignation movements.
--
-- The sheet's Resigned row split desirable vs undesirable; the app captures
-- that as a plain binary checkbox on the resignation movement (filing form +
-- the detail page's post-file exit-details editor, same surfaces as
-- exit_sub_reason).
--
-- NULLABLE ON PURPOSE, NO DEFAULT: NULL means the movement predates the
-- checkbox. A DEFAULT false would retro-label every pre-PR3 resignation
-- "undesirable" — compute_deployment_stats only emits the desirable/
-- undesirable dims for rows where the question was actually answered
-- (desirable IS NOT NULL), so the nullable column doubles as the
-- reliable-from gate. The forms coerce every post-ship save to true/false
-- (unticked = undesirable, owner ruling 2026-08-17).

ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS desirable boolean;

-- Type-gated like exit_sub_reason: only resignations carry the flag.
ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_desirable_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_desirable_check
  CHECK (desirable IS NULL OR movement_type = 'resigned');

COMMENT ON COLUMN public.guard_movement_reports.desirable IS
  'Resignations only: was this a desirable exit? NULL = filed before the checkbox existed (never backfilled); unticked saves write false. Feeds the resigned desirable/undesirable dims in compute_deployment_stats().';
