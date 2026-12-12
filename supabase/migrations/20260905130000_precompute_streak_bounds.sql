-- Precompute streak_bounded + streak_start_evidence INSIDE v_dtr_consecutive_streaks.
--
-- WHY: since 20260818090000 + 20260818140000, get_consecutive_streaks() called
-- duty_streak_is_bounded() AND duty_streak_start_evidence() (which calls bounded
-- AGAIN) once PER ROW. Both are SECURITY DEFINER SQL functions, so the planner
-- cannot inline them -- each row became ~5 correlated sub-selects executed as
-- SubPlans. Measured on prod 2026-09-04: the McDonald's 30-day scope (3,974 rows
-- out of a 21,948-row matview) took 10,851 ms, blowing the 8 s statement timeout,
-- so non_compliance_load() raised 57014 and the SA non-compliance page rendered
-- every section as zero.
--
-- FIX: compute both values ONCE PER ROW AT REFRESH TIME, set-based, inside the
-- matview. The "was the day before the streak a rest day" test becomes two hash
-- joins over DISTINCT (guard_id, prev_date) keys (a UNION of two semi-joins --
-- an OR of two EXISTS in WHERE would collapse back into per-row SubPlans).
-- Measured: whole matview build incl. both new columns = 735 ms, and the two
-- new columns agree with the per-row functions on all 21,948 rows (0 mismatches).
--
-- duty_streak_is_bounded() / duty_streak_start_evidence() are KEPT: they are the
-- single-row contract for ad-hoc callers and the reference implementation the
-- matview is checked against.


-- v_dtr_duty_streak_current reads the matview, so it must go first.
DROP VIEW IF EXISTS public.v_dtr_duty_streak_current;
DROP MATERIALIZED VIEW IF EXISTS public.v_dtr_consecutive_streaks;

CREATE MATERIALIZED VIEW public.v_dtr_consecutive_streaks AS
WITH typed AS (
  SELECT d.guard_id,
         d.detachment_id,
         d.work_date,
         d.status,
         d.shift,
         d.work_date - (row_number() OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) - 1)::double precision * '1 day'::interval AS island_key
    FROM dtr_entries d
   WHERE d.status = ANY (ARRAY['present'::text, 'day_off'::text])
     AND NOT EXISTS (
           SELECT 1
             FROM guard_movement_reports m
            WHERE m.guard_id = d.guard_id
              AND m.movement_type = ANY (ARRAY['on_sick_leave'::text, 'on_emergency_leave'::text, 'on_vacation_leave'::text, 'on_maternity_leave'::text, 'on_training_leave'::text])
              AND m.review_status = 'acknowledged'::text
              AND d.work_date >= m.effective_date
              AND (m.expected_return IS NULL OR d.work_date < m.expected_return))
), streaks AS (
  SELECT t.guard_id,
         t.detachment_id,
         t.work_date,
         t.status,
         t.shift,
         row_number() OVER (PARTITION BY t.guard_id, t.status, t.island_key ORDER BY t.work_date) AS streak_len
    FROM typed t
), base AS (
  SELECT guard_id,
         detachment_id,
         work_date,
         CASE WHEN status = 'present'::text THEN streak_len ELSE NULL::bigint END AS duty_streak_days,
         CASE WHEN status = 'day_off'::text THEN streak_len ELSE NULL::bigint END AS off_streak_days,
         shift,
         -- the day immediately before this duty streak started
         CASE WHEN status = 'present'::text THEN work_date - streak_len::int ELSE NULL::date END AS prev_date
    FROM streaks
), prev_keys AS (
  SELECT DISTINCT guard_id, prev_date FROM base WHERE prev_date IS NOT NULL
), bounded AS (
  -- arm 1: the guard has a filed rest row on prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN dtr_entries r
      ON r.guard_id = p.guard_id
     AND r.work_date = p.prev_date
     AND r.status IN ('day_off', 'leave', 'holiday')
  UNION  -- not UNION ALL: overlapping leaves must not duplicate a key
  -- arm 2: an acknowledged leave movement covers prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN guard_movement_reports m
      ON m.guard_id = p.guard_id
     AND m.movement_type = ANY (ARRAY['on_sick_leave'::text, 'on_emergency_leave'::text, 'on_vacation_leave'::text, 'on_maternity_leave'::text, 'on_training_leave'::text])
     AND m.review_status = 'acknowledged'::text
     AND p.prev_date >= m.effective_date
     AND (m.expected_return IS NULL OR p.prev_date < m.expected_return)
)
SELECT b.guard_id,
       b.detachment_id,
       b.work_date,
       b.duty_streak_days,
       b.off_streak_days,
       b.shift,
       -- NULL for day_off rows, matching the `duty_streak_days IS NULL` guard the
       -- per-row callers used.
       CASE WHEN b.prev_date IS NULL THEN NULL ELSE (bd.guard_id IS NOT NULL) END AS streak_bounded,
       CASE WHEN b.prev_date IS NULL THEN NULL
            WHEN bd.guard_id IS NOT NULL THEN 'rested'
            WHEN det.dtr_filing_start_date IS NOT NULL
             AND b.prev_date >= det.dtr_filing_start_date THEN 'filing_gap'
            ELSE 'unknown'
       END AS streak_start_evidence
  FROM base b
  LEFT JOIN bounded bd ON bd.guard_id = b.guard_id AND bd.prev_date = b.prev_date
  LEFT JOIN detachments det ON det.id = b.detachment_id;

-- Indexes restated from the dropped matview. The UNIQUE one must exist before
-- refresh_consecutive_streaks() can REFRESH ... CONCURRENTLY.
CREATE UNIQUE INDEX v_dtr_consecutive_streaks_pk
  ON public.v_dtr_consecutive_streaks USING btree (guard_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_det_date
  ON public.v_dtr_consecutive_streaks USING btree (detachment_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_duty
  ON public.v_dtr_consecutive_streaks USING btree (duty_streak_days) WHERE (duty_streak_days IS NOT NULL);
CREATE INDEX v_dtr_consecutive_streaks_off
  ON public.v_dtr_consecutive_streaks USING btree (off_streak_days) WHERE (off_streak_days IS NOT NULL);

-- CREATE re-applies public.pg_default_acl, which grants anon + authenticated
-- arwdDxtm on every new relation in `public`. That would silently undo
-- 20260604153000 / 20260818090000, so revoke explicitly. Matviews cannot take
-- security_invoker; the app reads them only via the SECURITY DEFINER RPCs below.
REVOKE ALL ON public.v_dtr_consecutive_streaks FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_consecutive_streaks TO service_role;

-- Reads the two precomputed columns instead of re-calling the functions per row.
CREATE VIEW public.v_dtr_duty_streak_current
  WITH (security_invoker = true) AS
WITH latest AS (
  SELECT DISTINCT ON (s.guard_id)
         s.guard_id,
         s.detachment_id,
         s.work_date,
         s.duty_streak_days,
         s.off_streak_days,
         s.shift,
         s.streak_bounded,
         s.streak_start_evidence
    FROM v_dtr_consecutive_streaks s
   ORDER BY s.guard_id, s.work_date DESC
)
SELECT guard_id,
       detachment_id,
       work_date AS latest_work_date,
       duty_streak_days AS current_duty_streak,
       shift,
       streak_bounded,
       streak_start_evidence
  FROM latest
 WHERE duty_streak_days IS NOT NULL;

REVOKE ALL ON public.v_dtr_duty_streak_current FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_duty_streak_current TO service_role;


-- ---------------------------------------------------------------------------
-- Readers: drop the per-row function calls, read the precomputed columns.
-- ---------------------------------------------------------------------------

-- Was: two SECURITY DEFINER calls per row (~5 correlated sub-selects each).
-- Now: a plain projection, so the caller's `duty_streak_days >= 7 OR
-- off_streak_days >= 2` filter in non_compliance_load() can be applied against
-- the index instead of after 20k function evaluations.
CREATE OR REPLACE FUNCTION public.get_consecutive_streaks(
  p_guard_id uuid DEFAULT NULL::uuid,
  p_detachment_ids uuid[] DEFAULT NULL::uuid[],
  p_start date DEFAULT NULL::date,
  p_end date DEFAULT NULL::date)
 RETURNS TABLE(guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift,
           s.streak_bounded, s.streak_start_evidence
    from public.v_dtr_consecutive_streaks s
    where (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$function$;

-- NOTE: get_current_duty_streaks() is deliberately NOT rewritten here. It was
-- already a pure passthrough over v_dtr_duty_streak_current.streak_bounded /
-- .streak_start_evidence -- the per-row function calls it suffered from lived in
-- the VIEW, which is recreated above. Rewriting its body would risk dropping
-- behaviour for no gain.

-- Was: duty_streak_is_bounded() evaluated per candidate row.
CREATE OR REPLACE FUNCTION public.compute_gds_without_dayoff(p_date date, p_threshold integer DEFAULT 7)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT count(DISTINCT s.guard_id)::integer
  FROM v_dtr_consecutive_streaks s
  WHERE s.work_date = p_date
    AND s.duty_streak_days >= p_threshold
    AND s.streak_bounded;
$function$;

-- streak_start_evidence now depends on detachments.dtr_filing_start_date, so a
-- filing-start edit must invalidate the matview too. Without this, editing a
-- detachment's filing start date left every affected streak stamped with the old
-- evidence until an unrelated dtr_entries write happened to break the tie.
CREATE OR REPLACE FUNCTION public.refresh_consecutive_streaks()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_sig  text;
  v_prev text;
BEGIN
  SELECT string_agg(relname || ':' || n_tup_ins || '/' || n_tup_upd || '/' || n_tup_del,
                    ',' ORDER BY relname)
    INTO v_sig
    FROM pg_stat_user_tables
   WHERE schemaname = 'public'
     AND relname IN ('dtr_entries', 'guard_movement_reports', 'detachments');

  SELECT value INTO v_prev
    FROM app_settings
   WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';

  IF v_prev IS NOT NULL AND v_prev = v_sig THEN
    RETURN;  -- no source-table writes since the last refresh
  END IF;

  REFRESH MATERIALIZED VIEW CONCURRENTLY public.v_dtr_consecutive_streaks;

  INSERT INTO app_settings (key, value, updated_at)
  VALUES ('matview_refresh.v_dtr_consecutive_streaks', v_sig, now())
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
END;
$function$;

-- The stored signature predates `detachments` and would never match the new one
-- anyway; clear it so the accounting starts clean on the next cron tick.
DELETE FROM app_settings WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';
