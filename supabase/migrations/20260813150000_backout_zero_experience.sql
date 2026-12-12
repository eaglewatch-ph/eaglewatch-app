-- Back-out episodes represent ZERO service (owner ruling 2026-08-13): a
-- back-out is a guard who accepted the job but never reported for duty. Their
-- episode date spans are paperwork lag — episode opened at hiring, closed when
-- the back-out was filed (measured live: 1,435 dated backout episodes, median
-- span 8 days, together claiming 83.4 "years" of service that never happened).
--
-- This migration excludes exit_reason = 'backout' episodes from every
-- experience-day computation:
--   • v_guard_experience_days — the ew_days interval merge AND the no-episode
--     employees.start_date fallback (a backout guard with no episode rows
--     otherwise gets end_date - start_date).
--   • get_experience_snapshot — as-of-date membership, the interval math, the
--     detachment attribution lateral, and its own no-episode fallback arm.
--
-- get_guard_experience_facts: `ew` comes from the view (no change needed),
-- but its `hs` (effective earliest start) is replaced below — an unfiltered
-- MIN(start_date) let a guard whose very FIRST episode was a back-out read as
-- hs < os, which lib/experience/flow.ts classifyGained renders as an amber
-- "Rehire" badge on what is actually their first real hire.
-- A reapplied guard whose OTHER (non-backout) stints are real keeps those
-- days — the exclusion keys on the episode's exit_reason, not the employee's
-- current status; employee status is only consulted in the no-episode
-- fallbacks, where the backout status is the only evidence there is.
--
-- TS twins (held in step by lib/experience tests):
--   lib/experience/constants.ts isNeverStartedExit() and
--   lib/experience/flow.ts lostRows (tenureAtExitYears = null for backout).
--
-- Both definitions below are the LIVE prod definitions (pg_get_viewdef /
-- pg_get_functiondef, read 2026-08-13) with only the marked backout edits —
-- per the repo rule that shared view/function rewrites must carry the live
-- definition forward verbatim.

CREATE OR REPLACE VIEW public.v_guard_experience_days
WITH (security_invoker = true) AS
WITH params AS (
  SELECT (now() AT TIME ZONE 'Asia/Manila'::text)::date AS today
), ew_ivals AS (
  SELECT e.employee_id,
    e.start_date AS s,
    CASE
      WHEN e.exit_reason IS NULL THEN p_1.today
      ELSE e.end_date
    END AS e_end
  FROM employee_employment_episodes e
    CROSS JOIN params p_1
  WHERE e.start_date IS NOT NULL
    AND (e.exit_reason IS NULL OR e.end_date IS NOT NULL)
    -- backout = never started; its span is paperwork, not service
    AND e.exit_reason IS DISTINCT FROM 'backout'
), ew_ordered AS (
  SELECT ew_ivals.employee_id,
    ew_ivals.s,
    ew_ivals.e_end,
    max(ew_ivals.e_end) OVER (PARTITION BY ew_ivals.employee_id ORDER BY ew_ivals.s, ew_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
  FROM ew_ivals
), ew_grouped AS (
  SELECT ew_ordered.employee_id,
    ew_ordered.s,
    ew_ordered.e_end,
    sum(
      CASE
        WHEN ew_ordered.prev_max IS NULL OR ew_ordered.s > ew_ordered.prev_max THEN 1
        ELSE 0
      END) OVER (PARTITION BY ew_ordered.employee_id ORDER BY ew_ordered.s, ew_ordered.e_end) AS island
  FROM ew_ordered
), ew_islands AS (
  SELECT ew_grouped.employee_id,
    min(ew_grouped.s) AS s,
    max(ew_grouped.e_end) AS e_end
  FROM ew_grouped
  GROUP BY ew_grouped.employee_id, ew_grouped.island
), ew_sum AS (
  SELECT ew_islands.employee_id,
    sum(GREATEST(ew_islands.e_end - ew_islands.s, 0))::integer AS ew_days
  FROM ew_islands
  GROUP BY ew_islands.employee_id
), out_ivals AS (
  SELECT pe.employee_id,
    pe.start_date AS s,
    pe.end_date AS e_end
  FROM employee_prior_employment pe
  WHERE pe.start_date IS NOT NULL AND pe.end_date IS NOT NULL AND pe.end_date >= pe.start_date
), out_ordered AS (
  SELECT out_ivals.employee_id,
    out_ivals.s,
    out_ivals.e_end,
    max(out_ivals.e_end) OVER (PARTITION BY out_ivals.employee_id ORDER BY out_ivals.s, out_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
  FROM out_ivals
), out_grouped AS (
  SELECT out_ordered.employee_id,
    out_ordered.s,
    out_ordered.e_end,
    sum(
      CASE
        WHEN out_ordered.prev_max IS NULL OR out_ordered.s > out_ordered.prev_max THEN 1
        ELSE 0
      END) OVER (PARTITION BY out_ordered.employee_id ORDER BY out_ordered.s, out_ordered.e_end) AS island
  FROM out_ordered
), out_islands AS (
  SELECT out_grouped.employee_id,
    min(out_grouped.s) AS s,
    max(out_grouped.e_end) AS e_end
  FROM out_grouped
  GROUP BY out_grouped.employee_id, out_grouped.island
), out_sum AS (
  SELECT out_islands.employee_id,
    sum(GREATEST(out_islands.e_end - out_islands.s, 0))::integer AS out_days
  FROM out_islands
  GROUP BY out_islands.employee_id
)
SELECT emp.id AS employee_id,
  COALESCE(ew.ew_days,
    CASE
      -- backout with no (countable) episodes: the start/end on the employee
      -- row describe the application that fell through, not service
      WHEN emp.status = 'backout'::text THEN 0
      WHEN NOT (EXISTS ( SELECT 1
          FROM employee_employment_episodes e2
        WHERE e2.employee_id = emp.id AND e2.start_date IS NOT NULL)) AND emp.start_date IS NOT NULL THEN GREATEST(
      CASE
        WHEN emp.status = ANY (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text]) THEN COALESCE(emp.end_date, p.today)
        ELSE p.today
      END - emp.start_date, 0)
      ELSE 0
    END) AS ew_days,
  COALESCE(os.out_days, 0) AS outside_days,
  (EXISTS ( SELECT 1
      FROM employee_employment_episodes e3
    WHERE e3.employee_id = emp.id AND e3.start_date IS NOT NULL)) OR emp.start_date IS NOT NULL AS has_usable_start
FROM employees emp
  CROSS JOIN params p
  LEFT JOIN ew_sum ew ON ew.employee_id = emp.id
  LEFT JOIN out_sum os ON os.employee_id = emp.id
WHERE emp.employee_type = 'guard'::text;

CREATE OR REPLACE FUNCTION public.get_experience_snapshot(p_as_of date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH members AS (
    SELECT DISTINCT e.employee_id
    FROM public.employee_employment_episodes e
    -- backout episodes never made the guard part of the workforce
    WHERE e.exit_reason IS DISTINCT FROM 'backout'
      AND ((e.exit_reason IS NULL
             AND (e.start_date IS NULL OR e.start_date <= p_as_of))
       OR (e.exit_reason IS NOT NULL
             AND e.start_date IS NOT NULL AND e.start_date <= p_as_of
             AND e.end_date IS NOT NULL AND e.end_date >= p_as_of
             AND NOT public.is_undated_exit(e.end_date, e.source)))
    UNION
    SELECT emp.id
    FROM public.employees emp
    WHERE emp.employee_type = 'guard'
      AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e2
                      WHERE e2.employee_id = emp.id)
      AND emp.start_date IS NOT NULL AND emp.start_date <= p_as_of
      -- a no-episode backout row's dates describe the application, not service
      AND emp.status IS DISTINCT FROM 'backout'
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
      -- backout = never started; exclude from the day merge
      AND e.exit_reason IS DISTINCT FROM 'backout'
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
        AND e.exit_reason IS DISTINCT FROM 'backout'
        AND (e.start_date IS NULL OR e.start_date <= p_as_of)
        AND (e.exit_reason IS NULL
             OR (e.end_date IS NOT NULL AND e.end_date >= p_as_of
                 AND NOT public.is_undated_exit(e.end_date, e.source)))
      ORDER BY e.start_date DESC NULLS LAST
      LIMIT 1
    ) cov ON true
    WHERE emp.employee_type = 'guard'
  ) x;
$function$;

-- Live definition (pg_get_functiondef, read 2026-08-13) with ONE edit: the
-- `hs` lateral excludes back-out episodes, so a first-ever back-out can no
-- longer make a guard's real first hire classify as a rehire. `os` needs no
-- edit (open episodes only — a back-out is closed by definition) and `lx`
-- deliberately keeps back-outs (it reports the guard's actual last exit).
CREATE OR REPLACE FUNCTION public.get_guard_experience_facts()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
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
        -- backout = never started; its start is not a service start
        AND e.exit_reason IS DISTINCT FROM 'backout'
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
$function$;
