-- 20261111100100: Deployment Statistics import windows end on the SHEET's day (PR gamma, part 1 of B).
-- Plan: docs/brainstorms/2026-11-10-stats-correctness-plan.md "PR gamma" D3 (Rev 4). Predecessor (the LIVE latest body of every function
-- replaced here): 20261105120000_stats_import_files_returns.sql; 20261108120100 only re-stamps the import and redefines none of them.
--
-- WHY. A weekly import reads a sheet exported on some day D and runs on a later day (the run day). Counting its window up to the RUN day
-- put the days after D (which the sheet cannot know about) into the window, so "yesterday" read as covered when the sheet was a day old.
-- The runner now records D (set_roster_import_export_day, right after begin_roster_import_run) and the statistics window ENDS on D.
--
-- WHAT THIS FILE ADDS (this part):
--   * roster_import_runs.covered_through date NULL (+ CHECK <= run_day): the export day; NULL = the window ends on the run day (today's rule).
--   * deployment_stat_import_state.window_end / first_run_day: the covering window's end and the earliest run day under it.
--   * _import_run_window_key(bigint): the ONE definition of "which window a run belongs to" (its end day), adoption of failed runs included.
--   * _deployment_stat_import_windows_v2(): windows keyed by that end. v1 _deployment_stat_import_windows() is NOT touched (CREATE OR REPLACE
--     cannot change a RETURNS TABLE shape; v1 is pinned by tests/runbooks and still read by the one-time return backfill helpers).
--   * set_roster_import_export_day(bigint, date): the setter (begin_roster_import_run keeps its signature).
--   * _deployment_stat_event_rows(date, date) and compute_deployment_stats(date) replaced: the body of 20261105120000 verbatim with ONLY the
--     hunks named in lib/deployment-stats/stats-import-windows-body-parity.test.ts (window end instead of run day at every site that meant
--     "the end of the spread"; the section 11 awaiting boundary and batch counts; the state row's new columns; a per-day advisory lock and
--     SET lock_timeout = '5s' on compute), plus the loan-return hunk (d) of compute section 1e (PR gamma part 2, D6): the cron's same-transaction
--     borrowed -> on_duty flip is not "unfiled".
--   * _backfill_import_export_days(jsonb): the one-time setter of covered_through that the history migration (20261111100200, part 6) calls;
--     it lives HERE so this file's postcondition covers it and the rollback runbook drops it with the other new objects. NOT HERE: the history call.
--
-- GRANTS / SETs (hard rules h28, h33): every replaced function keeps LANGUAGE, SECURITY, search_path and its service_role-only ACL; every new
-- function is service_role only (REVOKE ... FROM PUBLIC, anon, authenticated). The two tables keep their grants (new columns inherit them).

-- ============================================================================================================
-- 1. columns
-- ============================================================================================================
ALTER TABLE public.roster_import_runs
  ADD COLUMN IF NOT EXISTS covered_through date;

ALTER TABLE public.roster_import_runs
  DROP CONSTRAINT IF EXISTS roster_import_runs_covered_through_check;
ALTER TABLE public.roster_import_runs
  ADD CONSTRAINT roster_import_runs_covered_through_check CHECK (covered_through IS NULL OR covered_through <= run_day);

COMMENT ON COLUMN public.roster_import_runs.covered_through IS
  'The export day of the sheet this run imported (the last day the sheet can know about), recorded by set_roster_import_export_day(); the run''s statistics window ENDS on it. NULL = not recorded: the window ends on run_day, exactly as before 20261111100100. Never later than run_day.';

ALTER TABLE public.deployment_stat_import_state
  ADD COLUMN IF NOT EXISTS window_end    date,
  ADD COLUMN IF NOT EXISTS first_run_day date;

COMMENT ON COLUMN public.deployment_stat_import_state.window_end IS 'Last day of the covering window (the day the sheet covers through; = run_day unless an export day was recorded); the day itself falls in window_start .. window_end. NULL while awaiting, or for a day before the first window. Written by compute_deployment_stats().';
COMMENT ON COLUMN public.deployment_stat_import_state.first_run_day IS 'Earliest run day under the covering window (several imports of the same sheet share one window; run_day is the latest). NULL while awaiting, or for a day before the first window. Written by compute_deployment_stats().';

-- ============================================================================================================
-- 2. _import_run_window_key(): which window a run belongs to
-- ============================================================================================================
-- A finished-ok run: the end day of its window, coalesce(covered_through, run_day). A failed / unfinished / stale-closed run counts for the
-- first successful run on or after it (its ADOPTER); when two successful runs share that run day the one with the smaller end adopts, then the
-- smaller run id. NULL when there is no such run yet (the work is pending). The windows (v2) and the event expansion BOTH call this function, so
-- they cannot disagree about where a movement belongs.
CREATE OR REPLACE FUNCTION public._import_run_window_key(p_run_id bigint)
RETURNS date
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT CASE WHEN r.ok AND r.finished_at IS NOT NULL
              THEN coalesce(r.covered_through, r.run_day)
              ELSE (SELECT coalesce(o.covered_through, o.run_day)
                      FROM public.roster_import_runs o
                     WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= r.run_day
                     ORDER BY o.run_day, coalesce(o.covered_through, o.run_day), o.run_id
                     LIMIT 1)
         END
    FROM public.roster_import_runs r
   WHERE r.run_id = p_run_id
$$;

COMMENT ON FUNCTION public._import_run_window_key(bigint) IS
  'The end day of the statistics window a roster import run belongs to: coalesce(covered_through, run_day) for a finished-ok run; for a failed, unfinished or stale-closed run the key of its adopter, the finished-ok run with the smallest (run_day, window end, run_id) among those on or after its run day; NULL for an unknown run or when no run has succeeded since (pending). The single definition read by _deployment_stat_import_windows_v2() and _deployment_stat_event_rows(). Service role only.';

REVOKE ALL ON FUNCTION public._import_run_window_key(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._import_run_window_key(bigint) TO service_role;

-- ============================================================================================================
-- 3. _deployment_stat_import_windows_v2(): windows keyed by their END day
-- ============================================================================================================
-- Body = _deployment_stat_import_windows() (20261105120000 section 3c) with: every run's key from _import_run_window_key(); the run-day
-- union mapping the provenance rows LINKED to a run (run_id set) to that run's key and the unlinked ones (run_id NULL) to their own run_day;
-- and the windows GROUPED by key (window_end), so runs that cover the same sheet (a retry, a stale close followed by a reinstating finish)
-- are ONE window, window_start = greatest(previous window end + 1, floor) (first window: end - 6). Across every run that is or can become
-- successful the keys are distinct days of strictly increasing windows, so window_start <= window_end holds for any real window.
CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows_v2()
RETURNS TABLE (window_end date, first_run_day date, run_day date, window_start date, span_start timestamptz, span_end timestamptz)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH spans AS (
    -- a recorded run counts for its own window when it succeeded (ok and finished), for its adopter's when it failed or has not finished
    -- (NULL = no successful run since: dropped). run_day is the run day of the window that counts it.
    SELECT x.window_end, x.run_day, x.span_start, x.span_end
      FROM (SELECT public._import_run_window_key(r.run_id) AS window_end,
                   CASE WHEN r.ok AND r.finished_at IS NOT NULL THEN r.run_day
                        ELSE (SELECT min(o.run_day) FROM public.roster_import_runs o
                               WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= r.run_day)
                   END AS run_day,
                   r.started_at AS span_start,
                   -- an unfinished run counts for 6 hours after its last sign of life (the idle rule of begin_roster_import_run())
                   coalesce(r.finished_at, greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) + interval '6 hours') AS span_end
              FROM public.roster_import_runs r) x
     WHERE x.window_end IS NOT NULL
    UNION ALL
    SELECT m.run_day, m.run_day,
           min(m.created_at) - interval '60 minutes',
           max(m.created_at) + interval '60 minutes'
      FROM public.roster_import_movements m
     WHERE m.run_id IS NULL
       -- a filed return (status_audit_id) never widens or creates a span
       AND m.status_audit_id IS NULL
     GROUP BY m.run_day
  ), days AS (
    SELECT s.window_end, s.run_day FROM spans s
    UNION
    -- provenance rows: linked to a settled run = that run's window and run day; unlinked = their own run day. A filed return creates no
    -- run day; neither does a row of a failed or unfinished run (its adopter's span above carries the window).
    SELECT CASE WHEN m.run_id IS NULL THEN m.run_day ELSE public._import_run_window_key(m.run_id) END,
           CASE WHEN m.run_id IS NULL THEN m.run_day
                ELSE (SELECT r.run_day FROM public.roster_import_runs r WHERE r.run_id = m.run_id) END
      FROM public.roster_import_movements m
     WHERE m.status_audit_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.roster_import_runs r
                        WHERE r.run_id = m.run_id AND NOT (r.ok AND r.finished_at IS NOT NULL))
  ), grp AS (
    SELECT d.window_end, min(d.run_day) AS first_run_day, max(d.run_day) AS run_day
      FROM days d
     GROUP BY d.window_end
  ), win AS (
    SELECT g.window_end, g.first_run_day, g.run_day,
           CASE WHEN lag(g.window_end) OVER (ORDER BY g.window_end) IS NULL
                THEN greatest(g.window_end - 6, public._deployment_stat_zero_floor())
                ELSE greatest(lag(g.window_end) OVER (ORDER BY g.window_end) + 1, public._deployment_stat_zero_floor())
           END AS window_start
      FROM grp g
  )
  SELECT w.window_end, w.first_run_day, w.run_day, w.window_start, s.span_start, s.span_end
    FROM win w
    LEFT JOIN spans s ON s.window_end = w.window_end
$$;

COMMENT ON FUNCTION public._deployment_stat_import_windows_v2() IS
  'Weekly roster import windows keyed by their END day (one row per window and span). window_end = the day the sheet covers through (roster_import_runs.covered_through, else the run day) of every successful run; runs of the same end (a retry of one sheet, a stale close and its reinstating finish) are one window. run_day = the latest run day under the window, first_run_day the earliest; a failed, unfinished or stale-closed run counts for its adopter''s window (_import_run_window_key); provenance rows linked to a run follow that run, unlinked ones their own run_day. window_start = greatest(previous window end + 1, _deployment_stat_zero_floor()) (first window: end - 6). With covered_through NULL everywhere it returns exactly the rows of _deployment_stat_import_windows() (window_end = run_day = first_run_day). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_import_windows_v2() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_import_windows_v2() TO service_role;

-- ============================================================================================================
-- 4. set_roster_import_export_day(): the runner records the sheet's export day (begin_roster_import_run keeps its signature)
-- ============================================================================================================
-- Refuses (22023) a run that already finished ok (its window is history), a day after the run day or more than 14 days before it, and - a
-- best-effort typo guard with NO lock, correctness never depends on it (windows are grouped by end) - a day older than the latest window
-- end of any OTHER finished-ok run. Equal to an existing end is allowed (the retry of the same sheet). Allowed on a stale-closed run (the
-- retry records its sheet before the reinstating finish). Idempotent. Unknown run: no_data_found.
-- Lock order (R1-B1): the run row is read FOR UPDATE, so a finish_roster_import_run on the same run either committed first (then this call
-- sees the run settled and refuses) or waits until this call commits; the UPDATE repeats the settled test as a second line of defence. The
-- typo guard below stays lock-free: it reads OTHER runs, and correctness never depends on it.
CREATE OR REPLACE FUNCTION public.set_roster_import_export_day(p_run_id bigint, p_export_day date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_run_day  date;
  v_settled  boolean;
  v_last_end date;
BEGIN
  SELECT r.run_day, (r.ok AND r.finished_at IS NOT NULL)
    INTO v_run_day, v_settled
    FROM public.roster_import_runs r
   WHERE r.run_id = p_run_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'roster import run % does not exist', p_run_id USING ERRCODE = 'no_data_found';
  END IF;
  IF p_export_day IS NULL THEN
    RAISE EXCEPTION 'export day is required' USING ERRCODE = '22023';
  END IF;
  IF v_settled THEN
    RAISE EXCEPTION 'roster import run % already finished ok; its window is fixed', p_run_id USING ERRCODE = '22023';
  END IF;
  IF p_export_day > v_run_day THEN
    RAISE EXCEPTION 'export day % is after the run day %', p_export_day, v_run_day USING ERRCODE = '22023';
  END IF;
  IF p_export_day < v_run_day - 14 THEN
    RAISE EXCEPTION 'export day % is more than 14 days before the run day %', p_export_day, v_run_day USING ERRCODE = '22023';
  END IF;

  SELECT max(coalesce(o.covered_through, o.run_day)) INTO v_last_end
    FROM public.roster_import_runs o
   WHERE o.run_id <> p_run_id AND o.ok AND o.finished_at IS NOT NULL;
  IF v_last_end IS NOT NULL AND p_export_day < v_last_end THEN
    RAISE EXCEPTION 'export day % is older than the last imported sheet (covered through %)', p_export_day, v_last_end USING ERRCODE = '22023';
  END IF;

  UPDATE public.roster_import_runs SET covered_through = p_export_day WHERE run_id = p_run_id AND NOT (ok AND finished_at IS NOT NULL);
  IF NOT FOUND THEN  -- unreachable while the row lock above holds; a settled run's window is never rewritten
    RAISE EXCEPTION 'roster import run % already finished ok; its window is fixed', p_run_id USING ERRCODE = '22023';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.set_roster_import_export_day(bigint, date) IS
  'Records the export day of the sheet a roster import run reads (roster_import_runs.covered_through): the run''s statistics window ends on it. Called by the runner right after begin_roster_import_run(). Raises no_data_found for an unknown run and 22023 (invalid_parameter_value) for a NULL day, a run that already finished ok, a day after the run day or more than 14 days before it, or (best-effort typo guard, no lock) a day older than the latest window end of any other finished-ok run; a day equal to an existing end is allowed (the same sheet imported again). Allowed on a stale-closed run. Idempotent. Locks the run row (FOR UPDATE) so a concurrent finish cannot settle the run between the check and the write. Service role only.';

REVOKE EXECUTE ON FUNCTION public.set_roster_import_export_day(bigint, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.set_roster_import_export_day(bigint, date) TO service_role;

-- ============================================================================================================
-- 5. _deployment_stat_event_rows(date, date): window END instead of run day
-- ============================================================================================================
-- Body = 20261105120000 section 3d verbatim except the hunks named E1..E10b in lib/deployment-stats/stats-import-windows-body-parity.test.ts.
-- import_run_day in the result is now the window END day (the key); sites that mean the import's own day (is_import_dated against
-- import_effective_date, the floor test on prov_run_day, eff_date) keep reading the run day.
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
  ), win AS MATERIALIZED (
    -- v2 (20261111100100): one row per (window, span); a window is KEYED BY ITS END day (window_end), the day the sheet covers
    -- through, which is the run day unless set_roster_import_export_day() recorded an earlier one. run_day = the latest run day
    -- of the window. v1 (_deployment_stat_import_windows) is untouched and still read by the one-time return backfill.
    SELECT * FROM public._deployment_stat_import_windows_v2()
  ), gm0 AS NOT MATERIALIZED (
    -- Applied movements. 'flagged' applies like acknowledged (isApplyingTransition, lib/movements/status-transitions.ts);
    -- back_to_duty / approved_back_to_duty never flip a status; cancelled and withdrawn revert it. applied_to_status is NOT
    -- used: 31 cancelled rows still carry it as true.
    SELECT m.id, m.guard_id, m.movement_type, m.prior_status, m.desirable, m.may_reapply,
           m.effective_date, m.expected_return, m.reviewed_at, m.created_at,
           (i.movement_id IS NOT NULL) AS is_import,
           -- a FILED RETURN: the import recorded the status flip this movement is the record of (roster_import_movements.status_audit_id)
           (i.status_audit_id IS NOT NULL) AS is_filed_return,
           -- The MOMENT the movement was applied (R4 recheck, R5-B1), read by the return dedup of arm D for BOTH ends of a leave cycle (the
           -- out-movement y and the exact movement-in x), so the two cannot drift, by the accounted-for rule and by the awol_unverified day
           -- of arm A. ONE definition, shared with the rollup: public._movement_moved_at() (read it there). Not read by anything else: this
           -- column is only evaluated where one of those refers to it. NULL = no known moment (see arm D).
           public._movement_moved_at(m.id, m.created_at, i.movement_id IS NOT NULL) AS moved_at,
           -- The run day the movement counts for: its run's day, or - when that run FAILED (R1-B1) or has not FINISHED (R2-F3) -
           -- the first successful (ok and finished) run day on or after it (the retry; NULL while there is none, the movement is
           -- then pending). Same rule as the spans of _deployment_stat_import_windows().
           -- A FILED RETURN takes neither its run's day nor the provenance run_day ([R2]): it is placed exactly like its inferred twin,
           -- by the LATEST run day whose span contains the LINKED status flip (a failed or unfinished run's span already counts for its
           -- adopting run day). NULL = no span contains it.
           CASE WHEN i.status_audit_id IS NOT NULL
                THEN (SELECT max(w.window_end)
                        FROM win w, public.employees_status_audit fa
                       WHERE fa.id = i.status_audit_id
                         AND fa.changed_at BETWEEN w.span_start AND w.span_end)
                WHEN ir.run_id IS NOT NULL AND NOT (ir.ok AND ir.finished_at IS NOT NULL)
                THEN public._import_run_window_key(ir.run_id)
                -- a settled run: its window key (END day); an unlinked row: its own run day
                ELSE CASE WHEN i.run_id IS NOT NULL THEN public._import_run_window_key(i.run_id) ELSE i.run_day END
           END AS import_run_day,
           i.run_day AS prov_run_day, i.import_effective_date, i.sheet_dated,
           -- its run failed or has not finished (R1-B1, R2-F3)
           (ir.run_id IS NOT NULL AND NOT (ir.ok AND ir.finished_at IS NOT NULL)) AS run_unsettled
      FROM public.guard_movement_reports m
      LEFT JOIN public.roster_import_movements i ON i.movement_id = m.id
      LEFT JOIN public.roster_import_runs ir ON ir.run_id = i.run_id
     WHERE m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
  ), gm AS NOT MATERIALIZED (
    SELECT g.id, g.guard_id, g.movement_type, g.prior_status, g.desirable, g.may_reapply,
           g.effective_date, g.expected_return, g.reviewed_at, g.created_at,
           g.is_import, g.is_filed_return, g.moved_at, g.import_run_day,
           -- D3 date confidence: still dated by the import = nobody and nothing has dated it since. The comparison is with the
           -- date the import WROTE (import_effective_date), not with the run day: a chunk committed after Manila midnight files
           -- run day + 1 (R1-B3). The import did not date it itself either: a sheet-dated movement whose AWOL Date equals the
           -- run day is exact, not spread.
           coalesce(CASE
                      -- A filed return is import-dated (spread by its run) while a span places it on a run day of a non-empty window, or
                      -- while its failed / unfinished run still waits for a retry (pending, counted by nothing yet). Otherwise [F2] it is
                      -- exact on its effective_date: no span contains its flip (an orphan run with only returns, returns more than 60
                      -- minutes from any out-movement), the run day lies before the floor (an empty window), or a person re-dated it.
                      WHEN g.is_filed_return
                        THEN g.effective_date = g.import_effective_date
                             AND (g.import_run_day >= public._deployment_stat_zero_floor()
                                  OR (g.import_run_day IS NULL AND g.run_unsettled))
                      -- An import return with no link (its status audit row was deleted: ON DELETE SET NULL) can no longer be placed by a
                      -- span: exact on its effective_date rather than counted by nothing.
                      WHEN g.is_import AND g.movement_type IN ('assignment_order', 'on_duty_borrowed')
                           AND EXISTS (SELECT 1 FROM outs o WHERE g.prior_status = ANY (o.s))
                        THEN false
                      ELSE g.prov_run_day >= public._deployment_stat_zero_floor()
                           AND g.effective_date = g.import_effective_date
                           AND NOT g.sheet_dated
                           AND (g.movement_type <> 'awol_unverified' OR g.expected_return IS NULL)
                    END, false) AS is_import_dated
      FROM gm0 g
  ), a AS NOT MATERIALIZED (
    -- (A) exact movements. employees.status the movement moves the guard TO is public._movement_target_status(), the SQL mirror of
    -- statusForMovement() in lib/movements/status-transitions.ts. Change both.
    SELECT 'movement'::text AS event_source,
           g.id             AS movement_id,
           g.guard_id,
           g.movement_type,
           CASE
             WHEN g.movement_type = 'awol_unverified' AND g.is_import
               THEN coalesce(g.expected_return + 1, g.effective_date)
             -- D4/#1618: the day the movement was APPLIED (its moved_at), never the mutable reviewed_at, which the app re-stamps on every
             -- acknowledged <-> flagged move. reviewed_at stays only as the fallback for a movement with no known moment.
             WHEN g.movement_type = 'awol_unverified'
               THEN coalesce(g.expected_return + 1,
                             (g.moved_at AT TIME ZONE 'Asia/Manila')::date,
                             (g.reviewed_at AT TIME ZONE 'Asia/Manila')::date,
                             g.effective_date)
             ELSE g.effective_date
           END              AS stat_day,
           g.prior_status,
           public._movement_target_status(g.movement_type) AS target_status,
           g.desirable,
           g.may_reapply,
           g.effective_date,
           g.expected_return,
           g.moved_at
      FROM gm g
     WHERE NOT g.is_import_dated
  ), sel AS (
    -- the run windows that overlap the requested range (windows are disjoint, so a one-day call picks exactly one)
    SELECT DISTINCT w.window_end, w.window_start
      FROM win w, rng
     WHERE w.window_start <= w.window_end
       AND w.window_start <= rng.t
       AND w.window_end >= rng.f
  ), c_ev AS (
    -- (C) estimated import movements of the selected runs
    SELECT g.id, g.guard_id, g.movement_type, g.prior_status, g.desirable, g.may_reapply,
           g.effective_date, g.expected_return, g.import_run_day, s.window_start,
           (s.window_end - s.window_start + 1) AS n_days
      FROM gm g
      JOIN sel s ON s.window_end = g.import_run_day
     WHERE g.is_import_dated
       -- a filed RETURN (target on duty / borrowed) is arm D's, spread from its linked status flip; arm C holds the out-movements
       AND coalesce(public._movement_target_status(g.movement_type) NOT IN ('on_duty', 'borrowed'), true)
  ), c AS (
    SELECT 'import'::text AS event_source,
           e.id           AS movement_id,
           e.guard_id,
           e.movement_type,
           (e.window_start + k.i)::date AS stat_day,
           e.prior_status,
           public._movement_target_status(e.movement_type) AS target_status,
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
  ), r_inf AS (
    -- (D, INFERRED) candidate returns nobody filed: no-actor audit rows from an out-status back on duty, inside the span of a selected run.
    -- A row inside the spans of two run days belongs to the LATER run day (checked against every run day, not only the selected
    -- ones, so the answer does not depend on the range asked for). A flip that a filed return is LINKED to (status_audit_id) is never
    -- inferred, whatever later happens to that movement (cancelled, re-dated...): the import filed it, the owner's rule.
    SELECT DISTINCT ON (au.id)
           'r:' || au.id::text AS event_key, NULL::uuid AS movement_id,
           au.employee_id AS guard_id, au.old_status, au.new_status, au.changed_at,
           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.window_end, w.window_start,
           w.run_day AS eff_date
      FROM public.employees_status_audit au
      JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
      JOIN sel s ON s.window_end = w.window_end
      CROSS JOIN outs o
     WHERE au.changed_by IS NULL
       AND au.old_status = ANY (o.s)
       AND au.new_status IN ('on_duty', 'borrowed')
       AND NOT EXISTS (SELECT 1 FROM win w2
                        WHERE w2.window_end > w.window_end
                          AND au.changed_at BETWEEN w2.span_start AND w2.span_end)
       AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements pm WHERE pm.status_audit_id = au.id)
     ORDER BY au.id, w.window_end DESC
  ), r_fil AS (
    -- (D, FILED) the returns the import filed: an import-dated filed return (a span places its linked flip on a run day of a selected
    -- window, [R2]) is a candidate on its own moment, spread exactly like the inferred twin of the same flip. changed_at / audit_day below
    -- are the candidate's MOMENT: here the movement's moved_at (the flip's changed_at for every live and backfilled row).
    SELECT 'm:' || g.id::text AS event_key, g.id AS movement_id,
           g.guard_id, g.prior_status AS old_status, public._movement_target_status(g.movement_type) AS new_status, g.moved_at AS changed_at,
           (g.moved_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, s.window_end, s.window_start,
           g.effective_date AS eff_date
      FROM gm g
      JOIN sel s ON s.window_end = g.import_run_day
     WHERE g.is_filed_return
       AND g.is_import_dated
  ), r_raw AS (
    SELECT * FROM r_inf
    UNION ALL
    SELECT * FROM r_fil
  ), r_acc AS (
    -- A movement behind the flip must ACCOUNT for it (R1-B2): applied, filed from the status the candidate left, onto the status it
    -- entered (the shared status map), and applied within 2 minutes of the candidate's moment. One that merely sits within two minutes
    -- does not: the stale-leave sweep files its closing assignment order (prior_status on_duty) right after the last chunk, and it must
    -- not make the import's own return disappear. [C1] The rule runs on BOTH branches, so g17 (an exact order back-dated outside the
    -- 14-day band but applied together with the flip) is counted once whether the import filed the return or not.
    --   * the suppressor is ANOTHER movement that is NOT itself a filed return ([R1]): two returns of one guard filed less than two
    --     minutes apart (two leave cycles) must never hide each other;
    --   * its moment is moved_at (R4: the audit entry that applied it, immutable under a later re-flag, which re-stamps reviewed_at);
    --     only an applied movement that NO guard_movement_audit entry ever moved into an applied state (moved_at NULL: older than the audit
    --     trigger, 2026-05-13) falls back to reviewed_at ([F5], tier (c)). A later write to such a movement - even a notes-only edit - gives
    --     it audit entries but still no applying one, so it keeps accounting for its flip by reviewed_at. gm holds applied movements only,
    --     so "currently applied" is implied; a movement that never applied (needs_review...) is not in gm and accounts for nothing.
    SELECT q.*
      FROM r_raw q
     WHERE NOT EXISTS (SELECT 1 FROM gm mv
                        WHERE mv.guard_id = q.guard_id
                          AND NOT mv.is_filed_return
                          AND mv.id IS DISTINCT FROM q.movement_id
                          AND mv.prior_status = q.old_status
                          AND public._movement_target_status(mv.movement_type) = q.new_status
                          AND coalesce(mv.moved_at, mv.reviewed_at)
                              BETWEEN q.changed_at - interval '2 minutes' AND q.changed_at + interval '2 minutes')
  ), r AS MATERIALIZED (
    -- MATERIALIZED for speed only (T6): inlined into d, every from_day reference (the series bound, both range checks, stat_day and
    -- units) re-ran the max(x.stat_day) subplan for each generated day row (1,237 runs for 98 candidates on a 13-day window); now it runs
    -- once per candidate. Same rows: r reads only the statement's snapshot.
    SELECT q.event_key, q.movement_id, q.eff_date, q.guard_id, q.old_status, q.new_status, q.window_end, q.window_start,
           -- never before the guard's own (exact) leave inside the window
           least(
             greatest(q.window_start,
                      coalesce((SELECT max(x.stat_day) + 1
                                  FROM a x, outs o
                                 WHERE x.guard_id = q.guard_id
                                   AND x.movement_type = ANY (o.s)
                                   AND x.stat_day BETWEEN q.window_start AND q.window_end),
                               q.window_start)),
             q.window_end) AS from_day
      FROM r_acc q
     WHERE NOT EXISTS (SELECT 1 FROM a x
                        WHERE x.guard_id = q.guard_id
                          AND x.target_status IN ('on_duty', 'borrowed')
                          AND x.prior_status = q.old_status
                          AND x.stat_day BETWEEN q.window_start - 14 AND q.window_end + 14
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
           q.movement_id  AS movement_id,
           q.guard_id,
           CASE q.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END AS movement_type,
           (q.from_day + k.i)::date AS stat_day,
           q.old_status   AS prior_status,
           q.new_status   AS target_status,
           NULL::boolean  AS desirable,
           NULL::boolean  AS may_reapply,
           q.eff_date     AS effective_date,
           NULL::date     AS expected_return,
           (10000 / (q.window_end - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.window_end - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.window_end   AS import_run_day,
           q.event_key    AS event_key
      FROM r q
     CROSS JOIN LATERAL generate_series(0, q.window_end - q.from_day) AS k(i)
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
  'The statistics event expansion for stat days p_from..p_to (NULL = unbounded). Exact movements and sheet-dated exits carry units = 10000; weekly-import out-movements still dated by the import (arm C) and import returns to duty (arm D) are spread over the import WINDOW (units sum to 10000 per event, estimated = true, import_run_day = the window END day: the day the sheet covers through, = the run day unless an export day was recorded; windows come from _deployment_stat_import_windows_v2() and a run''s window from _import_run_window_key()). Arm D = FILED returns (the import filed an acknowledged movement for the flip: event_key m:<movement>, movement_id set, placed by the span containing its linked status flip) + INFERRED returns (a no-actor out-status -> on duty flip nobody filed: event_key r:<audit row>, movement_id NULL); a candidate is dropped when ANOTHER applied movement that is not itself a filed return has the same transition and was applied within 2 minutes (moved_at; reviewed_at only for an applied movement that no guard_movement_audit entry ever moved into an applied state). A filed return no span can place, or one a person re-dated, is an exact movement-in on its effective_date. event_key identifies the event (m:<movement>, x:<episode>, r:<audit row>) so callers can count events, not rows. The single source of v_deployment_stat_events and deployment_stat_events_for_day(). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_event_rows(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_event_rows(date, date) TO service_role;

-- ============================================================================================================
-- 6. compute_deployment_stats(date)
-- ============================================================================================================
-- Body = 20261105120000 section 4 verbatim except the hunks named C1..C6 in the body-parity test (SET lock_timeout = '5s', the window_end /
-- first_run_day declarations, the per-day advisory lock as the FIRST statement - the live body took no lock - and section 11: the awaiting
-- boundary on the window END, the batch counts over the window, the state row's window_end / first_run_day).
-- Section 1e carries hunk (d) too (C7): the borrowed -> on_duty flip that cron_return_due_borrowed performs in the same transaction as its
-- guard_movement_reports.returned_at stamp is not "unfiled" (exact equality of the two instants, no actor); an app "Return now" stays unfiled.
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '5s'
AS $$
DECLARE
  v_rows          integer;
  -- First statistics day from which a quiet day writes zeros (D1); single source: _deployment_stat_zero_floor().
  c_zero_floor    constant date := public._deployment_stat_zero_floor();
  v_run_day       date;
  v_window_start  date;
  v_window_end    date;
  v_first_run_day date;
  v_awaiting      boolean;
  v_batch_events  integer;
  v_batch_returns integer;
  v_span_start    timestamptz;
  v_span_end      timestamptz;
  -- The day's events (deployment_stat_events_for_day), expanded ONCE per call (T6 perf): sections 1-1d read them six times, and
  -- every read re-ran the whole expansion. Each section reads them back with jsonb_to_recordset, naming the columns it uses with
  -- the helper's own types (text, uuid, date, integer and boolean round-trip through jsonb unchanged).
  v_day_events    jsonb;
BEGIN
  -- One recompute of a day at a time (20261111100100): the runner's per-day calls after an import and the nightly cron both
  -- delete-then-insert this day, and two at once would insert the same rows twice (23505). The wait is bounded by this
  -- function's lock_timeout (5 s): a recompute that cannot start fails and is redone by the next call, never hangs.
  PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0));

  -- Idempotent recompute: only this day's app rows are replaced. Sheet and
  -- manual rows for the same day survive (source is part of the PK).
  DELETE FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  v_day_events := (SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb) FROM deployment_stat_events_for_day(p_date) e);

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
     OR jsonb_array_length(v_day_events) > 0 THEN
    -- 1a. Fixed scalar metrics — one count per event of the type, all event
    --     sources. The backout sub-dims need the status left behind, which
    --     only a filed movement carries: a sheet-only backout counts in
    --     'total' and in none of interview/ojt/other (the split can undercount
    --     the total, exactly like the suspension buckets). `estimated` is the
    --     part of each value that is spread from a weekly import (units / 10000).
    INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
    WITH ev AS (
      SELECT movement_type, prior_status, event_source, units, estimated
      FROM jsonb_to_recordset(v_day_events)
             AS e(movement_type text, prior_status text, event_source text, units integer, estimated boolean)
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
    FROM jsonb_to_recordset(v_day_events)
           AS e(stat_day date, event_source text, prior_status text, target_status text, units integer, estimated boolean)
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
    FROM jsonb_to_recordset(v_day_events)
           AS e(stat_day date, event_source text, prior_status text, target_status text, units integer, estimated boolean)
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
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, desirable boolean)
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
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, may_reapply boolean)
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
    FROM jsonb_to_recordset(v_day_events)
           AS e(movement_type text, event_source text, stat_day date, effective_date date, expected_return date)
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
  --     behind them: the weekly roster reseed's flips nobody filed and manual
  --     profile edits. They carry no movement date, so they count on the day
  --     they were RECORDED, as their own metric — never as movement_in/out.
  --     A flip has a movement behind it ("filed") when ANY of ([R4]):
  --       (a) an import-filed return is LINKED to it
  --           (roster_import_movements.status_audit_id: an exact identity, no
  --           time rule — the import files its returns since 20261105120000);
  --       (b) a movement that is NOT an import-filed return was APPLIED
  --           (moved_at = public._movement_moved_at(): the guard_movement_audit
  --           entry that applied it, immutable under a later re-flag, never the
  --           reviewed_at the app re-stamps on every acknowledged <-> flagged
  --           move) within two minutes of the flip;
  --       (c) a movement that is CURRENTLY APPLIED (acknowledged / deployed /
  --           borrowed / flagged) and that no guard_movement_audit entry ever
  --           moved INTO an applied state (older than the audit trigger,
  --           2026-05-13; a later notes-only edit gives it audit entries but
  --           still no applying one) was reviewed (reviewed_at) within two
  --           minutes. No immutable apply moment exists for it, so a pre-trigger
  --           movement whose reviewed_at is re-stamped can still toggle the flip
  --           (documented limitation). A movement that never applied
  --           (needs_review...) accounts for nothing.
  --     An import-filed return takes no part in the time rule (b)/(c): it can
  --     never hide an unrelated manual flip a minute later.
  --     Exits among them ARE dated by the sheet and are counted above (source
  --     (B) of v_deployment_stat_events); returns to duty, suspensions and
  --     notices among them appear nowhere else (the returns nobody filed are
  --     ALSO counted, as estimates, in movement_in: the two overlap, they do
  --     not add up; a return the import filed is not unfiled).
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
      -- (a) the flip an import-filed return records (exact identity)
      AND NOT EXISTS (
        SELECT 1 FROM roster_import_movements ri
        WHERE ri.status_audit_id = a.id
      )
      -- (b) / (c) a movement that is not itself an import-filed return (its provenance row, if any, has no status_audit_id).
      -- _movement_moved_at() is not inlinable (one indexed probe of guard_movement_audit per movement), so it runs only for the
      -- movements of the flip's own guard, once each: its NULL (no entry ever applied the movement) is exactly tier (c)'s "no applying
      -- entry", and reviewed_at stands in for it only while the movement is currently applied.
      AND NOT EXISTS (
        SELECT 1
        FROM guard_movement_reports m
        LEFT JOIN roster_import_movements pi ON pi.movement_id = m.id
        WHERE m.guard_id = a.employee_id
          AND pi.status_audit_id IS NULL
          AND coalesce(
                public._movement_moved_at(m.id, m.created_at, pi.movement_id IS NOT NULL),
                CASE WHEN m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged') THEN m.reviewed_at END)
              BETWEEN a.changed_at - interval '2 minutes' AND a.changed_at + interval '2 minutes'
      )
      -- (d) the borrowed -> on_duty flip cron_return_due_borrowed performed (one transaction: now() is BOTH changed_at's DEFAULT and returned_at)
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND a.changed_by IS NULL AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at))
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
  --         window start, its batch sizes and its span: the import events it
  --         spread, counted as events — returns to duty (target status on duty
  --         or borrowed: the ones the import FILED and the ones inferred from a
  --         status flip nobody filed) in batch_returns, every other import event
  --         (the out-movements, arm C) in batch_events, whether or not a
  --         movement stands behind the event; and run_span_start / run_span_end
  --         (min start / max end of the spans that count for the run day, the
  --         very windows the expansion uses, so a "that run's returns" list
  --         shows what the statistics count);
  --       * a day before the very first import window (the first window starts
  --         at most 6 days before its run day) is covered by no import and
  --         never will be: awaiting = false, run_day NULL.
  ---------------------------------------------------------------------------
  IF p_date >= c_zero_floor THEN
    -- 20261111100100: windows are keyed by their END day (window_end: the day the sheet covers through); run_day is the latest
    -- run day of the window, first_run_day the earliest.
    SELECT w.window_end, w.first_run_day, w.run_day, w.window_start, w.span_start, w.span_end
      INTO v_window_end, v_first_run_day, v_run_day, v_window_start, v_span_start, v_span_end
      FROM (SELECT iw.window_end, iw.first_run_day, iw.run_day, iw.window_start, min(iw.span_start) AS span_start, max(iw.span_end) AS span_end
              FROM _deployment_stat_import_windows_v2() iw
             GROUP BY iw.window_end, iw.first_run_day, iw.run_day, iw.window_start) w
     WHERE w.window_end >= p_date
     ORDER BY w.window_end
     LIMIT 1;
    v_awaiting := NOT FOUND;

    IF NOT v_awaiting AND p_date >= v_window_start THEN
      SELECT count(DISTINCT e.event_key) FILTER (WHERE e.target_status IS NULL OR e.target_status NOT IN ('on_duty', 'borrowed')),
             count(DISTINCT e.event_key) FILTER (WHERE e.target_status IN ('on_duty', 'borrowed'))
        INTO v_batch_events, v_batch_returns
        FROM _deployment_stat_event_rows(v_window_start, v_window_end) e
       WHERE e.event_source = 'import'
         AND e.import_run_day = v_window_end;
    ELSE
      v_window_end := NULL;
      v_first_run_day := NULL;
      v_run_day := NULL;
      v_window_start := NULL;
      v_span_start := NULL;
      v_span_end := NULL;
    END IF;

    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, window_end, first_run_day, batch_events, batch_returns, run_span_start, run_span_end, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_window_end, v_first_run_day, v_batch_events, v_batch_returns, v_span_start, v_span_end, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting       = EXCLUDED.awaiting,
          run_day        = EXCLUDED.run_day,
          window_start   = EXCLUDED.window_start,
          window_end     = EXCLUDED.window_end,
          first_run_day  = EXCLUDED.first_run_day,
          batch_events   = EXCLUDED.batch_events,
          batch_returns  = EXCLUDED.batch_returns,
          run_span_start = EXCLUDED.run_span_start,
          run_span_end   = EXCLUDED.run_span_end,
          computed_at    = EXCLUDED.computed_at;
  END IF;

  SELECT count(*) INTO v_rows
  FROM deployment_stat_daily WHERE day = p_date AND source = 'app';

  RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION public.compute_deployment_stats(date) IS
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. One recompute of a day at a time: a transaction-scoped advisory lock per day (waits at most lock_timeout = 5 s, then fails) so the import runner''s per-day refresh and the nightly cron never delete-then-insert one day at once. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import files (its out-movements and, since 20261105120000, its returns to duty) or only reports as "changed since last time" (a return nobody filed, inferred from the status flip) is SPREAD over the import window (the days since the previous import''s sheet, up to the day the sheet covers through) in exact units of 1/10000 and recorded in the estimated column. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded: a flip is filed when an import-filed return is linked to it (status_audit_id), when a movement that is not an import-filed return was applied (moved_at) within 2 minutes, or when a currently applied movement that no guard_movement_audit entry ever moved into an applied state was reviewed within 2 minutes; an import-filed return never hides an unrelated flip by time; the borrowed -> on duty flip of cron_return_due_borrowed (no actor, changed_at exactly equal to the loan''s returned_at, written in one transaction) is not unfiled either, while a person''s Return now is. The returns nobody filed are also counted, as estimates, in movement_in: the two overlap. Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row (awaiting, covering window: window_start, window_end, run_day (latest) and first_run_day, batch_events = out-movements and batch_returns = returns of the window, run_span_start / run_span_end). Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- ============================================================================================================
-- 6b. _backfill_import_export_days(jsonb): the history migration's one-time setter of covered_through (called by 20261111100200)
-- ============================================================================================================
-- p_rows = a JSON array of {run_id, expected_run_day, expected_source, export_day}. A literal list audited against production by the owner
-- (read-only) is verified tuple by tuple before anything is written: the run exists, source = expected_source, run_day = expected_run_day,
-- ok AND finished_at IS NOT NULL, covered_through IS NULL (nothing is overwritten), export_day <= run_day, and export_day is later than the end
-- of the previous finished-ok run (a lower run day; its covered_through, else its run day; rows of this call are applied in run_id order, so a
-- run set earlier in the same call counts). No started_at check: a backfill run's started_at is first movement created_at - 60 min, whose
-- Manila date can differ from run_day. Outcomes: NONE of the run ids exist => NOTICE and return 0 (an empty replay, any database that never held
-- these runs); SOME exist, or any attribute differs => RAISE (an unexpected production state must stop the migration, not half-apply it).
-- All or nothing: a RAISE rolls back the whole call. Returns the number of runs updated.
CREATE OR REPLACE FUNCTION public._backfill_import_export_days(p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t        record;
  r        record;
  v_total  integer;
  v_found  integer;
  v_prev   date;
  v_done   integer := 0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION '_backfill_import_export_days: p_rows must be a non-empty JSON array' USING ERRCODE = '22023';
  END IF;

  v_total := jsonb_array_length(p_rows);
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_rows) AS x(run_id bigint, expected_run_day date, expected_source text, export_day date)
              WHERE x.run_id IS NULL OR x.expected_run_day IS NULL OR x.expected_source IS NULL OR x.export_day IS NULL)
     OR (SELECT count(DISTINCT x.run_id) FROM jsonb_to_recordset(p_rows) AS x(run_id bigint, expected_run_day date, expected_source text, export_day date)) <> v_total THEN
    RAISE EXCEPTION '_backfill_import_export_days: every tuple needs run_id, expected_run_day, expected_source and export_day, and run ids must be distinct'
      USING ERRCODE = '22023';
  END IF;

  -- lock the named runs so nothing finishes or edits them between the checks and the writes
  PERFORM 1 FROM public.roster_import_runs
   WHERE run_id IN (SELECT x.run_id FROM jsonb_to_recordset(p_rows) AS x(run_id bigint, expected_run_day date, expected_source text, export_day date)) ORDER BY run_id FOR UPDATE;
  SELECT count(*) INTO v_found FROM public.roster_import_runs
   WHERE run_id IN (SELECT x.run_id FROM jsonb_to_recordset(p_rows) AS x(run_id bigint, expected_run_day date, expected_source text, export_day date));

  IF v_found = 0 THEN
    RAISE NOTICE '_backfill_import_export_days: matched 0 of % (none of the run ids exist: not the production history; nothing changed)', v_total;
    RETURN 0;
  END IF;
  IF v_found <> v_total THEN
    RAISE EXCEPTION '_backfill_import_export_days: only % of % run ids exist; refusing a partial match', v_found, v_total USING ERRCODE = '22023';
  END IF;

  FOR t IN SELECT x.* FROM jsonb_to_recordset(p_rows) AS x(run_id bigint, expected_run_day date, expected_source text, export_day date) ORDER BY x.run_id LOOP
    SELECT * INTO r FROM public.roster_import_runs WHERE run_id = t.run_id;
    IF r.source IS DISTINCT FROM t.expected_source THEN
      RAISE EXCEPTION '_backfill_import_export_days: run % has source %, expected %', t.run_id, r.source, t.expected_source USING ERRCODE = '22023';
    END IF;
    IF r.run_day IS DISTINCT FROM t.expected_run_day THEN
      RAISE EXCEPTION '_backfill_import_export_days: run % has run_day %, expected %', t.run_id, r.run_day, t.expected_run_day USING ERRCODE = '22023';
    END IF;
    IF NOT (r.ok AND r.finished_at IS NOT NULL) THEN
      RAISE EXCEPTION '_backfill_import_export_days: run % is not a finished-ok run', t.run_id USING ERRCODE = '22023';
    END IF;
    IF r.covered_through IS NOT NULL THEN
      RAISE EXCEPTION '_backfill_import_export_days: run % already has covered_through %', t.run_id, r.covered_through USING ERRCODE = '22023';
    END IF;
    IF t.export_day > r.run_day THEN
      RAISE EXCEPTION '_backfill_import_export_days: export day % is after the run day % of run %', t.export_day, r.run_day, t.run_id USING ERRCODE = '22023';
    END IF;

    SELECT max(coalesce(o.covered_through, o.run_day)) INTO v_prev
      FROM public.roster_import_runs o
     WHERE o.run_id <> t.run_id AND o.ok AND o.finished_at IS NOT NULL AND o.run_day < r.run_day;
    IF v_prev IS NOT NULL AND t.export_day <= v_prev THEN
      RAISE EXCEPTION '_backfill_import_export_days: export day % of run % is not after the previous run''s end %', t.export_day, t.run_id, v_prev
        USING ERRCODE = '22023';
    END IF;

    UPDATE public.roster_import_runs SET covered_through = t.export_day WHERE run_id = t.run_id;
    v_done := v_done + 1;
  END LOOP;

  RAISE NOTICE '_backfill_import_export_days: matched % of %', v_done, v_total;
  RETURN v_done;
END;
$$;

COMMENT ON FUNCTION public._backfill_import_export_days(jsonb) IS
  'One-time history repair (migration 20261111100200): sets roster_import_runs.covered_through for the listed runs, given a JSON array of {run_id, expected_run_day, expected_source, export_day}. Verifies every tuple first (run exists, source and run day as expected, finished ok, covered_through still NULL, export day not after the run day and after the previous run''s end); none of the run ids existing = NOTICE and return 0, a partial match or any difference = exception. Returns the number of runs updated. Service role only.';

REVOKE EXECUTE ON FUNCTION public._backfill_import_export_days(jsonb) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public._backfill_import_export_days(jsonb) TO service_role;

-- ============================================================================================================
-- 7. postconditions: the effect, not the ledger
-- ============================================================================================================
-- replay-ok: every check reads the catalog (pg_proc, pg_roles, information_schema), which the replay builds; none counts table rows.
DO $verify_windows$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     text;
  v_v1     record;
BEGIN
  -- grants: service_role only on all six (no PUBLIC, anon, authenticated)
  FOREACH v_fn IN ARRAY ARRAY[
    'public._import_run_window_key(bigint)',
    'public._deployment_stat_import_windows_v2()',
    'public.set_roster_import_export_day(bigint, date)',
    'public._backfill_import_export_days(jsonb)',
    'public._deployment_stat_event_rows(date, date)',
    'public.compute_deployment_stats(date)'
  ] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = v_fn::regprocedure AND x.grantee = 0) THEN
      problems := problems || (v_fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;

  -- the SECURITY DEFINER functions keep a pinned search_path; the INVOKER functions are pinned too
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.set_roster_import_export_day(bigint, date)'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public']) THEN
    problems := problems || 'set_roster_import_export_day is not SECURITY DEFINER with a pinned search_path'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._backfill_import_export_days(jsonb)'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public']
                    AND p.prosrc LIKE '%refusing a partial match%' AND p.prosrc LIKE '%matched 0 of %') THEN
    problems := problems || '_backfill_import_export_days is not SECURITY DEFINER with a pinned search_path and its outcome markers'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s']) THEN
    problems := problems || 'compute_deployment_stats is not SECURITY DEFINER with search_path=public and lock_timeout=5s'::text;
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public._import_run_window_key(bigint)',
    'public._deployment_stat_import_windows_v2()',
    'public._deployment_stat_event_rows(date, date)'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn::regprocedure
                      AND NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig @> ARRAY['search_path=public']) THEN
      problems := problems || (v_fn || ' is not STABLE INVOKER with a pinned search_path')::text;
    END IF;
  END LOOP;

  -- the owner of every touched function is the owner of v1 (CREATE OR REPLACE keeps the owner; a new function gets the migration role)
  SELECT p.proowner, p.prosrc INTO v_v1 FROM pg_proc p WHERE p.oid = 'public._deployment_stat_import_windows()'::regprocedure;
  IF v_v1.prosrc IS NULL THEN
    problems := problems || '_deployment_stat_import_windows() (v1) is missing'::text;
  ELSIF md5(v_v1.prosrc) <> 'd0d749ae01125ef8e40963b961c5584e' THEN
    -- v1 must stay byte-identical to 20261105120000 section 3c
    problems := problems || '_deployment_stat_import_windows() (v1) was changed'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid IN ('public._import_run_window_key(bigint)'::regprocedure,
                              'public._deployment_stat_import_windows_v2()'::regprocedure,
                              'public.set_roster_import_export_day(bigint, date)'::regprocedure,
                              'public._backfill_import_export_days(jsonb)'::regprocedure,
                              'public._deployment_stat_event_rows(date, date)'::regprocedure,
                              'public.compute_deployment_stats(date)'::regprocedure)
                AND p.proowner IS DISTINCT FROM v_v1.proowner) THEN
    problems := problems || 'a replaced or new function has a different owner than v1'::text;
  END IF;

  -- the markers of every hunk
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._deployment_stat_event_rows(date, date)'::regprocedure
                    AND p.prosrc LIKE '%_deployment_stat_import_windows_v2()%'
                    AND p.prosrc LIKE '%_import_run_window_key(ir.run_id)%'
                    AND p.prosrc LIKE '%_import_run_window_key(i.run_id)%'
                    AND p.prosrc LIKE '%max(w.window_end)%'
                    AND p.prosrc LIKE '%JOIN sel s ON s.window_end = g.import_run_day%'
                    AND p.prosrc LIKE '%q.window_end   AS import_run_day%'
                    AND p.prosrc NOT LIKE '%FROM public._deployment_stat_import_windows()%') THEN
    problems := problems || '_deployment_stat_event_rows is missing a window-end hunk or still reads v1'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure
                    AND p.prosrc LIKE '%pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || p_date, 0))%'
                    AND p.prosrc LIKE '%_deployment_stat_import_windows_v2() iw%'
                    AND p.prosrc LIKE '%WHERE w.window_end >= p_date%'
                    AND p.prosrc LIKE '%e.import_run_day = v_window_end%'
                    AND p.prosrc LIKE '%l.movement_type = ''on_duty_borrowed'' AND l.returned_at = a.changed_at%'
                    AND p.prosrc LIKE '%_deployment_stat_event_rows(v_window_start, v_window_end)%'
                    AND p.prosrc LIKE '%window_end     = EXCLUDED.window_end%'
                    AND p.prosrc NOT LIKE '%_deployment_stat_import_windows() iw%') THEN
    problems := problems || 'compute_deployment_stats is missing a hunk or still reads v1'::text;
  END IF;

  -- the new columns
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'roster_import_runs' AND column_name = 'covered_through')
           OR (table_name = 'deployment_stat_import_state' AND column_name IN ('window_end', 'first_run_day')))) <> 3 THEN
    problems := problems || 'a new column (covered_through, window_end, first_run_day) is missing'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.roster_import_runs'::regclass
                    AND conname = 'roster_import_runs_covered_through_check') THEN
    problems := problems || 'roster_import_runs_covered_through_check is missing'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'stats_import_windows_loans postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_windows$;
