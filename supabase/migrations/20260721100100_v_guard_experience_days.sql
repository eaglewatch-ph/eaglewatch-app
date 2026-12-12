-- 20260721100100_v_guard_experience_days.sql
-- Per-guard interval-merged experience day-sums (the single SQL implementation
-- of the §1 experience math; the facts RPC reads through this view).
-- EW: open episodes (exit_reason IS NULL) run to PHT-today; closed run to end_date
-- (or today if null); NULL-start episodes contribute 0; overlapping intervals are
-- merged before summing (gaps-and-islands). Fallback ONLY when the guard has zero
-- episode rows: employees.start_date -> today (or -> end_date if terminal status).
-- Outside: employee_prior_employment rows with BOTH dates, merged among themselves.

CREATE OR REPLACE VIEW public.v_guard_experience_days
WITH (security_invoker = true) AS
WITH params AS (
  SELECT (now() AT TIME ZONE 'Asia/Manila')::date AS today
),
ew_ivals AS (
  SELECT e.employee_id,
         e.start_date AS s,
         CASE WHEN e.exit_reason IS NULL THEN p.today
              ELSE COALESCE(e.end_date, p.today) END AS e_end
  FROM public.employee_employment_episodes e
  CROSS JOIN params p
  WHERE e.start_date IS NOT NULL
),
ew_ordered AS (
  SELECT employee_id, s, e_end,
         MAX(e_end) OVER (
           PARTITION BY employee_id ORDER BY s, e_end
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS prev_max
  FROM ew_ivals
),
ew_grouped AS (
  SELECT employee_id, s, e_end,
         SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END)
           OVER (PARTITION BY employee_id ORDER BY s, e_end) AS island
  FROM ew_ordered
),
ew_islands AS (
  SELECT employee_id, MIN(s) AS s, MAX(e_end) AS e_end
  FROM ew_grouped
  GROUP BY employee_id, island
),
ew_sum AS (
  SELECT employee_id, SUM(GREATEST(e_end - s, 0))::int AS ew_days
  FROM ew_islands
  GROUP BY employee_id
),
out_ivals AS (
  SELECT pe.employee_id, pe.start_date AS s, pe.end_date AS e_end
  FROM public.employee_prior_employment pe
  WHERE pe.start_date IS NOT NULL AND pe.end_date IS NOT NULL AND pe.end_date >= pe.start_date
),
out_ordered AS (
  SELECT employee_id, s, e_end,
         MAX(e_end) OVER (
           PARTITION BY employee_id ORDER BY s, e_end
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS prev_max
  FROM out_ivals
),
out_grouped AS (
  SELECT employee_id, s, e_end,
         SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END)
           OVER (PARTITION BY employee_id ORDER BY s, e_end) AS island
  FROM out_ordered
),
out_islands AS (
  SELECT employee_id, MIN(s) AS s, MAX(e_end) AS e_end
  FROM out_grouped
  GROUP BY employee_id, island
),
out_sum AS (
  SELECT employee_id, SUM(GREATEST(e_end - s, 0))::int AS out_days
  FROM out_islands
  GROUP BY employee_id
)
SELECT emp.id AS employee_id,
       COALESCE(
         ew.ew_days,
         CASE
           WHEN NOT EXISTS (
                  SELECT 1 FROM public.employee_employment_episodes e2
                  WHERE e2.employee_id = emp.id
                )
                AND emp.start_date IS NOT NULL
           THEN GREATEST(
                  (CASE WHEN emp.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
                        THEN COALESCE(emp.end_date, p.today)
                        ELSE p.today END) - emp.start_date, 0)
           ELSE 0
         END
       )::int AS ew_days,
       COALESCE(os.out_days, 0)::int AS outside_days
FROM public.employees emp
CROSS JOIN params p
LEFT JOIN ew_sum ew ON ew.employee_id = emp.id
LEFT JOIN out_sum os ON os.employee_id = emp.id
WHERE emp.employee_type = 'guard';

GRANT SELECT ON public.v_guard_experience_days TO authenticated;
GRANT SELECT ON public.v_guard_experience_days TO service_role;
