-- Exclude dates covered by an acknowledged leave movement from the streaks
-- view. Without this, a guard whose dtr_entries during a sick/vacation leave
-- still record 'day_off' would be flagged for "2 consecutive day-off" — wrong:
-- they're on approved leave, not voluntarily off.
--
-- Source of truth: guard_movement_reports with movement_type in the leave
-- enum subset and review_status = 'acknowledged'. effective_date is inclusive,
-- expected_return is exclusive (= the date they're due back at work).

CREATE OR REPLACE VIEW public.v_dtr_consecutive_streaks AS
WITH typed AS (
  SELECT
    d.guard_id,
    d.detachment_id,
    d.work_date,
    d.status,
    d.work_date
      - (ROW_NUMBER() OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) - 1)
      * INTERVAL '1 day' AS island_key
  FROM public.dtr_entries d
  WHERE d.status IN ('present', 'day_off')
    AND NOT EXISTS (
      SELECT 1
      FROM public.guard_movement_reports m
      WHERE m.guard_id = d.guard_id
        AND m.movement_type IN (
          'on_sick_leave',
          'on_emergency_leave',
          'on_vacation_leave',
          'on_maternity_leave',
          'on_training_leave'
        )
        AND m.review_status = 'acknowledged'
        AND d.work_date >= m.effective_date
        AND (m.expected_return IS NULL OR d.work_date < m.expected_return)
    )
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
