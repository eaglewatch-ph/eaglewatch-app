-- Add timestamp columns to deviation views so the dashboard can show date + time.
-- Late-start sound-offs and UIR for_revision/rejected rows have a real timestamp;
-- other branches (missing_end, missed day-off, UIR lacking) inherently have only a
-- date — those branches expose NULL.
--
-- New columns are appended at the end since CREATE OR REPLACE VIEW can't reorder
-- existing columns.

CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date AS incident_date,
  'missing_start'::text AS incident_type,
  NULL::timestamptz AS incident_at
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
  NULL::timestamptz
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
  NULL::timestamptz
FROM public.dtr_entries d
WHERE d.edit_reason_code = 'no_soundoff_submitted'

UNION ALL

SELECT
  s.guard_id,
  s.detachment_id,
  s.submitted_at::date AS incident_date,
  'late_start',
  s.submitted_at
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
  NULL::timestamptz
FROM public.dtr_entries d
LEFT JOIN public.guard_soundoffs s
  ON s.guard_id = d.guard_id
 AND s.submitted_at::date = d.work_date
 AND s.type = 'day_off'
WHERE d.status = 'day_off'
  AND s.id IS NULL;

GRANT SELECT ON public.v_dtr_noncompliance_incidents TO authenticated;


CREATE OR REPLACE VIEW public.v_uir_deviations AS
SELECT
  s.guard_id,
  s.detachment_id,
  s.store_id,
  s.report_date     AS deviation_date,
  'lacking'::text   AS kind,
  NULL::uuid        AS uir_id,
  s.uir_count,
  NULL::timestamptz AS deviation_at
FROM public.v_uir_shortfall_daily s
WHERE s.uir_count < 2

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS deviation_date,
  'for_revision'::text                               AS kind,
  u.id                                               AS uir_id,
  NULL::int                                          AS uir_count,
  u.incident_date                                    AS deviation_at
FROM public.guard_uirs u
WHERE u.review_status = 'for_revision'

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS deviation_date,
  'rejected'::text                                   AS kind,
  u.id                                               AS uir_id,
  NULL::int                                          AS uir_count,
  u.incident_date                                    AS deviation_at
FROM public.guard_uirs u
WHERE u.review_status = 'rejected';

GRANT SELECT ON public.v_uir_deviations TO authenticated;
