-- ================================================================
-- Migration 019: Non-compliance aggregation view
-- Per-guard rolling counts of missed/late sound-offs and SA-corrections.
-- Consumed by the Non-Compliance Masterlist tab.
-- ================================================================

CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
-- Missing start sound-off: DTR row has time_out but no time_in, status=present
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date AS incident_date,
  'missing_start'::text AS incident_type
FROM public.dtr_entries d
WHERE d.status = 'present'
  AND d.time_in IS NULL
  AND d.time_out IS NOT NULL

UNION ALL
-- Missing end sound-off: time_in present, no time_out, and work_date is past today
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'missing_end'
FROM public.dtr_entries d
WHERE d.status = 'present'
  AND d.time_in IS NOT NULL
  AND d.time_out IS NULL
  AND d.work_date < CURRENT_DATE

UNION ALL
-- SA manually corrected with reason 'no_soundoff_submitted'
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'sa_corrected_no_soundoff'
FROM public.dtr_entries d
WHERE d.edit_reason_code = 'no_soundoff_submitted'

UNION ALL
-- Late start sound-off: soundoff submitted > 15 min after time_in was already set
-- (i.e., guard started their shift but sounded off late; heuristic: no DTR entry
--  created by the earliest expected hour. Simplified to: any 'start' soundoff
--  submitted after 08:30 local for DS or 20:30 for NS.)
SELECT
  s.guard_id,
  s.detachment_id,
  s.submitted_at::date AS incident_date,
  'late_start'
FROM public.guard_soundoffs s
WHERE s.type = 'start'
  AND (
    (s.shift = 'DS' AND EXTRACT(HOUR FROM s.submitted_at) * 60 + EXTRACT(MINUTE FROM s.submitted_at) > 510)
    OR
    (s.shift = 'NS' AND EXTRACT(HOUR FROM s.submitted_at) * 60 + EXTRACT(MINUTE FROM s.submitted_at) > 1230)
  )

UNION ALL
-- Missing day-off sound-off: guard has status='day_off' in DTR but no corresponding
-- day_off guard_soundoff (SA manually marked it).
SELECT
  d.guard_id,
  d.detachment_id,
  d.work_date,
  'missed_day_off_soundoff'
FROM public.dtr_entries d
LEFT JOIN public.guard_soundoffs s
  ON s.guard_id = d.guard_id
 AND s.submitted_at::date = d.work_date
 AND s.type = 'day_off'
WHERE d.status = 'day_off'
  AND s.id IS NULL;


CREATE OR REPLACE VIEW public.v_dtr_noncompliance_summary AS
SELECT
  i.guard_id,
  e.full_name        AS guard_name,
  e.guard_code,
  e.detachment_id    AS home_detachment_id,
  det.name           AS home_detachment_name,
  COUNT(*) FILTER (WHERE i.incident_type = 'missing_start')            AS missing_start_count,
  COUNT(*) FILTER (WHERE i.incident_type = 'missing_end')              AS missing_end_count,
  COUNT(*) FILTER (WHERE i.incident_type = 'late_start')               AS late_start_count,
  COUNT(*) FILTER (WHERE i.incident_type = 'missed_day_off_soundoff')  AS missed_day_off_count,
  COUNT(*) FILTER (WHERE i.incident_type = 'sa_corrected_no_soundoff') AS sa_corrected_count,
  COUNT(*) AS total_incidents,
  MAX(i.incident_date) AS last_incident_date
FROM public.v_dtr_noncompliance_incidents i
JOIN public.employees e    ON e.id = i.guard_id
LEFT JOIN public.detachments det ON det.id = e.detachment_id
WHERE e.employee_type = 'guard'
GROUP BY i.guard_id, e.full_name, e.guard_code, e.detachment_id, det.name;


GRANT SELECT ON public.v_dtr_noncompliance_incidents TO authenticated;
GRANT SELECT ON public.v_dtr_noncompliance_summary    TO authenticated;
