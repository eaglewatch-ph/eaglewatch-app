-- Per-(guard_id, work_date) running counts of consecutive duty / day-off days.
-- Drives the "7th-day duty" and "2 consecutive day-off" deviations on the
-- non-compliance dashboard.
--
-- Method: classic islands-and-gaps using ROW_NUMBER. Within (guard_id, status),
-- rows that are date-consecutive share the same (work_date - rn) island key.
-- ROW_NUMBER inside that island is the streak length up to and including that day.

CREATE OR REPLACE VIEW public.v_dtr_consecutive_streaks AS
WITH typed AS (
  SELECT
    guard_id,
    detachment_id,
    work_date,
    status,
    work_date
      - (ROW_NUMBER() OVER (PARTITION BY guard_id, status ORDER BY work_date) - 1)
      * INTERVAL '1 day' AS island_key
  FROM public.dtr_entries
  WHERE status IN ('present', 'day_off')
),
streaks AS (
  SELECT
    guard_id,
    detachment_id,
    work_date,
    status,
    ROW_NUMBER() OVER (PARTITION BY guard_id, status, island_key ORDER BY work_date) AS streak_len
  FROM typed
)
SELECT
  guard_id,
  detachment_id,
  work_date,
  CASE WHEN status = 'present' THEN streak_len END AS duty_streak_days,
  CASE WHEN status = 'day_off' THEN streak_len END AS off_streak_days
FROM streaks;

GRANT SELECT ON public.v_dtr_consecutive_streaks TO authenticated;
