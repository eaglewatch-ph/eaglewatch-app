-- 20260721100200_get_guard_experience_facts.sql
-- Whole guard-population experience facts as ONE jsonb payload.
-- Shape per guard: { id, det, st, ew, out, hs, os, lx }
--   det = current employees.detachment_id   st  = employees.status
--   ew  = EW day-sum (view)                  out = outside day-sum (view)
--   hs  = effective earliest EW start (episode earliest, else employees.start_date;
--         NULL => "unknown" band)             os  = current open-stint start_date or null (milestones)
--   lx  = { d, r, det } last terminal exit (end_date, exit_reason, episode detachment) or null
-- All bands/medians/toggle/gained-lost/leaderboards happen in TS from this payload.

CREATE OR REPLACE FUNCTION public.get_guard_experience_facts()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(fact), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',  emp.id,
      'det', emp.detachment_id,
      'st',  emp.status,
      'ew',  v.ew_days,
      'out', v.outside_days,
      'hs',  COALESCE(hs.earliest, emp.start_date),
      'os',  op.open_start,
      'lx',  lx.last_exit
    ) AS fact
    FROM public.employees emp
    JOIN public.v_guard_experience_days v ON v.employee_id = emp.id
    LEFT JOIN LATERAL (
      SELECT MIN(e.start_date) AS earliest
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id AND e.start_date IS NOT NULL
    ) hs ON true
    LEFT JOIN LATERAL (
      SELECT e.start_date AS open_start
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id AND e.exit_reason IS NULL
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) op ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object('d', e.end_date, 'r', e.exit_reason, 'det', e.detachment_id) AS last_exit
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id
        AND e.exit_reason IN ('resigned','dismissed','backout','awol_permanent','deceased')
      ORDER BY e.end_date DESC NULLS LAST
      LIMIT 1
    ) lx ON true
    WHERE emp.employee_type = 'guard'
  ) s;
$$;

-- Harden EXECUTE grants (full typed signature).
REVOKE EXECUTE ON FUNCTION public.get_guard_experience_facts() FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_guard_experience_facts() TO authenticated, service_role;
