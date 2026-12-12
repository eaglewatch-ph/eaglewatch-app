-- Per-guard current consecutive-duty streak. One row per guard whose most
-- recent dtr_entries row is a 'present' day (duty_streak_days IS NOT NULL).
-- Drives the "7th-Day Duty Warning" panel that surfaces guards on their 5th
-- or 6th consecutive day so SAs can intervene before the 7th-day deviation.

CREATE OR REPLACE VIEW public.v_dtr_duty_streak_current AS
WITH latest AS (
  SELECT DISTINCT ON (guard_id)
    guard_id,
    detachment_id,
    work_date,
    duty_streak_days,
    off_streak_days,
    shift
  FROM public.v_dtr_consecutive_streaks
  ORDER BY guard_id, work_date DESC
)
SELECT
  guard_id,
  detachment_id,
  work_date              AS latest_work_date,
  duty_streak_days       AS current_duty_streak,
  shift
FROM latest
WHERE duty_streak_days IS NOT NULL;

GRANT SELECT ON public.v_dtr_duty_streak_current TO authenticated;
