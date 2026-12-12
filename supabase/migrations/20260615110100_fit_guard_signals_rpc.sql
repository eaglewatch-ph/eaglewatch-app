-- E3 Fit engine (PR6c): server-aggregate the three per-guard signals in ONE call.
-- SECURITY DEFINER so it reads ias_records / biometric_violations / training view
-- past RLS, but returns ONLY aggregate counts (never row-level data) for the given ids.
CREATE OR REPLACE FUNCTION public.fit_guard_signals(p_guard_ids uuid[])
RETURNS TABLE (
  guard_id                   uuid,
  ias_case_count             integer,
  ias_penalty_total          integer,
  violation_count            integer,
  training_enrolled          boolean,
  training_required_complete boolean,
  training_overall_pct       numeric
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
    t.overall_pct                          AS training_overall_pct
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
  ) t ON t.employee_id = g.gid;
$$;

GRANT EXECUTE ON FUNCTION public.fit_guard_signals(uuid[]) TO authenticated;
