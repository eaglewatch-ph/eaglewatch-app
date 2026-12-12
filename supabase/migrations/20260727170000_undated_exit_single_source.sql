-- 20260727170000_undated_exit_single_source.sql
-- Single source of truth for "this exit has no real date".
--
-- The 2026-05-27 bulk import stamped its RUN DATE on 4,467 episodes whose
-- true exit date was not recoverable. That value is a placeholder, not an
-- event, so every surface that treats end_date as a date must exclude it.
-- Until now the rule was restated in three independent places:
--   1. lib/experience/load.ts        (the Experience loader's query filter)
--   2. lib/experience/recalibrate.ts (drain-threshold organic-month math)
--   3. get_experience_snapshot()     (as-of-a-past-date roster membership)
-- (1) and (2) share lib/experience/constants.ts; this migration gives the
-- SQL side the same single definition and makes the two halves match.
--
-- SQL half  -> public.exit_backfill_date() / public.is_undated_exit(...)
-- TS half   -> EXIT_BACKFILL_DATE / EXIT_BACKFILL_SOURCE / isUndatedExit()
--              in lib/experience/constants.ts
-- The two are asserted equal by lib/experience/undated-exit-parity.test.ts,
-- which parses THIS file — change one and that test fails until both agree.

CREATE OR REPLACE FUNCTION public.exit_backfill_date()
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$ SELECT DATE '2026-05-27' $$;

COMMENT ON FUNCTION public.exit_backfill_date() IS
  'Run date of the one-time 2026-05-27 employment-episode import. Episodes closed on this date by that import carry a PLACEHOLDER end_date, not a real exit date. Mirrors EXIT_BACKFILL_DATE in lib/experience/constants.ts.';

CREATE OR REPLACE FUNCTION public.is_undated_exit(p_end_date date, p_source text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  -- Pin the SOURCE as well as the date so a genuine exit that someone later
  -- backdates to 2026-05-27 is still counted. Mirrors isUndatedExit() in TS.
  SELECT p_end_date = public.exit_backfill_date() AND p_source = 'xls_import'
$$;

COMMENT ON FUNCTION public.is_undated_exit(date, text) IS
  'True when a terminal episode carries the bulk-import placeholder end_date rather than a real exit date. Mirrors isUndatedExit() in lib/experience/constants.ts.';

GRANT EXECUTE ON FUNCTION public.exit_backfill_date() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_undated_exit(date, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Re-point get_experience_snapshot() at the shared rule.
--
-- Behaviour change: membership previously excluded ANY episode ending exactly
-- 2026-05-27; it now excludes only the bulk-import ones. A no-op on today's
-- data (all 4,467 rows on that date are `xls_import`, and no other episode
-- ends then), but it stops a future real exit filed on that date from being
-- wrongly treated as "date unknown".
-- ---------------------------------------------------------------------------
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
             AND NOT public.is_undated_exit(e.end_date, e.source))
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
                 AND NOT public.is_undated_exit(e.end_date, e.source)))
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) cov ON true
    WHERE emp.employee_type = 'guard'
  ) x;
$$;

REVOKE EXECUTE ON FUNCTION public.get_experience_snapshot(date) FROM public, anon;
GRANT  EXECUTE ON FUNCTION public.get_experience_snapshot(date) TO authenticated, service_role;
