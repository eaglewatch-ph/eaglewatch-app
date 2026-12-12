-- 20260721150000_prior_employment_rls_and_view_flag.sql
--
-- Part A — RLS parity for employee_prior_employment.
-- PR1 (20260721100000) gave this table two policies (`_read` / `_write`)
-- that check `roles @> ARRAY['admin']` only, with no `is_active_user()`
-- gate. The sibling table `employee_work_experience`
-- (20260604151818_employee_work_experience.sql) — same shape of data,
-- same admin-managed HR-file pattern — is_active_user()-gates every
-- policy and splits SELECT (admin/supervisor/accounting) from
-- INSERT/UPDATE/DELETE (admin-only). Replacing PR1's two policies with
-- the sibling's four-policy shape means a status-gated (deactivated but
-- still holding a valid JWT) account is denied at the DB, and read
-- access parity matches the other profile-surface tables instead of
-- being narrower for no reason.

DROP POLICY IF EXISTS employee_prior_employment_read ON public.employee_prior_employment;
DROP POLICY IF EXISTS employee_prior_employment_write ON public.employee_prior_employment;

CREATE POLICY employee_prior_employment_select ON public.employee_prior_employment
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));

CREATE POLICY employee_prior_employment_insert ON public.employee_prior_employment
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
              WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY employee_prior_employment_update ON public.employee_prior_employment
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY employee_prior_employment_delete ON public.employee_prior_employment
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

-- Part B — v_guard_experience_days: add has_usable_start.
-- Mirrors the experience-facts RPC's `hs` unknown-band rule (a guard has
-- a "usable" start point for the header chip only if some episode row
-- has a start_date, or the employees.start_date fallback is present) at
-- the view layer, so consumers (the profile header chip) read the
-- verdict instead of re-deriving it in TS and risking drift.
-- CREATE OR REPLACE VIEW may only append columns at the end, so the
-- existing employee_id / ew_days / outside_days columns and their
-- order are unchanged from 20260721100100_v_guard_experience_days.sql;
-- has_usable_start is appended last.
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
       COALESCE(os.out_days, 0)::int AS outside_days,
       (EXISTS (
          SELECT 1 FROM public.employee_employment_episodes e3
          WHERE e3.employee_id = emp.id AND e3.start_date IS NOT NULL
        ) OR emp.start_date IS NOT NULL) AS has_usable_start
FROM public.employees emp
CROSS JOIN params p
LEFT JOIN ew_sum ew ON ew.employee_id = emp.id
LEFT JOIN out_sum os ON os.employee_id = emp.id
WHERE emp.employee_type = 'guard';

GRANT SELECT ON public.v_guard_experience_days TO authenticated;
GRANT SELECT ON public.v_guard_experience_days TO service_role;
