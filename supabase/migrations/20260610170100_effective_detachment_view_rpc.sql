-- Bug ③ Option-2, stage 2 of 3: read-side primitives. All three use THE
-- pinned ordering (docs/superpowers/plans/2026-06-10-terminal-detachment-cleanup.md)
-- and are correct BOTH before and after the stage-3 null migration (the
-- LATERAL only engages when detachment_id IS NULL).

-- 1. Effective-detachment view — HR master list / CSV export / bulk-actions.
--    security_invoker so employees/episodes RLS still applies (advisor 0010).
CREATE OR REPLACE VIEW public.v_employees_with_effective_detachment
WITH (security_invoker = true) AS
SELECT
  e.*,
  COALESCE(e.detachment_id, lce.detachment_id) AS effective_detachment_id,
  COALESCE(dc.name, dl.name)                   AS effective_detachment_name
FROM public.employees e
LEFT JOIN public.detachments dc ON dc.id = e.detachment_id
LEFT JOIN LATERAL (
  SELECT ep.detachment_id
  FROM public.employee_employment_episodes ep
  WHERE ep.employee_id = e.id
    AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
  ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
  LIMIT 1
) lce ON e.detachment_id IS NULL
LEFT JOIN public.detachments dl ON dl.id = lce.detachment_id;

REVOKE ALL ON public.v_employees_with_effective_detachment FROM anon;
GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated;
GRANT ALL    ON public.v_employees_with_effective_detachment TO service_role;

-- 2. Reverse lookup for the supervisor roster's "Permanent Out Guards"
--    section: terminal employees whose LAST detachment is in scope but whose
--    employees.detachment_id is already NULL (0 rows pre-null for employees
--    snapshotted in stage 1; the full set post-null). SECURITY INVOKER —
--    supervisors already have RLS read on employees + episodes.
CREATE OR REPLACE FUNCTION public.get_terminal_employees_by_last_detachment(p_detachment_ids uuid[])
RETURNS TABLE (
  id uuid, full_name text, guard_code text, "position" text, status text,
  employee_type text, contact_number text, street text, barangay text,
  city text, province text, height_feet int, height_inches int,
  birth_date date, educational_attainment text, remarks text,
  awol_notice_sequence smallint, effective_detachment_id uuid
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT e.id, e.full_name, e.guard_code, e."position", e.status,
         e.employee_type, e.contact_number, e.street, e.barangay,
         e.city, e.province, e.height_feet, e.height_inches,
         e.birth_date, e.educational_attainment, e.remarks,
         e.awol_notice_sequence, lce.detachment_id
  FROM public.employees e
  JOIN LATERAL (
    SELECT ep.detachment_id
    FROM public.employee_employment_episodes ep
    WHERE ep.employee_id = e.id
      AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
    ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
    LIMIT 1
  ) lce ON true
  WHERE e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND e.detachment_id IS NULL
    AND e.employee_type IN ('guard','supervisor','sa')
    AND lce.detachment_id = ANY(p_detachment_ids)
  ORDER BY e.full_name;
$$;

REVOKE ALL ON FUNCTION public.get_terminal_employees_by_last_detachment(uuid[]) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.get_terminal_employees_by_last_detachment(uuid[]) TO authenticated, service_role;

-- 3. v_dtr_noncompliance_summary: home_detachment falls back to the latest
--    closed episode so terminal guards' historic incidents keep a detachment
--    after the null. Same columns/order/types as the existing view
--    (CREATE OR REPLACE requirement); was already security_invoker=true.
CREATE OR REPLACE VIEW public.v_dtr_noncompliance_summary
WITH (security_invoker = true) AS
SELECT i.guard_id,
    e.full_name AS guard_name,
    e.guard_code,
    COALESCE(e.detachment_id, lce.detachment_id) AS home_detachment_id,
    det.name AS home_detachment_name,
    count(*) FILTER (WHERE i.incident_type = 'missing_start'::text) AS missing_start_count,
    count(*) FILTER (WHERE i.incident_type = 'missing_end'::text) AS missing_end_count,
    count(*) FILTER (WHERE i.incident_type = 'late_start'::text) AS late_start_count,
    count(*) FILTER (WHERE i.incident_type = 'missed_day_off_soundoff'::text) AS missed_day_off_count,
    count(*) FILTER (WHERE i.incident_type = 'sa_corrected_no_soundoff'::text) AS sa_corrected_count,
    count(*) AS total_incidents,
    max(i.incident_date) AS last_incident_date
FROM v_dtr_noncompliance_incidents i
JOIN employees e ON e.id = i.guard_id
LEFT JOIN LATERAL (
  SELECT ep.detachment_id
  FROM public.employee_employment_episodes ep
  WHERE ep.employee_id = e.id
    AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
  ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
  LIMIT 1
) lce ON e.detachment_id IS NULL
LEFT JOIN detachments det ON det.id = COALESCE(e.detachment_id, lce.detachment_id)
WHERE e.employee_type = 'guard'::text
GROUP BY i.guard_id, e.full_name, e.guard_code, COALESCE(e.detachment_id, lce.detachment_id), det.name;
