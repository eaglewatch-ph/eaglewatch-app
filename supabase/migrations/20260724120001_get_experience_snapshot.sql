-- 20260724120000_get_experience_snapshot.sql
-- Roster + EW-tenure reconstruction as of an arbitrary past date, for the
-- Experience page's "6 months ago vs now" distribution comparison.
-- Same gaps-and-islands interval merge as v_guard_experience_days, with every
-- interval clipped to p_as_of.
--
-- Membership at D ("employed and not permanently out at D"):
--   * open episode (exit_reason IS NULL) with start_date <= D, or
--   * open episode with NULL start_date (guard exists now, start unknown ->
--     member with unknown tenure, mirroring the live view where NULL-start
--     episodes contribute 0 days but the guard still appears) — unless
--     employees.start_date is set (mirrors the live facts' hs fallback —
--     banded <1y at 0 days), or
--   * terminal episode with start_date <= D AND end_date >= D — EXCEPT
--     end_date = '2026-05-27' (the one-time bulk-close stamped ~4.4k
--     historical exits with that fake date; their true exit dates are lost,
--     so membership at any earlier D is unknowable -> excluded, making the
--     "then" side a slight, self-healing undercount before ~Nov 2026), or
--   * zero-episode fallback: employees.start_date <= D and (status
--     non-terminal OR end_date >= D). Terminal-with-NULL-end is excluded
--     (exit unknowable — the live view may coalesce to today because
--     "still here" is the honest live reading; a snapshot cannot).
--
-- Day-sums intentionally use recorded end_dates as-is (including the fake
-- backfill close date) so a rehired guard's tenure at D matches the live
-- view's math for the same episodes; only MEMBERSHIP excludes the
-- backfill-day closes.
--
-- Shape per member: { id, det, days, unk }
--   det = detachment of the episode covering D (latest-starting covering
--         episode), fallback employees.detachment_id.

CREATE OR REPLACE FUNCTION public.get_experience_snapshot(p_as_of date)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH members AS (
    SELECT DISTINCT e.employee_id
    FROM public.employee_employment_episodes e
    WHERE (e.exit_reason IS NULL
             AND (e.start_date IS NULL OR e.start_date <= p_as_of))
       OR (e.exit_reason IS NOT NULL
             AND e.start_date IS NOT NULL AND e.start_date <= p_as_of
             AND e.end_date IS NOT NULL AND e.end_date >= p_as_of
             AND e.end_date <> DATE '2026-05-27')
    UNION
    SELECT emp.id
    FROM public.employees emp
    WHERE emp.employee_type = 'guard'
      AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e2
                      WHERE e2.employee_id = emp.id)
      AND emp.start_date IS NOT NULL AND emp.start_date <= p_as_of
      AND (emp.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
           OR (emp.end_date IS NOT NULL AND emp.end_date >= p_as_of))
  ),
  ivals AS (
    SELECT e.employee_id,
           e.start_date AS s,
           CASE WHEN e.exit_reason IS NULL THEN p_as_of
                ELSE LEAST(COALESCE(e.end_date, p_as_of), p_as_of) END AS e_end
    FROM public.employee_employment_episodes e
    JOIN members m ON m.employee_id = e.employee_id
    WHERE e.start_date IS NOT NULL AND e.start_date <= p_as_of
  ),
  ordered AS (
    SELECT employee_id, s, e_end,
           MAX(e_end) OVER (
             PARTITION BY employee_id ORDER BY s, e_end
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS prev_max
    FROM ivals
  ),
  grouped AS (
    SELECT employee_id, s, e_end,
           SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END)
             OVER (PARTITION BY employee_id ORDER BY s, e_end) AS island
    FROM ordered
  ),
  islands AS (
    SELECT employee_id, MIN(s) AS s, MAX(e_end) AS e_end
    FROM grouped
    GROUP BY employee_id, island
  ),
  sums AS (
    SELECT employee_id, SUM(GREATEST(e_end - s, 0))::int AS ew_days
    FROM islands
    GROUP BY employee_id
  )
  SELECT COALESCE(jsonb_agg(fact), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id',   emp.id,
      'det',  COALESCE(cov.detachment_id, emp.detachment_id),
      'days', COALESCE(
                s.ew_days,
                CASE WHEN emp.start_date IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e3
                                       WHERE e3.employee_id = emp.id)
                     THEN GREATEST(p_as_of - emp.start_date, 0)
                     ELSE 0 END
              )::int,
      'unk',  (s.ew_days IS NULL AND emp.start_date IS NULL)
    ) AS fact
    FROM members m
    JOIN public.employees emp ON emp.id = m.employee_id
    LEFT JOIN sums s ON s.employee_id = m.employee_id
    LEFT JOIN LATERAL (
      SELECT e.detachment_id
      FROM public.employee_employment_episodes e
      WHERE e.employee_id = emp.id
        AND (e.start_date IS NULL OR e.start_date <= p_as_of)
        AND (e.exit_reason IS NULL
             OR (e.end_date IS NOT NULL AND e.end_date >= p_as_of
                 AND e.end_date <> DATE '2026-05-27'))
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) cov ON true
    WHERE emp.employee_type = 'guard'
  ) x;
$$;

REVOKE EXECUTE ON FUNCTION public.get_experience_snapshot(date) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_experience_snapshot(date) TO authenticated, service_role;
