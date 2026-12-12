-- Rollback for docs/brainstorms/2026-11-05-stats-import-files-returns-pr3-plan.md (D9, Rev 4 [F8]): the roster import FILES its returns to duty.
-- A HAND-RUN script for the owner. It is NOT a migration: it is never applied by the pipeline, `supabase db push` or replay.
--
-- WHEN TO USE. Only if migrations 20261105120000 (A) and 20261105120100 (B) must come out: the statistics go back to INFERRING every return to
-- duty from the status history, and the import stops filing them. Revert/redeploy the app code FIRST (it reads roster_import_open_runs() and the
-- link column); the import runner tolerates touch_roster_import_run() being absent. Run it in the Supabase SQL editor or psql as a role that owns
-- the objects (postgres); the Supabase MCP refuses a top-level DROP, so do not paste it into execute_sql / apply_migration.
-- To undo the earlier PR 1 change as well (docs/runbooks/2026-10-30-stats-import-days-rollback.sql), run THIS file first, then that one.
--
-- BEFORE YOU APPLY MIGRATION A (once, read-only, keep the output with the PR's hand-off). Capture the definition the overdue view has today:
--     select pg_get_viewdef('public.v_overdue_movements'::regclass);
--   In psql use `\t on`, `\pset format unaligned` and `\o overdue-viewdef.sql` first, so the result is the bare text (aligned output adds
--   padding and `+` marks that would corrupt it). Migration A re-writes that view (a filed return closes a leave); this script puts back the
--   snapshot, not a copy of an old migration, so it is right even if a later migration changed the view. It is pasted in section 0 below.
--   FALLBACK: if no snapshot was captured, set use_fallback to true in section 0; the view is then rebuilt from the 20260610160000 text
--   (the last migration that wrote it before A). That is correct only if nothing changed the view between 20260610160000 and A.
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   1. captures every movement whose provenance row has status_audit_id IS NOT NULL (live-filed and backfilled, edited or re-dated or not)
--      BEFORE anything is dropped;
--   2. refuses (raises) if any row of any other table still references them. The foreign keys are read from pg_constraint:
--   Foreign keys into guard_movement_reports found on the local replay (2026-11-05); the scan below discovers them again at run time:
--     leave_3rd_day_status.parent_movement_id (CASCADE)      guard_movement_reports.duplicate_of (SET NULL)
--     guard_movement_reports.resulting_movement_id (SET NULL) guard_requests.materialized_movement_id (SET NULL)
--     notifications.related_movement_id (CASCADE)            dar_relief_coverage.relief_movement_id (SET NULL)
--     guard_movement_transition_audit.movement_id (CASCADE)  ias_records.parent_movement_id (CASCADE)
--     employee_employment_episodes.exit_movement_id (SET NULL) deployment_soundoffs.movement_id (CASCADE)
--     arrival_discipline_escalation_dates.movement_id (NO ACTION) awol_cases.closing_movement_id (NO ACTION)
--     roster_import_movements.movement_id (CASCADE) <- the provenance table, excluded: it is meant to go with the movement.
--   3. deletes them as service_role (the lifecycle guard allows it); their provenance rows cascade;
--   4. restores, verbatim, the bodies, SET clauses, comments and grants of the predecessors: roster_import_movement_record, begin_roster_import_run,
--      finish_roster_import_run, _deployment_stat_import_windows, _deployment_stat_event_rows, compute_deployment_stats (20261103140000), _reseed_employees_run
--      (20261103140100), the five column comments A re-worded, and v_overdue_movements (the snapshot);
--   5. drops, by name: touch_roster_import_run, roster_import_open_runs, _backfill_import_returns, _import_return_candidates,
--      _import_returns_without_link, _movement_moved_at, _movement_target_status, guard_movement_import_return_guard + its trigger, the columns
--      roster_import_movements.status_audit_id, roster_import_runs.closed_stale / last_activity_at, deployment_stat_import_state.run_span_start / run_span_end;
--   6. recomputes every statistics day from the zero floor (2026-08-13) to yesterday (Manila) with the restored function;
--   7. re-checks all of it (md5 of every restored body, service_role-only grants, everything dropped, nothing system-filed left) and raises if any is off.
--   It runs cleanly TWICE; the second run changes nothing (the capture finds no column, so it captures nothing).
--
-- WHAT STAYS (data, on purpose). roster_import_runs, roster_import_movements and deployment_stat_import_state with the rows in them (they belong to
-- the earlier change), the import movements the import filed for guards going OUT, the 'delete' entries in guard_movement_audit, and the
-- employees_status_audit rows. The status of every guard is untouched. Migration A/B can be re-applied later: A's backfill files the returns again.
--
-- HOW TO VERIFY AFTER RUNNING (read-only; the script already checks all of it before COMMIT):
--   select count(*) from public.roster_import_movements p join public.guard_movement_reports m on m.id = p.movement_id
--    where m.movement_type in ('assignment_order', 'on_duty_borrowed') and m.notes like 'Auto-filed by roster reseed%';   -- 0
--   select to_regprocedure('public.touch_roster_import_run(bigint)'), to_regprocedure('public.roster_import_open_runs()');  -- both null
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '15min';
-- The lifecycle guard of a filed return lets only service_role and a session with no JWT delete one. Say which we are, explicitly.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ============================================================================================================
-- 0. The two things the operator controls (HEADER, "BEFORE YOU APPLY MIGRATION A")
-- ============================================================================================================
-- viewdef      = the pg_get_viewdef('public.v_overdue_movements'::regclass) result captured BEFORE migration A was applied. Paste it between
--                the tags, replacing the PASTE_VIEWDEF_SNAPSHOT_HERE line. Anything else between the tags is run as the view's SELECT.
-- use_fallback = leave false. Set true ONLY if no snapshot was captured: the view is then restored from the 20260610160000 text below.
CREATE TEMP TABLE _rb_options ON COMMIT DROP AS
SELECT $snapshot$PASTE_VIEWDEF_SNAPSHOT_HERE$snapshot$::text AS viewdef, false AS use_fallback;

-- ============================================================================================================
-- 1. Capture the filed returns BEFORE anything is dropped
-- ============================================================================================================
-- Every movement whose provenance row has status_audit_id IS NOT NULL: live-filed and backfilled alike, whether or not a person has
-- since edited its notes or re-dated it (the id of the status flip is the one thing an edit cannot change). Run a second time the
-- column is already gone and the set is empty.
CREATE TEMP TABLE _rb_returns (movement_id uuid PRIMARY KEY) ON COMMIT DROP;
DO $capture$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.roster_import_movements'::regclass
                AND attname = 'status_audit_id' AND NOT attisdropped) THEN
    EXECUTE 'INSERT INTO _rb_returns SELECT movement_id FROM public.roster_import_movements WHERE status_audit_id IS NOT NULL';
  END IF;
END
$capture$;

-- ============================================================================================================
-- 2. Refuse if anything references them
-- ============================================================================================================
-- Discovered from pg_constraint, not listed by hand: every foreign key into guard_movement_reports except the provenance table
-- (roster_import_movements cascades by design). ON DELETE CASCADE / SET NULL / NO ACTION do not matter: a referencing row means a
-- person or a process has built on the filed return, and deleting it would silently destroy or detach that work. A row of
-- guard_movement_reports that points at another filed return (duplicate_of) only counts when it is not itself being deleted.
DO $fkscan$
DECLARE
  k        record;
  v_join   text;
  v_sql    text;
  v_n      bigint;
  problems text[] := ARRAY[]::text[];
BEGIN
  FOR k IN
    SELECT c.conname, c.conrelid, c.confrelid, c.conkey, c.confkey
      FROM pg_constraint c
     WHERE c.contype = 'f'
       AND c.confrelid = 'public.guard_movement_reports'::regclass
       AND c.conrelid <> 'public.roster_import_movements'::regclass
     ORDER BY c.conrelid::regclass::text, c.conname
  LOOP
    SELECT string_agg(format('c.%I = m.%I', ca.attname, pa.attname), ' AND ' ORDER BY u.ord)
      INTO v_join
      FROM unnest(k.conkey, k.confkey) WITH ORDINALITY u(ck, pk, ord)
      JOIN pg_attribute ca ON ca.attrelid = k.conrelid  AND ca.attnum = u.ck
      JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.pk;
    v_sql := format('SELECT count(*) FROM %s c JOIN public.guard_movement_reports m ON %s WHERE m.id IN (SELECT movement_id FROM _rb_returns)',
                    k.conrelid::regclass, v_join);
    IF k.conrelid = k.confrelid THEN
      v_sql := v_sql || ' AND c.id NOT IN (SELECT movement_id FROM _rb_returns)';
    END IF;
    EXECUTE v_sql INTO v_n;
    IF v_n > 0 THEN
      problems := problems || format('%s via %s (%s row(s))', k.conrelid::regclass, k.conname, v_n);
    END IF;
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'stats_import_returns_rollback: refusing to delete the filed returns, rows still reference them: %', array_to_string(problems, '; ');
  END IF;
END
$fkscan$;

-- ============================================================================================================
-- 3. Delete them (service_role / no JWT: the lifecycle guard allows it); the provenance rows cascade
-- ============================================================================================================
-- Each delete also leaves a 'delete' entry in guard_movement_audit (the table has no foreign key to the movement): the history of
-- the rollback stays. The numbers do not move: the statistics infer the same returns again from the status history once the
-- restored functions below are in place.
DO $delete$
DECLARE
  v_expected integer;
  v_deleted  integer;
BEGIN
  SELECT count(*) INTO v_expected FROM public.guard_movement_reports m WHERE m.id IN (SELECT movement_id FROM _rb_returns);
  DELETE FROM public.guard_movement_reports m WHERE m.id IN (SELECT movement_id FROM _rb_returns);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> v_expected THEN
    RAISE EXCEPTION 'stats_import_returns_rollback: expected to delete % filed return(s), deleted %', v_expected, v_deleted;
  END IF;
  RAISE NOTICE 'stats_import_returns_rollback: deleted % filed return(s)', v_deleted;
END
$delete$;

-- ============================================================================================================
-- 4. Restore the predecessors, verbatim (20261103140000 SPREAD, 20261103140100 RESEED, the snapshot of the view)
-- ============================================================================================================
-- Each block below is the text of the migration that last wrote the object: body, SET clauses, COMMENT, REVOKE and GRANT as it had them.
-- 4a. roster_import_movement_record()
CREATE OR REPLACE FUNCTION public.roster_import_movement_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_run_id      bigint;
  v_run_day     date;
  v_sheet_dated boolean;
BEGIN
  IF NEW.notes IS NULL OR NEW.notes NOT LIKE 'Auto-filed by roster reseed%' THEN
    RETURN NULL;
  END IF;

  -- The import dated this movement itself (the sheet's AWOL Date, 20261103140100): exact on its date even when that date
  -- happens to be the run day. Snapshot at INSERT time, like the prefix rule above.
  v_sheet_dated := NEW.notes LIKE '%; effective date = sheet AWOL Date';

  -- The run whose window contains the movement's created_at (latest start wins if windows overlap). An unfinished run
  -- counts for 6 hours, matching begin_roster_import_run()'s stale rule.
  SELECT r.run_id, r.run_day
    INTO v_run_id, v_run_day
    FROM public.roster_import_runs r
   WHERE NEW.created_at >= r.started_at
     AND NEW.created_at <= coalesce(r.finished_at, r.started_at + interval '6 hours')
   ORDER BY r.started_at DESC, r.run_id DESC
   LIMIT 1;

  -- No run covers it (a runner that forgot to call begin): still counted, on the Manila date it was created.
  IF v_run_id IS NULL THEN
    v_run_day := (NEW.created_at AT TIME ZONE 'Asia/Manila')::date;
  END IF;

  -- import_effective_date = the date the import wrote (R1-B3). It can differ from run_day: the import takes its date per chunk
  -- transaction, so a chunk committed after Manila midnight files run_day + 1 while the run keeps the day it began on.
  INSERT INTO public.roster_import_movements (movement_id, run_id, run_day, created_at, sheet_dated, import_effective_date)
  VALUES (NEW.id, v_run_id, v_run_day, NEW.created_at, v_sheet_dated, NEW.effective_date)
  ON CONFLICT (movement_id) DO NOTHING;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.roster_import_movement_record() IS
  'AFTER INSERT trigger function on guard_movement_reports (actor ...0005a5 only): records the movement in roster_import_movements when notes start with "Auto-filed by roster reseed", linked to the covering roster_import_runs row. Insert-time snapshot; trigger-only.';

REVOKE EXECUTE ON FUNCTION public.roster_import_movement_record() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.roster_import_movement_record() TO service_role;

-- 4b. begin_roster_import_run()
CREATE OR REPLACE FUNCTION public.begin_roster_import_run()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_run_id  bigint;
BEGIN
  -- A run the tooling never finished (crash, killed script) would otherwise stay open forever and swallow later
  -- movements into its window. Close any open run older than 6 hours at the time of its last linked movement, AS FAILED
  -- (R2-F3): a run that was killed outright never reached finish_roster_import_run(run_id, false), and it never completed, so it
  -- must not become a window boundary. Like any failed run (R1-B1) its work is adopted by the next successful run.
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false
   WHERE r.finished_at IS NULL
     AND r.started_at < v_started - interval '6 hours';

  INSERT INTO public.roster_import_runs (run_day, started_at, source)
  VALUES ((v_started AT TIME ZONE 'Asia/Manila')::date, v_started, 'runner')
  RETURNING run_id INTO v_run_id;

  RETURN v_run_id;
END;
$$;

COMMENT ON FUNCTION public.begin_roster_import_run() IS
  'Opens a roster import run (run_day = Manila date of now) and returns its run_id; first closes any open run older than 6 hours at its last linked movement AS FAILED (ok = false: it never completed, so it is not a statistics window boundary and the next successful run counts its work, R2-F3). Call before the reseed chunk loop, then finish_roster_import_run(run_id, ok). Service role only.';

REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run() TO service_role;

-- 4c. finish_roster_import_run(bigint, boolean)
CREATE OR REPLACE FUNCTION public.finish_roster_import_run(p_run_id bigint, p_ok boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Idempotent: an already finished run (including one closed as stale and failed by the next begin) keeps its finished_at. A failure is
  -- sticky: ok only ever goes from true to false, so a later plain finish(run_id) (the hint the tooling prints, a retried call)
  -- can never turn a failed run back into a window boundary. A NULL p_ok is the default (true).
  UPDATE public.roster_import_runs
     SET finished_at = coalesce(finished_at, greatest(started_at, clock_timestamp())),
         ok          = ok AND coalesce(p_ok, true)
   WHERE run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'roster import run % does not exist', p_run_id USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.finish_roster_import_run(bigint, boolean) IS
  'Closes a roster import run (finished_at = now) when still open and records its outcome: p_ok = false marks the run failed (ok = false, sticky; the import tooling passes it when the run raised). A failed run is not a statistics window boundary and covers no day (R1-B1). A no-op for finished_at when already finished; raises no_data_found when the run does not exist. Service role only.';

REVOKE EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) TO service_role;

-- 4d. _deployment_stat_import_windows()
CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows()
RETURNS TABLE (run_day date, window_start date, span_start timestamptz, span_end timestamptz)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH spans AS (
    -- a recorded run counts for its own day when it succeeded (ok and finished), for the retry's day when it failed or has not
    -- finished (R2-F3) (NULL = no retry yet: dropped)
    SELECT x.run_day, x.span_start, x.span_end
      FROM (SELECT CASE WHEN r.ok AND r.finished_at IS NOT NULL THEN r.run_day
                        ELSE (SELECT min(o.run_day) FROM public.roster_import_runs o
                               WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= r.run_day)
                   END AS run_day,
                   r.started_at AS span_start,
                   coalesce(r.finished_at, r.started_at + interval '6 hours') AS span_end
              FROM public.roster_import_runs r) x
     WHERE x.run_day IS NOT NULL
    UNION ALL
    SELECT m.run_day,
           min(m.created_at) - interval '60 minutes',
           max(m.created_at) + interval '60 minutes'
      FROM public.roster_import_movements m
     WHERE m.run_id IS NULL
     GROUP BY m.run_day
  ), days AS (
    SELECT s.run_day FROM spans s
    UNION
    SELECT m.run_day FROM public.roster_import_movements m
     WHERE NOT EXISTS (SELECT 1 FROM public.roster_import_runs r
                        WHERE r.run_id = m.run_id AND NOT (r.ok AND r.finished_at IS NOT NULL))
  ), win AS (
    SELECT d.run_day,
           CASE WHEN lag(d.run_day) OVER (ORDER BY d.run_day) IS NULL
                THEN greatest(d.run_day - 6, public._deployment_stat_zero_floor())
                ELSE greatest(lag(d.run_day) OVER (ORDER BY d.run_day) + 1, public._deployment_stat_zero_floor())
           END AS window_start
      FROM days d
  )
  SELECT w.run_day, w.window_start, s.span_start, s.span_end
    FROM win w
    LEFT JOIN spans s ON s.run_day = w.run_day
$$;

COMMENT ON FUNCTION public._deployment_stat_import_windows() IS
  'Weekly roster import run days with their spread window and time spans (one row per run day and span). Run days = the run_day of every successful roster_import_runs row (ok and finished) + the run_day of every import movement not linked to a failed or unfinished run; a FAILED run (including one closed as stale by begin_roster_import_run()) and an UNFINISHED run (finished_at NULL) are not run days (their span counts for the first successful run on or after them, none yet = dropped; R2-F3); a recorded run spans [started_at, finished_at or started_at + 6 h], movements with no run record span min..max created_at +/- 60 min per run day. Window = greatest(previous run day + 1, floor) .. run day (first run: run day - 6), never before _deployment_stat_zero_floor(); no cap. Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_import_windows() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_import_windows() TO service_role;

-- 4e. _deployment_stat_event_rows(date, date)
CREATE OR REPLACE FUNCTION public._deployment_stat_event_rows(p_from date, p_to date)
RETURNS TABLE (
  event_source    text,
  movement_id     uuid,
  guard_id        uuid,
  movement_type   text,
  stat_day        date,
  prior_status    text,
  target_status   text,
  desirable       boolean,
  may_reapply     boolean,
  effective_date  date,
  expected_return date,
  units           integer,
  estimated       boolean,
  import_run_day  date,
  event_key       text
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH rng AS (
    SELECT coalesce(p_from, '-infinity'::date) AS f,
           coalesce(p_to,   'infinity'::date)  AS t
  ), outs AS (
    -- the 13 statuses the roster import files a movement for (v_out_statuses of _reseed_employees_run)
    SELECT ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                 'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[] AS s
  ), gm AS NOT MATERIALIZED (
    -- Applied movements. 'flagged' applies like acknowledged (isApplyingTransition, lib/movements/status-transitions.ts);
    -- back_to_duty / approved_back_to_duty never flip a status; cancelled and withdrawn revert it. applied_to_status is NOT
    -- used: 31 cancelled rows still carry it as true.
    SELECT m.id, m.guard_id, m.movement_type, m.prior_status, m.desirable, m.may_reapply,
           m.effective_date, m.expected_return, m.reviewed_at, m.created_at,
           (i.movement_id IS NOT NULL) AS is_import,
           -- The MOMENT the movement was applied (R4 recheck, R5-B1), read by the return dedup of arm D for BOTH ends of a leave cycle (the
           -- out-movement y and the exact movement-in x), so the two cannot drift. Not read by anything else: this column is only evaluated
           -- where the dedup refers to it. NULL = no known moment (see arm D).
           coalesce(
             (SELECT max(ga.changed_at)
                FROM public.guard_movement_audit ga
               WHERE ga.movement_id = m.id
                 AND ga.op IN ('insert', 'update')
                 AND ga.new_row ->> 'review_status' IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                 AND (ga.op = 'insert'
                      OR coalesce(ga.old_row ->> 'review_status', '') NOT IN ('acknowledged', 'deployed', 'borrowed', 'flagged'))),
             CASE WHEN i.movement_id IS NOT NULL THEN m.created_at END) AS moved_at,
           -- The run day the movement counts for: its run's day, or - when that run FAILED (R1-B1) or has not FINISHED (R2-F3) -
           -- the first successful (ok and finished) run day on or after it (the retry; NULL while there is none, the movement is
           -- then pending). Same rule as the spans of _deployment_stat_import_windows().
           CASE WHEN ir.run_id IS NOT NULL AND NOT (ir.ok AND ir.finished_at IS NOT NULL)
                THEN (SELECT min(o.run_day) FROM public.roster_import_runs o
                       WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= ir.run_day)
                ELSE i.run_day
           END AS import_run_day,
           -- D3 date confidence: still dated by the import = nobody and nothing has dated it since. The comparison is with the
           -- date the import WROTE (import_effective_date), not with the run day: a chunk committed after Manila midnight files
           -- run day + 1 (R1-B3). The import did not date it itself either: a sheet-dated movement whose AWOL Date equals the
           -- run day is exact, not spread.
           coalesce(i.run_day >= public._deployment_stat_zero_floor()
                    AND m.effective_date = i.import_effective_date
                    AND NOT i.sheet_dated
                    AND (m.movement_type <> 'awol_unverified' OR m.expected_return IS NULL), false) AS is_import_dated
      FROM public.guard_movement_reports m
      LEFT JOIN public.roster_import_movements i ON i.movement_id = m.id
      LEFT JOIN public.roster_import_runs ir ON ir.run_id = i.run_id
     WHERE m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
  ), a AS NOT MATERIALIZED (
    -- (A) exact movements. employees.status the movement moves the guard TO is the SQL mirror of statusForMovement() in
    -- lib/movements/status-transitions.ts. Change both.
    SELECT 'movement'::text AS event_source,
           g.id             AS movement_id,
           g.guard_id,
           g.movement_type,
           CASE
             WHEN g.movement_type = 'awol_unverified' AND g.is_import
               THEN coalesce(g.expected_return + 1, g.effective_date)
             WHEN g.movement_type = 'awol_unverified'
               THEN coalesce(g.expected_return + 1,
                             (g.reviewed_at AT TIME ZONE 'Asia/Manila')::date,
                             g.effective_date)
             ELSE g.effective_date
           END              AS stat_day,
           g.prior_status,
           CASE g.movement_type
             WHEN 'request_back_to_duty' THEN NULL
             WHEN 'assignment_order'     THEN 'on_duty'
             WHEN 'on_duty_borrowed'     THEN 'borrowed'
             ELSE g.movement_type
           END              AS target_status,
           g.desirable,
           g.may_reapply,
           g.effective_date,
           g.expected_return,
           g.moved_at
      FROM gm g
     WHERE NOT g.is_import_dated
  ), win AS MATERIALIZED (
    SELECT * FROM public._deployment_stat_import_windows()
  ), sel AS (
    -- the run windows that overlap the requested range (windows are disjoint, so a one-day call picks exactly one)
    SELECT DISTINCT w.run_day, w.window_start
      FROM win w, rng
     WHERE w.window_start <= w.run_day
       AND w.window_start <= rng.t
       AND w.run_day >= rng.f
  ), c_ev AS (
    -- (C) estimated import movements of the selected runs
    SELECT g.id, g.guard_id, g.movement_type, g.prior_status, g.desirable, g.may_reapply,
           g.effective_date, g.expected_return, g.import_run_day, s.window_start,
           (g.import_run_day - s.window_start + 1) AS n_days
      FROM gm g
      JOIN sel s ON s.run_day = g.import_run_day
     WHERE g.is_import_dated
  ), c AS (
    SELECT 'import'::text AS event_source,
           e.id           AS movement_id,
           e.guard_id,
           e.movement_type,
           (e.window_start + k.i)::date AS stat_day,
           e.prior_status,
           e.movement_type AS target_status,
           e.desirable,
           e.may_reapply,
           e.effective_date,
           e.expected_return,
           (10000 / e.n_days) + CASE WHEN k.i < 10000 % e.n_days THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           e.import_run_day,
           'm:' || e.id::text AS event_key
      FROM c_ev e
     CROSS JOIN LATERAL generate_series(0, e.n_days - 1) AS k(i)
      CROSS JOIN rng
     WHERE (e.window_start + k.i) BETWEEN rng.f AND rng.t
  ), r_raw AS (
    -- (D) candidate returns: no-actor audit rows from an out-status back on duty, inside the span of a selected run. A row
    -- inside the spans of two run days belongs to the LATER run day (checked against every run day, not only the selected
    -- ones, so the answer does not depend on the range asked for).
    SELECT DISTINCT ON (au.id)
           au.id AS audit_id, au.employee_id AS guard_id, au.old_status, au.new_status, au.changed_at,
           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.run_day, w.window_start
      FROM public.employees_status_audit au
      JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
      JOIN sel s ON s.run_day = w.run_day
      CROSS JOIN outs o
     WHERE au.changed_by IS NULL
       AND au.old_status = ANY (o.s)
       AND au.new_status IN ('on_duty', 'borrowed')
       AND NOT EXISTS (SELECT 1 FROM win w2
                        WHERE w2.run_day > w.run_day
                          AND au.changed_at BETWEEN w2.span_start AND w2.span_end)
       -- A movement behind the flip must ACCOUNT for it (R1-B2): applied, filed from the status the audit row left, onto the status
       -- it entered (the SQL mirror of statusForMovement(), as in arm A). One that merely sits within two minutes does not: the
       -- stale-leave sweep files its closing assignment order (prior_status on_duty) right after the last chunk, and it must not
       -- make the import's own return disappear.
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports mv
                        WHERE mv.guard_id = au.employee_id
                          AND mv.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                          AND mv.prior_status = au.old_status
                          AND CASE mv.movement_type
                                WHEN 'assignment_order' THEN 'on_duty'
                                WHEN 'on_duty_borrowed' THEN 'borrowed'
                                ELSE mv.movement_type
                              END = au.new_status
                          AND mv.reviewed_at BETWEEN au.changed_at - interval '2 minutes'
                                                 AND au.changed_at + interval '2 minutes')
     ORDER BY au.id, w.run_day DESC
  ), r AS (
    SELECT q.audit_id, q.guard_id, q.old_status, q.new_status, q.run_day, q.window_start,
           -- never before the guard's own (exact) leave inside the window
           least(
             greatest(q.window_start,
                      coalesce((SELECT max(x.stat_day) + 1
                                  FROM a x, outs o
                                 WHERE x.guard_id = q.guard_id
                                   AND x.movement_type = ANY (o.s)
                                   AND x.stat_day BETWEEN q.window_start AND q.run_day),
                               q.window_start)),
             q.run_day) AS from_day
      FROM r_raw q
     WHERE NOT EXISTS (SELECT 1 FROM a x
                        WHERE x.guard_id = q.guard_id
                          AND x.target_status IN ('on_duty', 'borrowed')
                          AND x.prior_status = q.old_status
                          AND x.stat_day BETWEEN q.window_start - 14 AND q.run_day + 14
                          -- the same leave cycle (R1-B4, R2-B2, R2-F1, R3-B1, R4-B1, R4-F1, R4 recheck, R5-B1): no out-movement of the guard lies
                          -- between the exact movement-in and the audit's return, on either side. An earlier exact return belongs to an earlier
                          -- leave, a later one to a later leave. The boundary is EVERY applied out-movement (gm), the ones the import filed too
                          -- (arm A holds only exact movements). Where the data knows it, the order is the order of MOMENTS, on all three ends:
                          --   * the audit's return is a MOMENT: q.changed_at.
                          --   * an out-movement (y) lies before or after a return by the moment IT was applied (y.moved_at), NOT by its
                          --     effective_date (a leave can be back-dated, R4-F1), NOT by reviewed_at (the app re-stamps it on every
                          --     acknowledged <-> flagged move without changing the status, R4-B1) and NOT by the guard's employees_status_audit
                          --     (R4 recheck: a flip into the leave status is not tied to a movement, so two open leaves of one guard both matched
                          --     the first flip, and an acknowledge that was undone and made again kept its obsolete first flip). moved_at (gm) is
                          --     read from the MOVEMENT's own history, public.guard_movement_audit (movement_id = the movement's id), which
                          --     trg_guard_movement_audit writes inside the same transaction as every INSERT and every UPDATE of
                          --     guard_movement_reports (every code path, the app's gm_commit_transition and the import included; a fire-and-forget
                          --     app log such as audit_log is neither complete nor atomic). It is the LATEST entry that left the movement in an
                          --     applied state (acknowledged / flagged / deployed / borrowed, the states gm keeps) from a state that is not
                          --     applied, or that filed it already applied (an INSERT: an admin-filed movement, an import movement):
                          --       * a re-flag (acknowledged <-> flagged) is applied -> applied: it is not an application, the moment stays;
                          --       * an undo (applied -> pending) followed by a new acknowledge: the new entry is the latest, so it wins;
                          --       * needs_review -> acknowledged (a duplicate accepted) is an application.
                          --     (An application is the status change itself: gm_commit_transition flips employees.status in the same
                          --     transaction, so the entry carries the very instant of the flip. An admin-filed movement is inserted applied and
                          --     the status flip follows within the request, milliseconds later.)
                          --     Second tier, an IMPORT-filed movement (public.roster_import_movements has a row for it) with no such entry: it is
                          --     filed already applied, so its moment is its created_at. No entry and not import-filed (a movement older than the
                          --     trigger whose snapshot predates its review, or entries removed) = NO KNOWN moment (moved_at NULL). The entries
                          --     are the movement's, so no other movement of the guard can lend one.
                          --   * the exact movement-in (x) is a MOMENT too since R5-B1: x.moved_at, the very same gm column, so the two ends cannot
                          --     drift. It used to be a DATE, so a leave applied BETWEEN an exact return and the audit's return was no boundary when
                          --     the dates tied or crossed: an exact return acknowledged at 08:00, a new sick leave dated that day applied at 10:00
                          --     and the import returning the guard that day (or the next) are two returns, and counted as one.
                          -- Both moments known (x.moved_at and y.moved_at): y separates x from q when it was applied between them, in whichever
                          -- order the two returns fall: before one of them and not before the other, (y.moved_at <= x.moved_at) <> (y.moved_at
                          -- <= q.changed_at). A tie puts y BEFORE the return it ties with (what a same-day date always did).
                          -- Either moment unknown: the DATES decide, exactly as before R5-B1 - never a separation invented from a missing moment.
                          -- The exact return is then a DATE (x.stat_day), and an out-movement dated its day lies BEFORE it; the audit's return
                          -- stays a moment when y's is known and a date when it is not:
                          --   Forward (the exact return is on or after the audit's day): the out-movement separates when it was applied after
                          --   the return (moved_at > q.changed_at) and is not dated after the exact return day; unknown moment: dated after
                          --   the audit's day and not after the exact return day.
                          --   Mirror (the exact return is before the audit's day): it separates when it is dated after the exact return day and
                          --   was applied at or before the return (moved_at <= q.changed_at); unknown moment: dated after the exact return day
                          --   and not after the audit's day.
                          AND NOT EXISTS (SELECT 1
                                            FROM gm y
                                           CROSS JOIN outs o
                                           WHERE y.guard_id = q.guard_id
                                             AND y.movement_type = ANY (o.s)
                                             AND CASE
                                                   -- both moments known: y was applied between the two returns
                                                   WHEN x.moved_at IS NOT NULL AND y.moved_at IS NOT NULL
                                                     THEN (y.moved_at <= x.moved_at) <> (y.moved_at <= q.changed_at)
                                                   -- the exact movement-in is the earlier end (by its date)
                                                   WHEN x.stat_day < q.audit_day
                                                     THEN y.effective_date > x.stat_day
                                                          AND CASE WHEN y.moved_at IS NOT NULL
                                                                   THEN y.moved_at <= q.changed_at
                                                                   ELSE y.effective_date <= q.audit_day
                                                              END
                                                   -- the exact movement-in is the later end (or on the audit's day)
                                                   ELSE y.effective_date <= x.stat_day
                                                        AND CASE WHEN y.moved_at IS NOT NULL
                                                                 THEN y.moved_at > q.changed_at
                                                                 ELSE y.effective_date > q.audit_day
                                                            END
                                                 END))
  ), d AS (
    SELECT 'import'::text AS event_source,
           NULL::uuid     AS movement_id,
           q.guard_id,
           CASE q.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END AS movement_type,
           (q.from_day + k.i)::date AS stat_day,
           q.old_status   AS prior_status,
           q.new_status   AS target_status,
           NULL::boolean  AS desirable,
           NULL::boolean  AS may_reapply,
           q.run_day      AS effective_date,
           NULL::date     AS expected_return,
           (10000 / (q.run_day - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.run_day - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.run_day      AS import_run_day,
           'r:' || q.audit_id::text AS event_key
      FROM r q
     CROSS JOIN LATERAL generate_series(0, q.run_day - q.from_day) AS k(i)
      CROSS JOIN rng
     WHERE (q.from_day + k.i) BETWEEN rng.f AND rng.t
  )
  SELECT x.event_source, x.movement_id, x.guard_id, x.movement_type, x.stat_day, x.prior_status, x.target_status,
         x.desirable, x.may_reapply, x.effective_date, x.expected_return, x.units, x.estimated, x.import_run_day, x.event_key
  FROM (
    SELECT a.event_source, a.movement_id, a.guard_id, a.movement_type, a.stat_day, a.prior_status, a.target_status,
           a.desirable, a.may_reapply, a.effective_date, a.expected_return,
           10000 AS units, false AS estimated, NULL::date AS import_run_day, 'm:' || a.movement_id::text AS event_key
      FROM a, rng
     WHERE a.stat_day BETWEEN rng.f AND rng.t

    UNION ALL

    -- (B) sheet-dated exits with no movement behind them. exit_movement_id is NOT a reliable link (set on 35 of 39
    -- resignation movements' episodes, and on 12 xls_import episodes that also have a movement), so the de-duplication is
    -- by fact: an applied movement of the same type for the same guard whose effective_date falls inside the episode (a
    -- resignation filed in advance can post-date the close by a few days, hence + 30).
    SELECT 'sheet_exit'::text, NULL::uuid, e.employee_id, e.exit_reason, e.end_date,
           NULL::text, e.exit_reason, NULL::boolean, NULL::boolean, e.end_date, NULL::date,
           10000, false, NULL::date, 'x:' || e.id::text
      FROM public.employee_employment_episodes e, rng
     WHERE e.end_date IS NOT NULL
       AND e.end_date BETWEEN rng.f AND rng.t
       AND e.exit_reason IN ('resigned', 'dismissed', 'backout', 'awol_permanent')
       AND NOT EXISTS (
         SELECT 1 FROM public.guard_movement_reports m
          WHERE m.guard_id = e.employee_id
            AND m.movement_type = e.exit_reason
            AND m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
            AND m.effective_date BETWEEN COALESCE(e.start_date, e.end_date - 120)
                                     AND e.end_date + 30
       )

    UNION ALL
    SELECT c.event_source, c.movement_id, c.guard_id, c.movement_type, c.stat_day, c.prior_status, c.target_status,
           c.desirable, c.may_reapply, c.effective_date, c.expected_return, c.units, c.estimated, c.import_run_day, c.event_key
      FROM c

    UNION ALL
    SELECT d.event_source, d.movement_id, d.guard_id, d.movement_type, d.stat_day, d.prior_status, d.target_status,
           d.desirable, d.may_reapply, d.effective_date, d.expected_return, d.units, d.estimated, d.import_run_day, d.event_key
      FROM d
  ) x
$$;

COMMENT ON FUNCTION public._deployment_stat_event_rows(date, date) IS
  'The statistics event expansion for stat days p_from..p_to (NULL = unbounded). Exact movements and sheet-dated exits carry units = 10000; weekly-import movements still dated by the import (arm C) and import returns to duty (arm D) are spread over the run window (units sum to 10000 per event, estimated = true, import_run_day = the run). event_key identifies the event (m:<movement>, x:<episode>, r:<audit row>) so callers can count events, not rows. The single source of v_deployment_stat_events and deployment_stat_events_for_day(). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_event_rows(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_event_rows(date, date) TO service_role;

-- 4f. compute_deployment_stats(date)
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows          integer;
  -- First statistics day from which a quiet day writes zeros (D1); single source: _deployment_stat_zero_floor().
  c_zero_floor    constant date := public._deployment_stat_zero_floor();
  v_run_day       date;
  v_window_start  date;
  v_awaiting      boolean;
  v_batch_events  integer;
  v_batch_returns integer;
BEGIN
  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  ---------------------------------------------------------------------------
  -- 1. Movement events — counted on the day they HAPPENED (stat_day of
  --    deployment_stat_events_for_day, the day helper over the same expansion
  --    as v_deployment_stat_events: effective_date for applied movements,
  --    expected_return + 1 for awol_unverified, the roster sheet's exit date
  --    for sheet-only exits), and, for what the weekly roster import only
  --    reports as "this changed since last time", SPREAD over the days since
  --    the previous import (estimated; units / 10000 per event, a window sums
  --    to exactly 1). Until 2026-09-04 this block read employees_status_audit
  --    by changed_at — the day the status was TYPED — see the header of
  --    20260904110000_deployment_stats_event_day_key.sql.
  --    From the zero floor (2026-08-13) on a day with no events writes real
  --    zeros: the filing gap before it (27 Jul – 12 Aug 2026) stays "no data",
  --    so before the floor the block is still emitted only when the day has at
  --    least one event. EVERY aggregate is COALESCEd: `value` is NOT NULL, and
  --    an empty (or other-types-only) day must never produce a NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor
     OR EXISTS (SELECT 1 FROM deployment_stat_events_for_day(p_date)) THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, all event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets). `estimated` is the
    --     part of each value that is spread from a weekly import (units / 10000).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source, units, estimated
      FROM deployment_stat_events_for_day(p_date)
    ), c AS (
      SELECT
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned'), 0)                       AS resigned,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'resigned' AND estimated), 0)         AS resigned_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed'), 0)                      AS dismissed,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'dismissed' AND estimated), 0)        AS dismissed_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent'), 0)               AS awol_1st,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_notice_sent' AND estimated), 0) AS awol_1st_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent'), 0)                 AS awol_4th,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'awol_permanent' AND estimated), 0)   AS awol_4th_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended'), 0)                      AS suspension,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'suspended' AND estimated), 0)        AS suspension_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation'), 0)            AS under_inv,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'under_investigation' AND estimated), 0) AS under_inv_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased'), 0)                       AS deceased,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'deceased' AND estimated), 0)         AS deceased_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview'), 0)                   AS bo_interview,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_interview' AND estimated), 0)     AS bo_interview_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt'), 0)                         AS bo_ojt,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND prior_status = 'for_ojt' AND estimated), 0)           AS bo_ojt_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt'), 0)          AS bo_other,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'
                                      AND event_source = 'movement'
                                      AND prior_status IS DISTINCT FROM 'for_interview'
                                      AND prior_status IS DISTINCT FROM 'for_ojt' AND estimated), 0) AS bo_other_e,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout'), 0)                        AS bo_total,
        COALESCE(sum(units) FILTER (WHERE movement_type = 'backout' AND estimated), 0)          AS bo_total_e
      FROM ev
    )
    SELECT p_date, v.metric_key, v.dim, round(v.units / 10000.0, 4), round(v.units_e / 10000.0, 4), 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('resigned',            'total',     c.resigned,     c.resigned_e),
      ('dismissed',           'total',     c.dismissed,    c.dismissed_e),
      ('awol_notice',         '1st',       c.awol_1st,     c.awol_1st_e),
      ('awol_notice',         '4th',       c.awol_4th,     c.awol_4th_e),
      ('suspension',          'total',     c.suspension,   c.suspension_e),
      ('under_investigation', 'total',     c.under_inv,    c.under_inv_e),
      ('deceased',            'total',     c.deceased,     c.deceased_e),
      ('backout',             'interview', c.bo_interview, c.bo_interview_e),
      ('backout',             'ojt',       c.bo_ojt,       c.bo_ojt_e),
      ('backout',             'other',     c.bo_other,     c.bo_other_e),
      ('backout',             'total',     c.bo_total,     c.bo_total_e)
    ) AS v(metric_key, dim, units, units_e);

    -- 1b. movement_in — one dim per status left behind by a movement INTO
    --     duty (an assignment order or borrowing from a status that was not
    --     on duty; an AO for a guard already on duty is a transfer, not a
    --     movement in), plus the weekly import's returns to duty (estimated,
    --     event_source 'import': the guard's status went from an out-status
    --     back to on duty with no movement behind it). A sheet-only exit has
    --     no prior status. 'on duty' = ('on_duty','borrowed'), mirroring
    --     EMPLOYEE_ON_DUTY_COUNTED_STATUSES in lib/employee-statuses.ts.
    --     The ()-grouping set is a total row even on an empty day (= 0).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_in',
           CASE WHEN GROUPING(prior_status) = 1 THEN 'total' ELSE prior_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM deployment_stat_events_for_day(p_date)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND target_status IN ('on_duty', 'borrowed')
      AND prior_status NOT IN ('on_duty', 'borrowed')
      AND prior_status IS NOT NULL
    GROUP BY GROUPING SETS ((prior_status), ());

    -- 1c. movement_out — one dim per status a movement OUT of duty moved the
    --     guard to (the movement type itself); the weekly import's own
    --     movements count here as estimates (event_source 'import').
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    SELECT p_date, 'movement_out',
           CASE WHEN GROUPING(target_status) = 1 THEN 'total' ELSE target_status END,
           round(COALESCE(sum(units), 0) / 10000.0, 4),
           round(COALESCE(sum(units) FILTER (WHERE estimated), 0) / 10000.0, 4),
           'app'
    FROM deployment_stat_events_for_day(p_date)
    WHERE stat_day = p_date
      AND event_source IN ('movement', 'import')
      AND prior_status IN ('on_duty', 'borrowed')
      AND target_status NOT IN ('on_duty', 'borrowed')
      AND target_status IS NOT NULL
    GROUP BY GROUPING SETS ((target_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 1d. Movement-derived dims (PR3) — the desirable/undesirable, may_reapply/
  --     blacklisted and suspension-duration splits, from the movement's own
  --     checkbox / dates, now on the same stat_day as the totals above. Only
  --     answered checkboxes count (NULL = filed before the checkbox existed;
  --     never retro-labelled). Deliberately OUTSIDE the section-1 guard so the
  --     dims never depend on it. They count EXACT rows only (event_source =
  --     'movement'): the weekly import's spread never feeds a split. Each split is emitted (zeros included)
  --     whenever the day has >= 1 answered row; a day with none emits nothing
  --     (absent = no data, not zero).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH r AS (
    SELECT
      count(*) FILTER (WHERE desirable)     AS des,
      count(*) FILTER (WHERE NOT desirable) AS undes
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'resigned'
      AND event_source = 'movement'
      AND desirable IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'resigned', v.dim, v.value, 'app'
  FROM r
  CROSS JOIN LATERAL (VALUES
    ('desirable',   r.des::numeric),
    ('undesirable', r.undes::numeric)
  ) AS v(dim, value)
  WHERE r.des + r.undes > 0;

  -- dismissed may_reapply/blacklisted (unticked = blacklisted).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH d AS (
    SELECT
      count(*) FILTER (WHERE may_reapply)     AS reap,
      count(*) FILTER (WHERE NOT may_reapply) AS blk
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'dismissed'
      AND event_source = 'movement'
      AND may_reapply IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'dismissed', v.dim, v.value, 'app'
  FROM d
  CROSS JOIN LATERAL (VALUES
    ('may_reapply', d.reap::numeric),
    ('blacklisted', d.blk::numeric)
  ) AS v(dim, value)
  WHERE d.reap + d.blk > 0;

  -- suspension duration buckets (inclusive day count).
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  WITH s AS (
    SELECT
      count(*) FILTER (WHERE expected_return - effective_date + 1 <= 5)  AS d5,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 6 AND 10)  AS d10,
      count(*) FILTER (WHERE expected_return - effective_date + 1 BETWEEN 11 AND 15) AS d15,
      count(*) FILTER (WHERE expected_return - effective_date + 1 > 15)  AS d_over
    FROM deployment_stat_events_for_day(p_date)
    WHERE movement_type = 'suspended'
      AND event_source = 'movement'
      AND expected_return IS NOT NULL
      AND stat_day = p_date
  )
  SELECT p_date, 'suspension', v.dim, v.value, 'app'
  FROM s
  CROSS JOIN LATERAL (VALUES
    ('5d',       s.d5::numeric),
    ('10d',      s.d10::numeric),
    ('15d',      s.d15::numeric),
    ('over_15d', s.d_over::numeric)
  ) AS v(dim, value)
  WHERE s.d5 + s.d10 + s.d15 + s.d_over > 0;

  ---------------------------------------------------------------------------
  -- 1e. status_change_unfiled — employees.status changes with NO movement
  --     behind them (no guard_movement_reports row reviewed within two
  --     minutes of the flip): the weekly roster reseed and manual profile
  --     edits. They carry no movement date, so they count on the day they
  --     were RECORDED, as their own metric — never as movement_in/out.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else (the returns are ALSO counted,
  --     as estimates, in movement_in: the two overlap, they do not add up).
  --     From the zero floor on emitted every day (a quiet day writes
  --     total = 0); before it only when the day has >= 1 audit row.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor OR EXISTS (
    SELECT 1 FROM employees_status_audit
    WHERE (changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'status_change_unfiled',
           CASE WHEN GROUPING(a.new_status) = 1 THEN 'total' ELSE a.new_status END,
           count(*), 'app'
    FROM employees_status_audit a
    WHERE (a.changed_at AT TIME ZONE 'Asia/Manila')::date = p_date
      AND a.new_status IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM guard_movement_reports m
        WHERE m.guard_id = a.employee_id
          AND m.reviewed_at BETWEEN a.changed_at - interval '2 minutes'
                                AND a.changed_at + interval '2 minutes'
      )
    GROUP BY GROUPING SETS ((a.new_status), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 2. demand_snapshots — temporary-out mix and lacking relievers.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM demand_snapshots WHERE snapshot_date = p_date) THEN
    -- 2a. temporary_out by status bucket + total.
    --     status_sus_rtb is LEGACY and excluded from every dim incl. total.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH s AS (
      SELECT
        COALESCE(sum(status_trg), 0)        AS trg,
        COALESCE(sum(status_201), 0)        AS s201,
        COALESCE(sum(status_susp), 0)       AS susp,
        COALESCE(sum(status_int), 0)        AS int_,
        COALESCE(sum(status_ojt), 0)        AS ojt,
        COALESCE(sum(status_sl), 0)         AS sl,
        COALESCE(sum(status_el), 0)         AS el,
        COALESCE(sum(status_vl), 0)         AS vl,
        COALESCE(sum(status_rtb), 0)        AS ui,
        COALESCE(sum(status_ptry_mtry), 0)  AS ptry_mtry,
        COALESCE(sum(status_awol), 0)       AS awol,
        COALESCE(sum(status_other), 0)      AS other
      FROM demand_snapshots
      WHERE snapshot_date = p_date
    )
    SELECT p_date, 'temporary_out', v.dim, v.value, 'app'
    FROM s
    CROSS JOIN LATERAL (VALUES
      ('trg',       s.trg::numeric),
      ('201',       s.s201::numeric),
      ('susp',      s.susp::numeric),
      ('int',       s.int_::numeric),
      ('ojt',       s.ojt::numeric),
      ('sl',        s.sl::numeric),
      ('el',        s.el::numeric),
      ('vl',        s.vl::numeric),
      ('ui',        s.ui::numeric),
      ('ptry_mtry', s.ptry_mtry::numeric),
      ('awol',      s.awol::numeric),
      ('other',     s.other::numeric),
      ('total',     (s.trg + s.s201 + s.susp + s.int_ + s.ojt + s.sl + s.el
                     + s.vl + s.ui + s.ptry_mtry + s.awol + s.other)::numeric)
    ) AS v(dim, value);

    -- 2b. lacking_relievers_4_1 / _6_1 per client group + total (fixed 4:1 / 6:1, fractional, 2 dp — sheet
    --     continuity). Sub-detachments spec §5.5: a STAMPED pool counts once, at its main's row and the main's
    --     reporting dimension, on the D5 weekly basis with today's pooled cushion; stamped sub rows are skipped.
    --     LEGACY rows (pool_detachment_id NULL, i.e. every day before 2026-10-12) keep the old numerator EXACTLY —
    --     the nightly rollup rebuilds 120 trailing days (lib/deployment-stats/rollup.ts:47,206) and must not move
    --     pre-launch history. Clamped per pool, then summed.
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH g AS (
      SELECT
        client_group_for_detachment(c.name, d.area, d.city, d.name) AS grp,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_4_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 4
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_4_1,
        CASE WHEN ds.pool_detachment_id IS NULL THEN
               GREATEST(0, COALESCE(ds.req_reliever_6_1, 0) - COALESCE(ds.actual_reliever, 0))
             ELSE
               GREATEST(0, (COALESCE(ds.pool_week_peak_ds, 0) + COALESCE(ds.pool_week_peak_ns, 0) - COALESCE(ds.pool_week_red, 0))::numeric / 6
                           - GREATEST(0, COALESCE(ds.pool_on_duty, 0)
                                         - (COALESCE(ds.pool_reg_ds, 0) + COALESCE(ds.pool_reg_ns, 0) + COALESCE(ds.pool_aug_ds, 0) + COALESCE(ds.pool_aug_ns, 0))))
        END AS short_6_1
      FROM demand_snapshots ds
      JOIN detachments d ON d.id = ds.detachment_id
      LEFT JOIN clients c ON c.id = d.client_id
      WHERE ds.snapshot_date = p_date
        AND (ds.pool_detachment_id IS NULL OR ds.pool_detachment_id = ds.detachment_id)
    ), rolled AS (
      SELECT
        CASE WHEN GROUPING(grp) = 1 THEN 'total' ELSE grp END AS dim,
        sum(short_4_1) AS v41,
        sum(short_6_1) AS v61
      FROM g
      GROUP BY GROUPING SETS ((grp), ())
    )
    -- req_reliever_6_1 is a repeating decimal (headcount / 6), so the sums come
    -- back with a 20-digit tail. Round to the sheet's 2dp so the stored value
    -- and every chart tooltip agree.
    SELECT p_date, m.metric_key, rolled.dim, round(m.value, 2), 'app'
    FROM rolled
    CROSS JOIN LATERAL (VALUES
      ('lacking_relievers_4_1', rolled.v41),
      ('lacking_relievers_6_1', rolled.v61)
    ) AS m(metric_key, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 3. awol_cases — daily STOCK of open cases by notice sequence.
  --    ⚠️ current_notice_sequence is the case's CURRENT sequence, not its
  --    sequence as of p_date (awol_notices, which would carry date_sent, is
  --    empty). Historical days therefore show today's sequence mix; the count
  --    of open cases per day is exact, the by-sequence split is approximate.
  ---------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
  ) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'awol_cases_open_by_seq',
           CASE WHEN GROUPING(current_notice_sequence) = 1
                THEN 'total'
                ELSE COALESCE(current_notice_sequence, 0)::text END,
           count(*), 'app'
    FROM awol_cases
    WHERE (created_at AT TIME ZONE 'Asia/Manila')::date <= p_date
      AND (closed_at IS NULL
           OR (closed_at AT TIME ZONE 'Asia/Manila')::date > p_date)
    GROUP BY GROUPING SETS ((current_notice_sequence), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 4. guard_balance — straight copies of the existing KPI snapshots so the
  --    Statistics page never has to fan out to a second table.
  --    kpi_daily_snapshots.value is nullable and IS null on some early days
  --    (e.g. idof_deployed on 2026-04-11); a null would violate the stats
  --    table's NOT NULL, so those days are simply absent from the series.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'guard_balance',
         CASE k.kpi_key
           WHEN 'active_workforce_count' THEN 'active_workforce'
           WHEN 'idof_deployed_total'    THEN 'idof_deployed'
           WHEN 'idof_authorized_total'  THEN 'idof_authorized'
         END,
         k.value, 'app'
  FROM kpi_daily_snapshots k
  WHERE k.day = p_date
    AND k.value IS NOT NULL
    AND k.kpi_key IN ('active_workforce_count', 'idof_deployed_total',
                      'idof_authorized_total');

  ---------------------------------------------------------------------------
  -- 5. beyond_12h — TWO independent partitions of the same day's extensions:
  --    relief proxy (client_request | hazard) and hour bucket (le4h | gt4h).
  --    Do not add dims across the two partitions; 'total' is the day's count.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM duty_extensions WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH e AS (
      SELECT relief_arrived, extension_hours
      FROM duty_extensions
      WHERE work_date = p_date
    ), c AS (
      SELECT
        count(*) FILTER (WHERE relief_arrived IS TRUE)      AS client_request,
        count(*) FILTER (WHERE relief_arrived IS NOT TRUE)  AS hazard,
        count(*) FILTER (WHERE extension_hours <= 4)        AS le4h,
        count(*) FILTER (WHERE extension_hours > 4)         AS gt4h,
        count(*)                                            AS total
      FROM e
    )
    SELECT p_date, 'beyond_12h', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('client_request', c.client_request::numeric),
      ('hazard',         c.hazard::numeric),
      ('le4h',           c.le4h::numeric),
      ('gt4h',           c.gt4h::numeric),
      ('total',          c.total::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 6. unmanned_post — ⚠️ unmanned_post_reviews rows are LAZY (they exist only
  --    where a review was filed), so these are FILED REVIEWS, an undercount of
  --    true unmanned posts. Labelled as such on the page.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM unmanned_post_reviews WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    WITH c AS (
      SELECT
        count(*) FILTER (WHERE COALESCE(actual_count, 0) = 0) AS total_post,
        count(*) FILTER (WHERE actual_count > 0
                           AND actual_count < expected_count) AS partial,
        count(*)                                              AS filed
      FROM unmanned_post_reviews
      WHERE work_date = p_date
    )
    SELECT p_date, 'unmanned_post', v.dim, v.value, 'app'
    FROM c
    CROSS JOIN LATERAL (VALUES
      ('total_post', c.total_post::numeric),
      ('partial',    c.partial::numeric),
      ('filed',      c.filed::numeric)
    ) AS v(dim, value);
  END IF;

  ---------------------------------------------------------------------------
  -- 7. biometric_violation — dims by violation_type. ⚠️ one import only.
  --    Guarded: an empty GROUPING SETS still yields the ()-row, which would
  --    write a phantom total=0 on every day the pipeline never covered.
  ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM biometric_violations WHERE work_date = p_date) THEN
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
    SELECT p_date, 'biometric_violation',
           CASE WHEN GROUPING(violation_type) = 1
                THEN 'total' ELSE violation_type END,
           count(*), 'app'
    FROM biometric_violations
    WHERE work_date = p_date
      AND violation_type IS NOT NULL
    GROUP BY GROUPING SETS ((violation_type), ());
  END IF;

  ---------------------------------------------------------------------------
  -- 8. warning — employee_offenses kind='warning'. Currently always 0 rows;
  --    kept so the metric starts populating the day warnings get recorded.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'warning', 'total', count(*), 'app'
  FROM employee_offenses
  WHERE date_reported = p_date
    AND kind = 'warning'
  HAVING count(*) > 0;

  ---------------------------------------------------------------------------
  -- 9. accessibility_filed — app-era proxy for the sheet's A–F categories
  --    (no A–F vocabulary exists app-side; travel time is free text).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'accessibility_filed', '', count(*), 'app'
  FROM accessibility_reports
  WHERE (submitted_at AT TIME ZONE 'Asia/Manila')::date = p_date
  HAVING count(*) > 0 OR p_date >= c_zero_floor;

  ---------------------------------------------------------------------------
  -- 10. gds_without_dayoff_4_1 — see compute_gds_without_dayoff (bounded
  --     streaks, deliberate lower bound since 20260817170000).
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, source)
  SELECT p_date, 'gds_without_dayoff_4_1', '',
         compute_gds_without_dayoff(p_date), 'app'
  WHERE EXISTS (
    SELECT 1 FROM v_dtr_consecutive_streaks WHERE work_date = p_date
  );

  ---------------------------------------------------------------------------
  -- 11. deployment_stat_import_state — the "awaiting next import" marker of the
  --     day, written in the SAME call as the day's numbers so the two commit
  --     together (an import not rolled up yet, a half-finished rollup or a
  --     failed cron all keep reading "awaiting"). For every day from the zero
  --     floor on:
  --       * no run day on or after p_date at compute time  -> awaiting = true
  --       * otherwise the covering run day (the first run day >= p_date), its
  --         window start and its batch sizes: the import movements it spread
  --         (arm C) and the returns it spread (arm D), counted as events;
  --       * a day before the very first import window (the first window starts
  --         at most 6 days before its run day) is covered by no import and
  --         never will be: awaiting = false, run_day NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor THEN
    SELECT w.run_day, w.window_start
      INTO v_run_day, v_window_start
      FROM (SELECT DISTINCT iw.run_day, iw.window_start
              FROM _deployment_stat_import_windows() iw) w
     WHERE w.run_day >= p_date
     ORDER BY w.run_day
     LIMIT 1;
    v_awaiting := NOT FOUND;

    IF NOT v_awaiting AND p_date >= v_window_start THEN
      SELECT count(DISTINCT e.event_key) FILTER (WHERE e.movement_id IS NOT NULL),
             count(DISTINCT e.event_key) FILTER (WHERE e.movement_id IS NULL)
        INTO v_batch_events, v_batch_returns
        FROM _deployment_stat_event_rows(v_window_start, v_run_day) e
       WHERE e.import_run_day = v_run_day;
    ELSE
      v_run_day := NULL;
      v_window_start := NULL;
    END IF;

    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, batch_events, batch_returns, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_batch_events, v_batch_returns, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting      = EXCLUDED.awaiting,
          run_day       = EXCLUDED.run_day,
          window_start  = EXCLUDED.window_start,
          batch_events  = EXCLUDED.batch_events,
          batch_returns = EXCLUDED.batch_returns,
          computed_at   = EXCLUDED.computed_at;
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import only reports as "changed since last time" (its movements and its returns to duty) is SPREAD over the days since the previous import in exact units of 1/10000 and recorded in `estimated`. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded (the returns among them are also counted, as estimates, in movement_in: the two overlap). Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row. Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- 4g. the column comments migration A re-worded
COMMENT ON COLUMN public.roster_import_runs.finished_at IS 'NULL while the run is open; set by finish_roster_import_run(), or by the next begin_roster_import_run() for a run left open more than 6 hours (closed as failed, R2-F3; backfill: last movement created_at + 60 min). A run with no finished_at is not a statistics window boundary yet (R2-F3).';
COMMENT ON COLUMN public.roster_import_runs.ok IS 'FALSE when the import tooling reported that the run raised (finish_roster_import_run(run_id, false)); the row stays for audit. A failed run is NOT a coverage-window boundary and does not make any day "covered": what it already filed (chunks commit one by one) and the returns inside its span are counted by the next successful run, spread over the whole gap since the last successful run (R1-B1). TRUE for every other run, including backfilled ones. A run still open (finished_at NULL, outcome unknown) is not a boundary either until it is finished ok (R2-F3); one left open for more than 6 hours is closed as failed (ok = false) by the next begin_roster_import_run().';
COMMENT ON COLUMN public.roster_import_movements.run_id IS 'The roster_import_runs row whose [started_at, finished_at] contained the movement created_at; NULL when no run covered it (the runner never called begin) or the run row was deleted.';
COMMENT ON COLUMN public.deployment_stat_import_state.batch_events IS 'Status-change movements the covering run filed (its spread batch size); NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.batch_returns IS 'Returns to duty the covering run recorded (its spread batch size); NULL while awaiting.';

-- 4h. _reseed_employees_run(jsonb, boolean)
CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_direct    int := 0;
  v_prev      int := 0;
  v_name      int := 0;
  v_inserted  int := 0;
  v_changes   jsonb := '{}'::jsonb;
  v_status_tr jsonb := '[]'::jsonb;
  v_samp_stat jsonb := '[]'::jsonb;
  v_samp_det  jsonb := '[]'::jsonb;
  v_code_supp int := 0;
  v_samp_code jsonb := '[]'::jsonb;
  v_samp_exit jsonb := '[]'::jsonb;
  v_exit_ins  int := 0;
  v_post      jsonb := null;
  v_terminal  text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  -- prior-code marker bookkeeping (see header)
  v_marker_ins int := 0;
  v_resyncs    int := 0;
  v_lost       int := 0;
  -- movement filing (2026-08-12 root-cause fix — see header)
  v_system_actor uuid   := '00000000-0000-0000-0000-0000000005a5';
  v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_out_statuses text[] := ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_would   int   := 0;
  v_mv_filed   int   := 0;
  v_mv_no_det  int   := 0;
  v_mv_dup     int   := 0;
  v_samp_mv    jsonb := '[]'::jsonb;
  -- AWOL-date dating (20261103140100): the AWOL out-statuses whose movement may be dated by the
  -- sheet's AWOL Date, and the counters for how many were (would be) filed that way.
  v_awol_statuses text[] := ARRAY['awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_awol_would int := 0;
  v_mv_awol_dated int := 0;
BEGIN
  CREATE TEMP TABLE _roster_in (
    row_id              serial PRIMARY KEY,
    name                text,
    guard_code          text,
    prev_codes          text[] NOT NULL DEFAULT '{}',
    status              text,
    birth_date          date,
    height_feet         int,
    height_inches       int,
    gender              text,
    civil_status        text,
    religion            text,
    educational_attainment text,
    contact_number      text,
    email               text,
    street              text,
    city                text,
    date_hired          date,
    sss_number          text,
    bir_tin             text,
    philhealth_prn      text,
    atm_number          text,
    net_worth           numeric,
    detachment_id       uuid,
    date_resigned       date,
    date_dismissed      date,
    date_backed_out     date,
    awol_date           date,
    matched_employee_id uuid,
    match_via           text,
    -- The employee's previous_guard_codes as they stood BEFORE this run, the
    -- code the prev_code branch is about to rename away, and (apply only) the
    -- id of the employee this row INSERTed. All three feed the marker set.
    prev_before          text[] NOT NULL DEFAULT '{}',
    superseded_code      text,
    inserted_employee_id uuid
  ) ON COMMIT DROP;

  -- One row per (employee, code) that must end this run visible in the array.
  CREATE TEMP TABLE _prior_code_desired (
    employee_id uuid,
    row_id      int,
    code        text
  ) ON COMMIT DROP;

  -- One row per guard whose sheet status moves them ONTO an out-guard status
  -- (movement filing, see header). Populated BEFORE the apply UPDATEs so
  -- old_status/old_det are the real pre-run values.
  CREATE TEMP TABLE _movement_targets (
    employee_id uuid PRIMARY KEY,
    new_status  text NOT NULL,
    old_status  text,
    old_det     uuid,
    new_det     uuid,
    -- the movement's effective_date: the sheet's AWOL Date when it is trustworthy
    -- (dated = true, AWOL out-statuses only), else the run date. Decided ONCE here, before the
    -- apply UPDATEs, so dry run, apply and the same-day duplicate check all use the same date.
    eff_date    date NOT NULL,
    dated       boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;

  INSERT INTO _roster_in (
    name, guard_code, prev_codes, status, birth_date, height_feet, height_inches,
    gender, civil_status, religion, educational_attainment, contact_number, email,
    street, city, date_hired, sss_number, bir_tin, philhealth_prn, atm_number,
    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date
  )
  SELECT
    NULLIF(r->>'name',''),
    NULLIF(r->>'guard_code',''),
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(r->'prev_codes')), '{}')::text[],
    NULLIF(r->>'status',''),
    NULLIF(r->>'birth_date','')::date,
    NULLIF(r->>'height_feet','')::int,
    NULLIF(r->>'height_inches','')::int,
    NULLIF(r->>'gender',''),
    NULLIF(r->>'civil_status',''),
    NULLIF(r->>'religion',''),
    NULLIF(r->>'educational_attainment',''),
    NULLIF(r->>'contact_number',''),
    NULLIF(r->>'email',''),
    NULLIF(r->>'street',''),
    NULLIF(r->>'city',''),
    NULLIF(r->>'date_hired','')::date,
    NULLIF(r->>'sss_number',''),
    NULLIF(r->>'bir_tin',''),
    NULLIF(r->>'philhealth_prn',''),
    NULLIF(r->>'atm_number',''),
    NULLIF(r->>'net_worth','')::numeric,
    NULLIF(r->>'detachment_id','')::uuid,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date
  FROM jsonb_array_elements(payload) r;

  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
    WHERE i2.matched_employee_id IS NULL
      AND i2.guard_code IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    ORDER BY i2.row_id, e.guard_code DESC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
    WHERE i2.matched_employee_id IS NULL
      AND i2.name IS NOT NULL
      AND (
        i2.guard_code IS NULL
        OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
      )
    ORDER BY i2.row_id, e.created_at ASC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  -- ── prior-code markers: snapshot ──────────────────────────────────────────
  -- Must run BEFORE the apply block, which mutates both of the things captured
  -- here (previous_guard_codes on every branch, guard_code on prev_code).
  UPDATE _roster_in i SET
    prev_before     = COALESCE(e.previous_guard_codes, '{}'),
    superseded_code = CASE WHEN i.match_via = 'prev_code'
                            AND e.guard_code IS NOT NULL
                            AND e.guard_code <> i.guard_code
                           THEN e.guard_code END
  FROM public.employees e
  WHERE e.id = i.matched_employee_id;

  -- Desired set, matched rows: pre-run array ∪ sheet prev_codes ∪ the
  -- superseded code, minus the code the employee will END the run with, minus
  -- codes that already have a backing closed episode (same guard as
  -- 20260728010600). Note the final-code test mirrors the apply UPDATEs: the
  -- prev_code branch ends on i.guard_code, every other branch keeps e.guard_code
  -- (name-matched rows deliberately do NOT adopt the sheet code — invariant #16).
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT i.matched_employee_id, i.row_id, c.code
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  CROSS JOIN LATERAL unnest(
    i.prev_before
    || COALESCE(i.prev_codes, '{}'::text[])
    || CASE WHEN i.superseded_code IS NOT NULL THEN ARRAY[i.superseded_code] ELSE '{}'::text[] END
  ) AS c(code)
  WHERE c.code IS NOT NULL AND c.code <> ''
    AND c.code <> CASE WHEN i.match_via = 'prev_code' THEN i.guard_code
                       ELSE COALESCE(e.guard_code, '') END
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = i.matched_employee_id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL);

  -- Desired set, rows about to be INSERTed: the employee id is unknown until
  -- apply (resolved below), and a brand-new employee has no closed episodes, so
  -- every non-empty prev_code needs a marker. Without one, _episode_open_on_insert
  -- wipes the array inside the INSERT itself.
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT NULL::uuid, i.row_id, c.code
  FROM _roster_in i
  CROSS JOIN LATERAL unnest(COALESCE(i.prev_codes, '{}'::text[])) AS c(code)
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND c.code IS NOT NULL AND c.code <> ''
    AND c.code IS DISTINCT FROM i.guard_code;

  -- Prospective count; replaced with the real ROW_COUNT on apply.
  SELECT count(*) INTO v_marker_ins
  FROM (
    SELECT DISTINCT COALESCE(employee_id::text, 'row:' || row_id) AS k, code
    FROM _prior_code_desired
  ) m;

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'gender',           count(*) FILTER (WHERE i.gender IS NOT NULL AND i.gender IS DISTINCT FROM e.gender),
    'civil_status',     count(*) FILTER (WHERE i.civil_status IS NOT NULL AND i.civil_status IS DISTINCT FROM e.civil_status),
    'religion',         count(*) FILTER (WHERE i.religion IS NOT NULL AND i.religion IS DISTINCT FROM e.religion),
    'birth_date',       count(*) FILTER (WHERE i.birth_date IS NOT NULL AND i.birth_date IS DISTINCT FROM e.birth_date),
    'educational_attainment', count(*) FILTER (WHERE i.educational_attainment IS NOT NULL AND i.educational_attainment IS DISTINCT FROM e.educational_attainment),
    'contact_number',   count(*) FILTER (WHERE i.contact_number IS NOT NULL AND i.contact_number IS DISTINCT FROM e.contact_number),
    'email',            count(*) FILTER (WHERE i.email IS NOT NULL AND i.email IS DISTINCT FROM e.email),
    'sss_number',       count(*) FILTER (WHERE i.sss_number IS NOT NULL AND i.sss_number IS DISTINCT FROM e.sss_number),
    'bir_tin',          count(*) FILTER (WHERE i.bir_tin IS NOT NULL AND i.bir_tin IS DISTINCT FROM e.bir_tin),
    'philhealth_prn',   count(*) FILTER (WHERE i.philhealth_prn IS NOT NULL AND i.philhealth_prn IS DISTINCT FROM e.philhealth_prn),
    'atm_number',       count(*) FILTER (WHERE i.atm_number IS NOT NULL AND i.atm_number IS DISTINCT FROM e.atm_number),
    'net_worth',        count(*) FILTER (WHERE i.net_worth IS NOT NULL AND i.net_worth IS DISTINCT FROM e.net_worth),
    'start_date',       count(*) FILTER (WHERE i.date_hired IS NOT NULL AND i.date_hired IS DISTINCT FROM e.start_date),
    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'n')::int DESC), '[]'::jsonb)
  INTO v_status_tr
  FROM (
    SELECT jsonb_build_object('from', e.status, 'to', i.status, 'n', count(*)) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
    LIMIT 40
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_det
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', od.name, 'new', nd.name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    LEFT JOIN public.detachments od ON od.id = e.detachment_id
    LEFT JOIN public.detachments nd ON nd.id = i.detachment_id
    WHERE i.detachment_id IS NOT NULL
      AND e.detachment_id IS NOT NULL
      AND i.detachment_id <> e.detachment_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_exit
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'status', COALESCE(i.status, e.status),
                              'old', e.end_date, 'new', x.d,
                              'days_off', CASE WHEN e.end_date IS NOT NULL
                                               THEN x.d - e.end_date END) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    CROSS JOIN LATERAL (
      SELECT public._reseed_exit_date(
               COALESCE(i.status, e.status),
               COALESCE(i.date_hired, e.start_date),
               i.date_resigned, i.date_dismissed, i.date_backed_out, i.awol_date) AS d
    ) x
    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
    ORDER BY (CASE WHEN e.end_date IS NULL THEN 0 ELSE abs(x.d - e.end_date) END) DESC,
             e.guard_code
    LIMIT 25
  ) s;

  -- Movement filing targets: sheet moves a MATCHED guard onto one of the 13
  -- out-guard tracker statuses (IS DISTINCT FROM → real change only, so the
  -- pre-existing orphan stock is untouched). Runs in the report section, i.e.
  -- before IF p_apply, so e.status/e.detachment_id are pre-apply values —
  -- both for the prior_* snapshot and for the dry-run would_file count.
  -- AWOL out-statuses: the effective_date is the sheet's AWOL Date when
  -- _reseed_trusted_awol_date() accepts it. Its inputs are the PRE-apply snapshots: the PHT date of
  -- the guard's latest status change (employees_status_audit — the apply below writes a new row at
  -- now(), which would wrongly reject every date) and the guard's employment start (post-apply
  -- start_date, and the open episode, whichever is later).
  INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
  SELECT i.matched_employee_id, i.status, e.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id),
         COALESCE(x.d, v_run_date), x.d IS NOT NULL
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  LEFT JOIN LATERAL (
    SELECT public._reseed_trusted_awol_date(
             i.awol_date, v_run_date,
             (SELECT (max(a.changed_at) AT TIME ZONE 'Asia/Manila')::date
                FROM public.employees_status_audit a WHERE a.employee_id = e.id),
             GREATEST(COALESCE(i.date_hired, e.start_date),
                      (SELECT max(ep.start_date) FROM public.employee_employment_episodes ep
                        WHERE ep.employee_id = e.id AND ep.end_date IS NULL
                          AND ep.source <> 'legacy_array'))) AS d
    WHERE i.status = ANY(v_awol_statuses)
  ) x ON true
  WHERE i.status IS NOT NULL
    AND i.status IS DISTINCT FROM e.status
    AND i.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL),
    count(*) FILTER (WHERE t.new_det IS NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NOT NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL AND t.dated)
  INTO v_mv_would, v_mv_no_det, v_mv_dup, v_mv_awol_would
  FROM _movement_targets t
  LEFT JOIN LATERAL (
    SELECT r.id FROM public.guard_movement_reports r
    WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
    LIMIT 1
  ) d ON true;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_mv
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', t.new_status, 'from', t.old_status,
                              'effective_date', t.eff_date, 'dated', t.dated) AS x
    FROM _movement_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT count(*) INTO v_exit_ins
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                                 i.date_resigned, i.date_dismissed,
                                 i.date_backed_out, i.awol_date) IS NOT NULL;

  SELECT count(*) INTO v_code_supp
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
    AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_code
  FROM (
    SELECT jsonb_build_object('db_code', e.guard_code, 'sheet_code', i.guard_code,
                              'name', e.full_name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
      AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code
    ORDER BY e.guard_code
    LIMIT 200
  ) s;

  IF p_apply THEN
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

    UPDATE public.employees e SET
      guard_code              = i.guard_code,
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(
          COALESCE(e.previous_guard_codes, '{}'::text[])
          || COALESCE(i.prev_codes, '{}'::text[])
          || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
                  THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
        ) c
        WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';

    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
      i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
      i.educational_attainment, i.contact_number, i.email,
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                               i.date_resigned, i.date_dismissed,
                               i.date_backed_out, i.awol_date),
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)
           OR (i.guard_code IS NULL AND i.name IS NOT NULL
               AND lower(trim(e.full_name)) = lower(trim(i.name))));

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
    UPDATE _roster_in i SET inserted_employee_id = sub.eid
    FROM (
      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
      FROM _roster_in i2
      JOIN public.employees e
        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)
        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL
            AND lower(trim(e.full_name)) = lower(trim(i2.name)))
      WHERE i2.matched_employee_id IS NULL
        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)
      ORDER BY i2.row_id, e.created_at DESC
    ) sub
    WHERE i.row_id = sub.row_id;

    UPDATE _prior_code_desired d SET employee_id = i.inserted_employee_id
    FROM _roster_in i
    WHERE d.employee_id IS NULL
      AND d.row_id = i.row_id
      AND i.inserted_employee_id IS NOT NULL;

    -- Movement filing (root-cause fix, see header). Insert-branch guards —
    -- brand-new employees created this run with an out-guard status — join the
    -- target set now that their ids exist; prior_status NULL (no prior state).
    -- Same dating rule; a brand-new employee has no status history, and starts on the sheet's hire date.
    INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
    SELECT i.inserted_employee_id, i.status, NULL, NULL, i.detachment_id,
           COALESCE(x.d, v_run_date), x.d IS NOT NULL
    FROM _roster_in i
    LEFT JOIN LATERAL (
      SELECT public._reseed_trusted_awol_date(i.awol_date, v_run_date, NULL, i.date_hired) AS d
      WHERE i.status = ANY(v_awol_statuses)
    ) x ON true
    WHERE i.inserted_employee_id IS NOT NULL
      AND i.matched_employee_id IS NULL
      AND i.status IS NOT NULL
      AND i.status = ANY(v_out_statuses)
    ON CONFLICT (employee_id) DO NOTHING;

    -- File the movements. Runs AFTER the employees UPDATE branches, so the
    -- status is already applied and applied_to_status = true is truthful.
    -- detachment_id is NOT NULL on guard_movement_reports → no-detachment
    -- targets are skipped (counted in skipped_no_detachment). Same-day rerun
    -- idempotency via the NOT EXISTS duplicate check; across days a rerun is
    -- naturally a no-op (status no longer distinct → never a target).
    -- expected_return stays NULL even for REQUIRES_END types: the sheet
    -- carries no dates and inventing one would be fabrication (see header).
    -- effective_date = t.eff_date (sheet AWOL Date when trusted, else the run date); the notes keep
    -- the "Auto-filed by roster reseed" prefix (the import-provenance trigger keys on it).
    -- Counted through RETURNING so awol_dated is exactly the rows that went in.
    WITH ins AS (
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes
      )
      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,
             v_system_actor, 'acknowledged', v_system_actor, now(), true,
             t.old_status, t.old_det,
             'Auto-filed by roster reseed — sheet moved status '
               || COALESCE(t.old_status, '(new employee)') || ' → ' || t.new_status
               || CASE WHEN t.dated
                       THEN '; effective date = sheet AWOL Date'
                       ELSE '; sheet carries no dates, effective date = reseed run date' END
      FROM _movement_targets t
      WHERE t.new_det IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.guard_movement_reports r
          WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
        )
      RETURNING guard_id
    )
    SELECT count(*), count(*) FILTER (WHERE d.dated)
      INTO v_mv_filed, v_mv_awol_dated
      FROM ins JOIN _movement_targets d ON d.employee_id = ins.guard_id;

    -- Same shape as the ~1,000 markers that already exist (spec §1.3): dateless,
    -- source 'legacy_array', exit_reason 'unknown_legacy'. The sync trigger fires
    -- on this INSERT and DERIVES the arrays — the markers are the fix, so the
    -- RPC's own array writes above are left exactly as they were.
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
    -- The NULL dates are cast explicitly: under SELECT DISTINCT an untyped NULL
    -- resolves to text before the INSERT can coerce it to date, and the
    -- statement fails. (20260728010600 got away with bare NULLs — no DISTINCT.)
    SELECT DISTINCT d.employee_id, d.code, NULL::date, NULL::date, 'unknown_legacy', 'legacy_array',
           'prior-code marker minted by _reseed_employees_run — the roster reseed '
           || 'put this code in employees.previous_guard_codes, which is DERIVED '
           || 'from episodes; with no marker the sync trigger recomputes it away'
      FROM _prior_code_desired d
     WHERE d.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = d.employee_id
            AND ep.guard_code = d.code
            AND ep.exit_reason IS NOT NULL)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_marker_ins = ROW_COUNT;

    -- ── prior-code markers: reverse-direction resync ────────────────────────
    -- The other way the two can disagree: episodes carry a code the stored array
    -- does not. Harmless-looking, but the code is invisible to guard-code search
    -- and to sheet/vendor matching (invariant #16) until something happens to
    -- touch that employee's episodes. Normally zero rows — the IS DISTINCT FROM
    -- makes this a no-op — it exists so a run never LEAVES a row it touched
    -- drifted in either direction. Recomputing strictly from episodes is safe
    -- because every desired code was just given a marker; the assert below
    -- aborts the chunk if that were ever untrue.
    UPDATE public.employees e
       SET previous_guard_codes = d.derived
      FROM (
        SELECT t.eid,
               COALESCE((
                 SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
                 FROM public.employee_employment_episodes ep
                 WHERE ep.employee_id = t.eid
                   AND ep.guard_code IS NOT NULL
                   AND ep.exit_reason IS NOT NULL
                   AND ep.guard_code <> COALESCE(x.guard_code, '')
               ), '{}') AS derived
        FROM (
          SELECT DISTINCT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS eid
          FROM _roster_in i
          WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
        ) t
        JOIN public.employees x ON x.id = t.eid
      ) d
     WHERE e.id = d.eid
       AND COALESCE(e.previous_guard_codes, '{}') IS DISTINCT FROM d.derived;
    GET DIAGNOSTICS v_resyncs = ROW_COUNT;

    -- ── prior-code markers: DATA SAFETY assert ──────────────────────────────
    -- Every code this run meant to preserve must now be visible in the array.
    -- Self-relative — the desired set is built per-employee from that employee's
    -- own pre-run state — so pre-existing drift elsewhere cannot false-positive
    -- it. Raising aborts the whole chunk rather than letting codes disappear
    -- silently, which is exactly how this class hid for months.
    SELECT count(*) INTO v_lost
      FROM (SELECT DISTINCT employee_id, code FROM _prior_code_desired
             WHERE employee_id IS NOT NULL) d
      JOIN public.employees e ON e.id = d.employee_id
     WHERE d.code <> COALESCE(e.guard_code, '')
       AND NOT (d.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
    IF v_lost <> 0 THEN
      RAISE EXCEPTION 'DATA SAFETY: % prior code(s) lost during reseed apply', v_lost;
    END IF;

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL),
      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array'),
      -- Global drift, both directions. Both read 0 today; either going non-zero
      -- means a path is still writing the array without a marker (or writing the
      -- array behind the trigger's back). Same predicates as v_prior_code_orphans.
      'prior_code_orphans', (
        SELECT COUNT(*) FROM public.employees e2
        CROSS JOIN LATERAL unnest(COALESCE(e2.previous_guard_codes, '{}')) AS c(code)
        WHERE c.code IS NOT NULL AND c.code <> ''
          AND c.code <> COALESCE(e2.guard_code, '')
          AND NOT EXISTS (
            SELECT 1 FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e2.id AND ep.guard_code = c.code
              AND ep.exit_reason IS NOT NULL)),
      'prior_code_underived', (
        SELECT COUNT(*) FROM (
          SELECT DISTINCT ep.employee_id, ep.guard_code
          FROM public.employee_employment_episodes ep
          JOIN public.employees e3 ON e3.id = ep.employee_id
          WHERE ep.guard_code IS NOT NULL AND ep.exit_reason IS NOT NULL
            AND ep.guard_code <> COALESCE(e3.guard_code, '')
            AND NOT (ep.guard_code = ANY(COALESCE(e3.previous_guard_codes, '{}')))) z)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'match', jsonb_build_object('direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted),
    'changes', v_changes,
    'exit_date_on_insert', v_exit_ins,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    -- Prospective on dry-run, actual on apply. Additive keys — existing runner
    -- and report scripts read the result with .get() and are unaffected.
    'prior_code_markers', v_marker_ins,
    'prior_code_resyncs', v_resyncs,
    -- movements block: would_file is prospective (matched rows, computed pre-
    -- apply); filed is the actual apply-path row count (includes insert-branch
    -- guards). Additive keys — runners read with .get().
    'movements', jsonb_build_object(
      'would_file', v_mv_would,
      'filed', v_mv_filed,
      'would_awol_date', v_mv_awol_would,
      'awol_dated', v_mv_awol_dated,
      'skipped_no_detachment', v_mv_no_det,
      'skipped_duplicate', v_mv_dup),
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv),
    'post', v_post
  );
END;
$function$;

-- Re-assert the exact ACL ({postgres=X/postgres,service_role=X/postgres}): service_role only.
REVOKE EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;

-- 4i. v_overdue_movements: from the snapshot taken before migration A (HEADER), or, only with use_fallback, the 20260610160000 text
-- (the last migration that wrote it before A; correct only if nothing changed the view in between). CREATE OR REPLACE keeps the owner, the
-- grants and the column list (A changed only the WHERE clause); security_invoker is re-asserted right after.
DO $view$
DECLARE
  v_snap     text;
  v_fallback boolean;
  v_def      text;
  v_given    boolean;
BEGIN
  SELECT viewdef, use_fallback INTO v_snap, v_fallback FROM _rb_options;
  v_given := v_snap IS NOT NULL AND btrim(v_snap) <> '' AND position('PASTE_VIEWDEF_SNAPSHOT_HERE' IN v_snap) = 0;
  IF v_given THEN
    v_def := v_snap;
  ELSIF v_fallback THEN
    RAISE NOTICE 'stats_import_returns_rollback: no view snapshot given, using the documented FALLBACK (the 20260610160000 definition)';
    v_def := $fallback$
SELECT id,
    submitted_by,
    guard_id,
    detachment_id,
    movement_type,
    effective_date,
    expected_return,
    notes,
    photo_urls,
    review_status,
    reviewer_id,
    reviewed_at,
    reviewer_notes,
    applied_to_status,
    created_at,
    updated_at,
    ao_report_time,
    ao_shift,
    ao_sounded_off,
    ao_sounded_off_at,
    ao_sic_id,
    ao_control_no,
    shift,
    ui_deviation,
    ui_recommended_return_date,
    susp_deviation,
    susp_return_after,
    sl_time_texted_supv,
    sl_time_called_supv,
    sl_called_by,
    sl_answered_by,
    sl_called_at,
    sl_sakit,
    sl_planned_medicine,
    sl_used_medicine,
    sl_count_3mo,
    sl_duty_count_before_leave,
    sl_kailangan,
    sl_evidence,
    el_time_texted_supv,
    el_time_called_supv,
    el_called_by,
    el_answered_by,
    el_called_at,
    el_emergency,
    el_planned_medicine,
    el_used_medicine,
    el_count_3mo,
    el_duty_count_before_leave,
    el_kailangan,
    el_evidence,
    vl_location_during_leave,
    vl_proof_ticket_url,
    tl_course_type,
    tl_training_school,
    pl_marriage_cert_url,
    ml_birth_cert_url,
    borrowed_to_detachment_id,
    rbtd_leave_type,
    rbtd_duty_count_before_leave,
    rbtd_sl_el_count_30d,
    rbtd_leave_start,
    rbtd_leave_end,
    rbtd_leave_reason,
    rbtd_time_texted_supv,
    rbtd_time_called_supv,
    rbtd_third_day_update_count,
    rbtd_proof_presented,
    rbtd_violation,
    rbtd_recommendation,
    recalled_guard_data,
    extended_guard_data,
    source_leave_application_id,
    duplicate_of,
    tl_attachment_url,
    el_attachment_url,
    sl_attachment_url,
    ui_explanation_url,
    ui_ias_url,
    ui_others_url,
    awol_attachment_url,
    rbtd_attachment_url,
    edited_by
FROM guard_movement_reports m
WHERE review_status = 'acknowledged'
  AND expected_return IS NOT NULL
  AND expected_return < (now() AT TIME ZONE 'Asia/Manila')::date
  AND movement_type = ANY (ARRAY[
        'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
        'on_paternity_leave', 'on_maternity_leave',
        'on_201_completion_leave', 'on_training_leave',
        'on_educational_leave', 'under_investigation'
      ]::text[])
  AND NOT EXISTS (
    SELECT 1
    FROM guard_movement_reports r
    WHERE r.guard_id = m.guard_id
      AND r.created_at > m.created_at
      AND (
        -- Admin Assignment Order returns are 'deployed', never 'acknowledged'.
        (r.review_status = 'deployed' AND r.movement_type = 'assignment_order')
        -- All other closing types are filed/applied as 'acknowledged'.
        OR (r.review_status = 'acknowledged' AND r.movement_type = ANY (ARRAY[
              'request_back_to_duty', 'awol_confirmed', 'resigned',
              'dismissed', 'deceased', 'backout', 'awol_unverified'
            ]::text[]))
      )
  )
$fallback$;
  ELSE
    RAISE EXCEPTION 'stats_import_returns_rollback: no snapshot of v_overdue_movements was pasted (see the header, BEFORE YOU APPLY MIGRATION A); paste it, or set use_fallback to true';
  END IF;
  v_def := regexp_replace(v_def, '[;[:space:]]+$', '');
  EXECUTE 'CREATE OR REPLACE VIEW public.v_overdue_movements AS ' || v_def;
  IF v_given AND regexp_replace(pg_get_viewdef('public.v_overdue_movements'::regclass), '[;[:space:]]+$', '') <> v_def THEN
    RAISE EXCEPTION 'stats_import_returns_rollback: v_overdue_movements is not the snapshot after the restore (a column or type changed since it was taken?)';
  END IF;
END
$view$;
ALTER VIEW public.v_overdue_movements SET (security_invoker = true);

-- ============================================================================================================
-- 5. Drop what migrations A and B added, by name
-- ============================================================================================================
DROP FUNCTION IF EXISTS public.touch_roster_import_run(bigint);
DROP FUNCTION IF EXISTS public.roster_import_open_runs();
DROP FUNCTION IF EXISTS public._backfill_import_returns();
DROP FUNCTION IF EXISTS public._import_return_candidates();
DROP FUNCTION IF EXISTS public._import_returns_without_link();
DROP FUNCTION IF EXISTS public._movement_moved_at(uuid, timestamptz, boolean);
DROP FUNCTION IF EXISTS public._movement_target_status(text);
DROP TRIGGER IF EXISTS trg_guard_movement_import_return_guard ON public.guard_movement_reports;
DROP FUNCTION IF EXISTS public.guard_movement_import_return_guard();
-- the unique key and the foreign key of status_audit_id go with the column
ALTER TABLE public.roster_import_movements DROP COLUMN IF EXISTS status_audit_id;
ALTER TABLE public.roster_import_runs DROP COLUMN IF EXISTS closed_stale, DROP COLUMN IF EXISTS last_activity_at;
ALTER TABLE public.deployment_stat_import_state DROP COLUMN IF EXISTS run_span_start, DROP COLUMN IF EXISTS run_span_end;

-- ============================================================================================================
-- 6. Recompute every statistics day from the zero floor to yesterday (Manila) with the restored function
-- ============================================================================================================
DO $$
DECLARE
  d date;
BEGIN
  FOR d IN
    SELECT generate_series(
      public._deployment_stat_zero_floor(),
      ((now() AT TIME ZONE 'Asia/Manila')::date - 1),
      '1 day'
    )::date
  LOOP
    PERFORM compute_deployment_stats(d);
  END LOOP;
END $$;

-- ============================================================================================================
-- 7. Postcondition: any failed check rolls the whole transaction back
-- ============================================================================================================
DO $verify_rollback$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     text;
  v_md5    text;
BEGIN
  FOR v_fn, v_md5 IN VALUES
    ('public.roster_import_movement_record()', '24cbaad662a0d2d246a09f460638c788'),
    ('public.begin_roster_import_run()', '5179865333a94cd08722847d6aba8fa7'),
    ('public.finish_roster_import_run(bigint,boolean)', 'a3864b86ec5092410ba95918a6303f9b'),
    ('public._deployment_stat_import_windows()', '9f939b81e631bb6b43b979948edf59d2'),
    ('public._deployment_stat_event_rows(date,date)', '25030bcf0c0e9b99a8c43f0dc0cbde64'),
    ('public.compute_deployment_stats(date)', '4440565cc529d0affb128320641b14cc'),
    ('public._reseed_employees_run(jsonb,boolean)', 'b7cbc081608da01758be0f5f94047d40')
  LOOP
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn::regprocedure) IS DISTINCT FROM v_md5 THEN
      problems := problems || (v_fn || ' prosrc md5 is not ' || v_md5)::text;
    END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = v_fn::regprocedure AND x.grantee = 0) THEN
      problems := problems || (v_fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY['public.touch_roster_import_run(bigint)', 'public.roster_import_open_runs()', 'public._backfill_import_returns()',
      'public._import_return_candidates()', 'public._import_returns_without_link()', 'public._movement_moved_at(uuid,timestamptz,boolean)',
      'public._movement_target_status(text)', 'public.guard_movement_import_return_guard()'] LOOP
    IF to_regprocedure(v_fn) IS NOT NULL THEN problems := problems || (v_fn || ' still exists')::text; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.guard_movement_reports'::regclass AND tgname = 'trg_guard_movement_import_return_guard') THEN
    problems := problems || 'trg_guard_movement_import_return_guard still exists'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND attnum > 0
               AND ((attrelid = 'public.roster_import_movements'::regclass AND attname = 'status_audit_id')
                 OR (attrelid = 'public.roster_import_runs'::regclass AND attname IN ('closed_stale', 'last_activity_at'))
                 OR (attrelid = 'public.deployment_stat_import_state'::regclass AND attname IN ('run_span_start', 'run_span_end')))) THEN
    problems := problems || 'a column added by migration A still exists'::text;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.v_overdue_movements'::regclass AND relkind = 'v'
                    AND reloptions @> ARRAY['security_invoker=true']) THEN
    problems := problems || 'v_overdue_movements lost security_invoker'::text;
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.v_overdue_movements', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.v_overdue_movements', 'SELECT')
     OR has_table_privilege('anon', 'public.v_overdue_movements', 'SELECT') THEN
    problems := problems || 'v_overdue_movements grants changed'::text;
  END IF;

  IF EXISTS (SELECT 1 FROM public.guard_movement_reports m WHERE m.id IN (SELECT movement_id FROM _rb_returns)) THEN
    problems := problems || 'a captured filed return still exists'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM public.guard_movement_reports m
              WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'
                AND m.notes LIKE 'Auto-filed by roster reseed%'
                AND m.movement_type IN ('assignment_order', 'on_duty_borrowed')) THEN
    problems := problems || 'a system-filed return movement is left'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'stats_import_returns_rollback postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_rollback$;

COMMIT;
