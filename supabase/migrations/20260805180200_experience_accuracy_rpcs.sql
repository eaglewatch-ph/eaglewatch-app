-- Two read-only aggregating RPCs (SECURITY INVOKER — caller's RLS applies,
-- both underlying tables are authenticated-readable).

-- Cohort retention: per hire year, how many guards were hired and how many
-- are still active. Hire year = employees.start_date (post-#725 rehire
-- semantics: a rehire restarts the clock, so rehires count in their
-- rehire-year cohort). The 5 terminal statuses are the canonical
-- permanent-out set (lib/employee-statuses.ts).
CREATE OR REPLACE FUNCTION public.get_guard_hire_cohorts()
RETURNS TABLE (hire_year int, total int, still_active int)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT
    EXTRACT(YEAR FROM start_date)::int AS hire_year,
    COUNT(*)::int AS total,
    COUNT(*) FILTER (
      WHERE status NOT IN ('resigned','dismissed','backout','awol_permanent','deceased')
    )::int AS still_active
  FROM employees
  WHERE employee_type = 'guard' AND start_date IS NOT NULL
  GROUP BY 1
  ORDER BY 1
$$;

-- Honesty-caption + worklist-header counts: undated prior-code markers on the
-- ACTIVE guard roster (stints and distinct guards). One row.
CREATE OR REPLACE FUNCTION public.get_undated_prior_stint_counts()
RETURNS TABLE (stints int, guards int)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT COUNT(*)::int AS stints, COUNT(DISTINCT ep.employee_id)::int AS guards
  FROM employee_employment_episodes ep
  JOIN employees e ON e.id = ep.employee_id
  WHERE ep.source = 'legacy_array'
    AND ep.start_date IS NULL
    AND e.employee_type = 'guard'
    AND e.status NOT IN ('resigned','dismissed','backout','awol_permanent','deceased')
$$;

GRANT EXECUTE ON FUNCTION public.get_guard_hire_cohorts() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_undated_prior_stint_counts() TO authenticated, service_role;
