-- PR6d (E4): extend fit_guard_signals to also return per-guard prior
-- security-industry experience months (employee_work_experience). NULL when the
-- guard has no security-related records → the Experience fit factor drops out.
-- Return-shape change ⇒ DROP + CREATE (CREATE OR REPLACE can't change RETURNS TABLE).
-- IAS / biometric / training aggregation kept byte-identical to 20260615110100.
DROP FUNCTION IF EXISTS public.fit_guard_signals(uuid[]);

CREATE FUNCTION public.fit_guard_signals(p_guard_ids uuid[])
RETURNS TABLE (
  guard_id                   uuid,
  ias_case_count             integer,
  ias_penalty_total          integer,
  violation_count            integer,
  training_enrolled          boolean,
  training_required_complete boolean,
  training_overall_pct       numeric,
  experience_months          integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    g.gid                                  AS guard_id,
    COALESCE(i.cnt, 0)::int                AS ias_case_count,
    COALESCE(i.pen, 0)::int                AS ias_penalty_total,
    COALESCE(v.cnt, 0)::int                AS violation_count,
    (t.employee_id IS NOT NULL)            AS training_enrolled,
    t.required_complete                    AS training_required_complete,
    t.overall_pct                          AS training_overall_pct,
    w.months::int                          AS experience_months
  FROM unnest(p_guard_ids) AS g(gid)
  LEFT JOIN (
    SELECT guard_id, count(*) AS cnt, COALESCE(sum(penalty_days), 0) AS pen
    FROM public.ias_records
    WHERE voided_at IS NULL AND guard_id = ANY (p_guard_ids)
    GROUP BY guard_id
  ) i ON i.guard_id = g.gid
  LEFT JOIN (
    SELECT guard_id, count(*) AS cnt
    FROM public.biometric_violations
    WHERE guard_id = ANY (p_guard_ids)
    GROUP BY guard_id
  ) v ON v.guard_id = g.gid
  LEFT JOIN (
    -- the view has one row per (employee, curriculum); fold to one per employee
    SELECT employee_id,
           bool_and(required_complete) AS required_complete,
           avg(overall_pct)            AS overall_pct
    FROM public.v_training_required_complete
    WHERE employee_id = ANY (p_guard_ids)
    GROUP BY employee_id
  ) t ON t.employee_id = g.gid
  LEFT JOIN (
    -- prior security-industry months; approximates lib/employee-profile/work-experience.ts
    -- (this SQL is day-precise via age(); the JS helper is month-precise — ≤1 month/job drift).
    -- NULL (no row) ⇒ Experience factor drops out of the weighted average; do NOT coalesce to 0.
    SELECT employee_id,
           SUM(
             (EXTRACT(YEAR  FROM age(COALESCE(end_date, CURRENT_DATE), start_date)) * 12
            + EXTRACT(MONTH FROM age(COALESCE(end_date, CURRENT_DATE), start_date)))::int
           ) AS months
    FROM public.employee_work_experience
    WHERE is_security_related AND start_date IS NOT NULL AND employee_id = ANY (p_guard_ids)
    GROUP BY employee_id
  ) w ON w.employee_id = g.gid;
$$;

GRANT EXECUTE ON FUNCTION public.fit_guard_signals(uuid[]) TO authenticated;
