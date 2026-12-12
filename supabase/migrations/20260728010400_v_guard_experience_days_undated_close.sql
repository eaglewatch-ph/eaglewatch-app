-- 20260728010400_v_guard_experience_days_undated_close.sql
--
-- Fix 4 of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
-- MUST run after 20260728010000 / …0100 / …0200 — its asserts check the
-- post-backfill state.
--
-- Two hardening changes to v_guard_experience_days. Neither has a subject in the
-- current data once the earlier migrations in this set have run; both close the
-- failure classes that produced the live defects, so a writer that regresses
-- shows up as "unknown", never as a confident wrong number.
--
--   (a) A CLOSED episode with no end_date currently falls through
--       `COALESCE(e.end_date, p.today)` and ACCRUES SERVICE TO TODAY. A closed
--       stint with no exit date is a data gap, not an open one; it must
--       contribute nothing. (This is the failure mode the original brief was
--       reaching for. It had no live subject — the 853 `legacy_array` rows are
--       already excluded by `start_date IS NOT NULL`, and the one row that DID
--       have this shape belonged to a supervisor, whom the view filters out.)
--
--   (b) The fallback to `employees.start_date` is gated on "this guard has NO
--       episode at all". A guard whose only episode is null-dated therefore
--       skips the fallback and gets a CONFIDENT ZERO — the exact live defect
--       that showed 17 guards "0.0 years" while the same page printed their
--       hire date. Re-gate it on "no DATED episode".
--
-- Use CREATE OR REPLACE, never DROP: v_employees_with_effective_detachment
-- joins this view (20260721160000), and DROP … CASCADE would take it out. The
-- column list, order and types are unchanged, which is what REPLACE requires.
-- `security_invoker = true` is restated so the replaced view keeps it and the
-- Supabase 0010 advisor stays quiet.

-- Snapshot every row before the swap so the blast radius is measured, not argued.
-- Plain TEMP (not ON COMMIT DROP) so it survives whether or not the migration
-- runner wraps this file in one transaction; dropped explicitly at the end.
DROP TABLE IF EXISTS _ew_before;
CREATE TEMP TABLE _ew_before AS
  SELECT employee_id, ew_days, outside_days, has_usable_start
  FROM public.v_guard_experience_days;

CREATE OR REPLACE VIEW public.v_guard_experience_days
WITH (security_invoker = true) AS
WITH params AS (
  SELECT (now() AT TIME ZONE 'Asia/Manila')::date AS today
),
ew_ivals AS (
  SELECT e.employee_id,
         e.start_date AS s,
         -- Open episode -> accrues to today. Closed episode -> its exit date,
         -- which the WHERE below guarantees is present.
         CASE WHEN e.exit_reason IS NULL THEN p.today
              ELSE e.end_date END AS e_end
  FROM public.employee_employment_episodes e
  CROSS JOIN params p
  WHERE e.start_date IS NOT NULL
    -- (a) a closed episode with no exit date contributes NOTHING rather than
    -- accruing to today. Dropping the row (instead of COALESCE-ing to today)
    -- is what makes the gap read as unknown instead of as service.
    AND (e.exit_reason IS NULL OR e.end_date IS NOT NULL)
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
           -- (b) fall back to employees.start_date when the guard has no DATED
           -- episode. Was "no episode at all", which let a single null-dated
           -- episode suppress the fallback and report a confident 0.
           WHEN NOT EXISTS (
                  SELECT 1 FROM public.employee_employment_episodes e2
                  WHERE e2.employee_id = emp.id AND e2.start_date IS NOT NULL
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

DO $verify$
DECLARE
  v_opts     text[];
  v_moved    int;
  v_rows_b   int;
  v_rows_a   int;
  v_legacy_moved  int;
  v_zerolen_moved int;
  v_confident_zero int;
BEGIN
  -- The advisor trip-wire: REPLACE keeps reloptions, but restate-and-check so a
  -- future editor who retypes this block can't silently drop it.
  SELECT c.reloptions INTO v_opts
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'v_guard_experience_days';
  IF v_opts IS NULL OR NOT ('security_invoker=true' = ANY(v_opts)) THEN
    RAISE EXCEPTION 'v_guard_experience_days lost security_invoker=true';
  END IF;

  SELECT count(*) INTO v_rows_b FROM _ew_before;
  SELECT count(*) INTO v_rows_a FROM public.v_guard_experience_days;
  IF v_rows_b <> v_rows_a THEN
    RAISE EXCEPTION 'view row count moved % -> %', v_rows_b, v_rows_a;
  END IF;

  -- Blast radius. Migrations …0000/…0100/…0200 already removed every row that
  -- (a) or (b) could act on, so this replace must be a NO-OP on every guard.
  -- Anything else means a cohort moved that nobody reasoned about.
  SELECT count(*) INTO v_moved
    FROM _ew_before b
    JOIN public.v_guard_experience_days a USING (employee_id)
   WHERE (b.ew_days, b.outside_days, b.has_usable_start)
         IS DISTINCT FROM (a.ew_days, a.outside_days, a.has_usable_start);
  IF v_moved <> 0 THEN
    RAISE EXCEPTION 'view change moved % guard(s) — expected 0 after the Fix 1b/3/5 backfills', v_moved;
  END IF;

  -- Named cohorts from the spec, asserted explicitly so the intent survives even
  -- if the blanket check above is ever loosened.
  SELECT count(*) INTO v_legacy_moved
    FROM _ew_before b
    JOIN public.v_guard_experience_days a USING (employee_id)
   WHERE EXISTS (SELECT 1 FROM public.employee_employment_episodes x
                  WHERE x.employee_id = b.employee_id AND x.source = 'legacy_array')
     AND (b.ew_days, b.has_usable_start) IS DISTINCT FROM (a.ew_days, a.has_usable_start);
  IF v_legacy_moved <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % prior-code-marker guard(s) changed tenure', v_legacy_moved;
  END IF;

  SELECT count(*) INTO v_zerolen_moved
    FROM _ew_before b
    JOIN public.v_guard_experience_days a USING (employee_id)
   WHERE EXISTS (SELECT 1 FROM public.employee_employment_episodes x
                  WHERE x.employee_id = b.employee_id
                    AND x.start_date IS NOT NULL AND x.start_date = x.end_date)
     AND b.ew_days IS DISTINCT FROM a.ew_days;
  IF v_zerolen_moved <> 0 THEN
    RAISE EXCEPTION '% zero-length (backout) guard(s) changed tenure — they must stay at 0', v_zerolen_moved;
  END IF;

  -- Regression check on Fix 1b: no guard may report a confident 0 while holding
  -- an episode that covers real days. This is the defect that started the work.
  SELECT count(*) INTO v_confident_zero
    FROM public.v_guard_experience_days v
   WHERE v.ew_days = 0
     AND EXISTS (
       SELECT 1 FROM public.employee_employment_episodes x
        WHERE x.employee_id = v.employee_id
          AND x.start_date IS NOT NULL
          AND COALESCE(x.end_date, (now() AT TIME ZONE 'Asia/Manila')::date) > x.start_date);
  IF v_confident_zero <> 0 THEN
    RAISE EXCEPTION '% guard(s) report 0 days while holding a non-empty episode', v_confident_zero;
  END IF;

  RAISE NOTICE 'v_guard_experience_days hardened: % rows, 0 moved', v_rows_a;
END $verify$;

DROP TABLE IF EXISTS _ew_before;
