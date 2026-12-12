-- Add `shift` (DS/NS) to the deviation views so the dashboard can show it
-- under date/time in the table. Shift sourced as follows:
--   v_dtr_noncompliance_incidents: dtr_entries.shift for missing_*/sa_corrected/missed_day_off;
--                                  guard_soundoffs.shift for late_start
--   v_dtr_consecutive_streaks:     dtr_entries.shift
--   v_uir_shortfall_daily:         guard_soundoffs.shift (from the start sound-off)
--   v_uir_deviations:              passes through shortfall.shift for lacking; NULL for
--                                  for_revision/rejected (guard_uirs has no shift column)

CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date AS incident_date,
  'missing_start'::text AS incident_type,
  NULL::timestamptz AS incident_at,
  d.shift
FROM public.dtr_entries d
WHERE d.status = 'present'
  AND d.time_in IS NULL
  AND d.time_out IS NOT NULL

UNION ALL

SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'missing_end',
  NULL::timestamptz,
  d.shift
FROM public.dtr_entries d
WHERE d.status = 'present'
  AND d.time_in IS NOT NULL
  AND d.time_out IS NULL
  AND d.work_date < CURRENT_DATE

UNION ALL

SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'sa_corrected_no_soundoff',
  NULL::timestamptz,
  d.shift
FROM public.dtr_entries d
WHERE d.edit_reason_code = 'no_soundoff_submitted'

UNION ALL

SELECT
  s.guard_id,
  s.detachment_id,
  s.submitted_at::date,
  'late_start',
  s.submitted_at,
  s.shift
FROM public.guard_soundoffs s
WHERE s.type = 'start'
  AND (
    (s.shift = 'DS' AND EXTRACT(HOUR FROM s.submitted_at) * 60 + EXTRACT(MINUTE FROM s.submitted_at) > 510)
    OR
    (s.shift = 'NS' AND EXTRACT(HOUR FROM s.submitted_at) * 60 + EXTRACT(MINUTE FROM s.submitted_at) > 1230)
  )

UNION ALL

SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'missed_day_off_soundoff',
  NULL::timestamptz,
  d.shift
FROM public.dtr_entries d
LEFT JOIN public.guard_soundoffs s
  ON s.guard_id = d.guard_id
 AND s.submitted_at::date = d.work_date
 AND s.type = 'day_off'
WHERE d.status = 'day_off'
  AND s.id IS NULL;

GRANT SELECT ON public.v_dtr_noncompliance_incidents TO authenticated;


CREATE OR REPLACE VIEW public.v_dtr_consecutive_streaks AS
WITH typed AS (
  SELECT
    d.guard_id,
    d.detachment_id,
    d.work_date,
    d.status,
    d.shift,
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
          'on_sick_leave','on_emergency_leave','on_vacation_leave',
          'on_maternity_leave','on_training_leave'
        )
        AND m.review_status = 'acknowledged'
        AND d.work_date >= m.effective_date
        AND (m.expected_return IS NULL OR d.work_date < m.expected_return)
    )
),
streaks AS (
  SELECT
    guard_id, detachment_id, work_date, status, shift,
    ROW_NUMBER() OVER (PARTITION BY guard_id, status, island_key ORDER BY work_date) AS streak_len
  FROM typed
)
SELECT
  guard_id,
  detachment_id,
  work_date,
  CASE WHEN status = 'present' THEN streak_len END AS duty_streak_days,
  CASE WHEN status = 'day_off' THEN streak_len END AS off_streak_days,
  shift
FROM streaks;

GRANT SELECT ON public.v_dtr_consecutive_streaks TO authenticated;


CREATE OR REPLACE VIEW public.v_uir_shortfall_daily AS
WITH starts AS (
  SELECT
    gs.guard_id,
    gs.store_id,
    gs.detachment_id,
    gs.shift,
    (gs.submitted_at AT TIME ZONE 'Asia/Manila')::date AS report_date
  FROM public.guard_soundoffs gs
  WHERE gs.type = 'start'
),
uir_counts AS (
  SELECT
    u.guard_id,
    (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS report_date,
    COUNT(*)::int AS uir_count
  FROM public.guard_uirs u
  GROUP BY u.guard_id, (u.incident_date AT TIME ZONE 'Asia/Manila')::date
)
SELECT DISTINCT
  s.guard_id,
  e.full_name,
  e.guard_code,
  s.detachment_id,
  d.name AS detachment_name,
  s.store_id,
  st.name AS store_name,
  s.report_date,
  COALESCE(uc.uir_count, 0) AS uir_count,
  s.shift
FROM starts s
LEFT JOIN uir_counts uc
  ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
LEFT JOIN public.employees   e  ON e.id  = s.guard_id
LEFT JOIN public.detachments d  ON d.id  = s.detachment_id
LEFT JOIN public.stores      st ON st.id = s.store_id;

GRANT SELECT ON public.v_uir_shortfall_daily TO authenticated;


CREATE OR REPLACE VIEW public.v_uir_deviations AS
SELECT
  s.guard_id,
  s.detachment_id,
  s.store_id,
  s.report_date     AS deviation_date,
  'lacking'::text   AS kind,
  NULL::uuid        AS uir_id,
  s.uir_count,
  NULL::timestamptz AS deviation_at,
  s.shift
FROM public.v_uir_shortfall_daily s
WHERE s.uir_count < 2

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date,
  'for_revision',
  u.id,
  NULL::int,
  u.incident_date,
  NULL::text
FROM public.guard_uirs u
WHERE u.review_status = 'for_revision'

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date,
  'rejected',
  u.id,
  NULL::int,
  u.incident_date,
  NULL::text
FROM public.guard_uirs u
WHERE u.review_status = 'rejected';

GRANT SELECT ON public.v_uir_deviations TO authenticated;
