-- Deployment Statistics PR 3, migration A: the roster import FILES its returns to duty
-- (docs/brainstorms/2026-11-05-stats-import-files-returns-pr3-plan.md, Rev 4 overrides Rev 3 overrides the text above it).
--
-- WHY. The weekly roster import (`_reseed_employees_run`, actor ...0005a5) applies a guard's return to duty by the same
-- employees UPDATE that moves a guard onto leave, but files nothing for it, so the statistics have to INFER every return from
-- the status audit (arm D of _deployment_stat_event_rows). Migration B (20261105120100) makes the import file one acknowledged
-- movement per flip it wrote. This migration is the groundwork and the statistics side of that: it gives a filed return an
-- explicit identity (the audit row of the flip it records), and repairs the import-run outcome so a run that really finished
-- can never stay marked as failed.
--
-- SECTIONS (this file grows; each task appends its own section below the previous one):
--   1. roster_import_movements.status_audit_id        D2/[F1]  the provenance link of a filed return to the status flip it records,
--                                                              set by roster_import_movement_record() from a transaction-local setting
--   2. roster_import_runs outcome fixes               D5/[F3]/[R3]  closed_stale + last_activity_at, begin (idle rule), finish (an explicit
--                                                              outcome replaces a stale-close guess), touch_roster_import_run
--   3. the statistics expansion                        D3/D4/[C1][C5][F2][F5][R1][R2]  _movement_target_status, _movement_moved_at (shared with the
--                                                              rollup), _deployment_stat_import_windows, _deployment_stat_event_rows
--   4. the statistics rollup                           D3/D4/[C8][R4][F5][X2]  compute_deployment_stats: section 11 batch split (returns by target status),
--                                                              1e status_change_unfiled attribution, deployment_stat_import_state.run_span_start/_end
--   5. the overdue view, the lifecycle guard, the open-run RPC  D7e/D7h/[F6]/[F7]/[X4]  v_overdue_movements (a filed return closes a leave),
--                                                              guard_movement_import_return_guard + trigger, roster_import_open_runs()
--   6. the backfill                                    D6/[F1]/[F7]/Q2(a)  _import_return_candidates (the inferred arm-D flips, before the same-cycle dedup),
--                                                              _import_returns_without_link, _backfill_import_returns (files one acknowledged system movement per flip)
--   7. the call, the postconditions, the recompute      D6/[F2]/[F8]  legacy pre-check, the one-time backfill (summary in the log), postconditions, the recompute
--
-- DEPLOYMENT (D8). The app code that reads these objects ships and deploys BEFORE this migration is applied. Order: owner says go ->
-- merge -> production deploy Ready -> apply_migration via MCP (dry run first inside begin ... rollback) -> verify the effect.
-- Never `supabase db push` (prod's ledger holds apply stamps).
--
-- GRANT MODEL. Unchanged from 20261103140000: roster_import_runs and roster_import_movements stay service_role-only (no policy, no
-- session grant); every function below is SECURITY DEFINER with a pinned search_path and EXECUTE for service_role only.

-- ============================================================================================================
-- 1. roster_import_movements.status_audit_id  (D2, [F1])
-- ============================================================================================================
-- A filed RETURN records one status flip (employees_status_audit row). The link is an explicit identity, never a nearest-time
-- lookup: UNIQUE (a flip is filed at most once; a second filing of the same flip aborts instead of double-counting), and ON DELETE
-- SET NULL (deleting an audit row must not delete or block the movement's provenance). NULL for out-movements, and for any row
-- recorded before this migration.
ALTER TABLE public.roster_import_movements
  ADD COLUMN IF NOT EXISTS status_audit_id bigint UNIQUE
  REFERENCES public.employees_status_audit (id) ON DELETE SET NULL;

COMMENT ON COLUMN public.roster_import_movements.status_audit_id IS
  'The employees_status_audit row (the status flip) that a filed RETURN to duty records: an import movement of type assignment_order / on_duty_borrowed whose prior_status is one of the 13 out-statuses. Set at insert time by roster_import_movement_record() from the transaction-local setting eaglewatch.return_audit_id, after checking that the audit row is this guard''s flip with the movement''s transition and changed_at = the movement''s created_at; any mismatch raises (fail closed). UNIQUE: a flip is filed once. NULL for out-movements (they record no flip) and for rows recorded before 20261105120000. Insert-time snapshot, never edited; ON DELETE SET NULL.';

-- 1a. The recorder. Body = 20261103140000 section 3b verbatim, plus (a) the [F1] return branch and (b) the idle-based coverage of an
-- open run in the run lookup (see the comment there). SECURITY DEFINER, pinned search_path and the grants are exactly as before
-- (hard rules h28, h33): CREATE OR REPLACE keeps the ACL, and it is re-asserted below anyway.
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
  v_audit_id    bigint;
  v_setting     text;
  v_target      text;
BEGIN
  IF NEW.notes IS NULL OR NEW.notes NOT LIKE 'Auto-filed by roster reseed%' THEN
    RETURN NULL;
  END IF;

  -- [F1] A filed RETURN (the import moved a guard OFF an out-status and filed the acknowledged assignment order / borrowed order
  -- for it) names the status flip it records. Only a movement of the SYSTEM actor with the import prefix that is return-shaped
  -- takes this branch: a person who types the prefix into a note, an out-movement (prior_status on_duty, type = the out-status)
  -- and every other movement behave exactly as before. The importer sets eaglewatch.return_audit_id (transaction-local) to the
  -- audit id of the flip right before it inserts the movement; the check below is the only thing that turns that setting into a
  -- link, and anything that does not match RAISES: the chunk (or the backfill) aborts loudly instead of mis-linking a return.
  IF NEW.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
     AND NEW.movement_type IN ('assignment_order', 'on_duty_borrowed')
     AND NEW.prior_status = ANY (ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                                       'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                                       'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[])
  THEN
    -- the status the order puts the guard in (statusForMovement: assignment_order -> on_duty, on_duty_borrowed -> borrowed)
    v_target  := CASE NEW.movement_type WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE 'on_duty' END;
    v_setting := nullif(btrim(current_setting('eaglewatch.return_audit_id', true)), '');

    IF v_setting IS NULL THEN
      RAISE EXCEPTION 'roster import return % (guard %): eaglewatch.return_audit_id is not set; a filed return must name the status flip it records',
        NEW.id, NEW.guard_id;
    END IF;
    IF v_setting !~ '^[0-9]{1,18}$' THEN
      RAISE EXCEPTION 'roster import return % (guard %): eaglewatch.return_audit_id is not a status audit id',
        NEW.id, NEW.guard_id;
    END IF;

    SELECT a.id
      INTO v_audit_id
      FROM public.employees_status_audit a
     WHERE a.id          = v_setting::bigint
       AND a.employee_id = NEW.guard_id
       AND a.changed_by IS NULL
       AND a.old_status  = NEW.prior_status
       AND a.new_status  = v_target
       AND a.changed_at  = NEW.created_at;
    IF v_audit_id IS NULL THEN
      RAISE EXCEPTION 'roster import return % (guard %): status audit % is not this guard''s flip % -> % at the movement''s created_at',
        NEW.id, NEW.guard_id, v_setting, NEW.prior_status, v_target;
    END IF;

    IF EXISTS (SELECT 1 FROM public.roster_import_movements m WHERE m.status_audit_id = v_audit_id) THEN
      RAISE EXCEPTION 'roster import return % (guard %): status audit % is already linked to another filed return',
        NEW.id, NEW.guard_id, v_audit_id;
    END IF;
  END IF;

  -- The import dated this movement itself (the sheet's AWOL Date, 20261103140100): exact on its date even when that date
  -- happens to be the run day. Snapshot at INSERT time, like the prefix rule above.
  v_sheet_dated := NEW.notes LIKE '%; effective date = sheet AWOL Date';

  -- The run whose window contains the movement's created_at (latest start wins if windows overlap). An unfinished run
  -- counts for 6 hours since its last sign of life (its start, or the last touch_roster_import_run()): the same IDLE rule as
  -- begin_roster_import_run(), so a long run that keeps touching is never split from its later chunks ([F3]).
  SELECT r.run_id, r.run_day
    INTO v_run_id, v_run_day
    FROM public.roster_import_runs r
   WHERE NEW.created_at >= r.started_at
     AND NEW.created_at <= coalesce(r.finished_at,
                                    greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) + interval '6 hours')
   ORDER BY r.started_at DESC, r.run_id DESC
   LIMIT 1;

  -- No run covers it (a runner that forgot to call begin): still counted, on the Manila date it was created.
  IF v_run_id IS NULL THEN
    v_run_day := (NEW.created_at AT TIME ZONE 'Asia/Manila')::date;
  END IF;

  -- import_effective_date = the date the import wrote (R1-B3). It can differ from run_day: the import takes its date per chunk
  -- transaction, so a chunk committed after Manila midnight files run_day + 1 while the run keeps the day it began on.
  INSERT INTO public.roster_import_movements (movement_id, run_id, run_day, created_at, sheet_dated, import_effective_date, status_audit_id)
  VALUES (NEW.id, v_run_id, v_run_day, NEW.created_at, v_sheet_dated, NEW.effective_date, v_audit_id)
  ON CONFLICT (movement_id) DO NOTHING;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.roster_import_movement_record() IS
  'AFTER INSERT trigger function on guard_movement_reports (actor ...0005a5 only): records the movement in roster_import_movements when notes start with "Auto-filed by roster reseed", linked to the covering roster_import_runs row. A system-actor RETURN (assignment_order / on_duty_borrowed from one of the 13 out-statuses) must name its status flip through the transaction-local setting eaglewatch.return_audit_id; the audit row must be this guard''s flip with the same transition and changed_at = the movement''s created_at and not yet linked, else the insert RAISES (fail closed) and status_audit_id records the link. Insert-time snapshot; trigger-only.';

REVOKE EXECUTE ON FUNCTION public.roster_import_movement_record() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.roster_import_movement_record() TO service_role;

-- ============================================================================================================
-- 2. roster_import_runs outcome fixes  (D5, [F3], [R3]; #1616)
-- ============================================================================================================
-- A stale close is a GUESS ("the tooling never finished it, so it failed"); the explicit outcome of the tooling, when it arrives, wins.
-- And "stale" means IDLE for 6 hours, not OLD: a long run that keeps touching is never closed under itself.
ALTER TABLE public.roster_import_runs
  ADD COLUMN IF NOT EXISTS closed_stale     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_activity_at timestamptz;

COMMENT ON COLUMN public.roster_import_runs.closed_stale IS
  'TRUE while the run''s outcome is only a GUESS: begin_roster_import_run() closed it (ok = false) because it had been idle for 6 hours. finish_roster_import_run() on such a run replaces the guess with the explicit outcome (and sets this back to FALSE), so a run that really finished but whose finish call was lost is not left failed forever. FALSE for every other run, including every run that existed before 20261105120000 (those cannot be told apart and keep their outcome).';
COMMENT ON COLUMN public.roster_import_runs.last_activity_at IS
  'Evidence that the run was alive: the latest touch_roster_import_run(run_id), which the import runner calls after each committed apply chunk (greatest(previous, clock_timestamp())). NULL for a run never touched (dry runs, the old runner). Drives the idle rule (a run is stale after 6 h without activity) and the evidence-backed finished_at of a stale close or reinstatement. Whatever the run''s state, a touch is recorded.';
COMMENT ON COLUMN public.roster_import_runs.finished_at IS
  'NULL while the run is open; set by finish_roster_import_run(), or by the next begin_roster_import_run() for a run IDLE for more than 6 hours (closed as failed with closed_stale = true, at greatest(started_at, last_activity_at, last linked movement created_at): the last evidence the run was alive; backfill: last movement created_at + 60 min). A reinstating finish keeps the later of that and last_activity_at. A run with no finished_at is not a statistics window boundary yet (R2-F3).';
COMMENT ON COLUMN public.roster_import_runs.ok IS
  'FALSE when the run failed: the import tooling reported it (finish_roster_import_run(run_id, false)), or begin_roster_import_run() closed it as stale (a GUESS: closed_stale = TRUE, which an explicit finish_roster_import_run() replaces). The row stays for audit. A failed run is NOT a coverage-window boundary and does not make any day "covered": what it already filed (chunks commit one by one) and the returns inside its span are counted by the next successful run, spread over the whole gap since the last successful run (R1-B1). TRUE for every other run, including backfilled ones. A run still open (finished_at NULL, outcome unknown) is not a boundary either until it is finished ok (R2-F3).';
COMMENT ON COLUMN public.roster_import_movements.run_id IS
  'The roster_import_runs row whose [started_at, finished_at] contained the movement created_at (an open run covers until 6 hours after its last sign of life); NULL when no run covered it (the runner never called begin) or the run row was deleted.';

-- 2a. begin: close only runs IDLE for 6 hours. Body = 20261103140000 section 3a verbatim, with the WHERE and SET changed.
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
  -- movements into its window. Close any open run IDLE for 6 hours (no start, no touch_roster_import_run() newer than that)
  -- at the last evidence it was alive, AS FAILED (R2-F3): a run that was killed outright never reached
  -- finish_roster_import_run(run_id, false), and it never completed, so it must not become a window boundary. Like any failed run
  -- (R1-B1) its work is adopted by the next successful run. closed_stale marks the outcome as a GUESS that an explicit
  -- finish_roster_import_run() replaces (#1616). A run that is old but still touching is alive and is left open ([F3]).
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           r.last_activity_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false,
         closed_stale = true
   WHERE r.finished_at IS NULL
     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';

  INSERT INTO public.roster_import_runs (run_day, started_at, source)
  VALUES ((v_started AT TIME ZONE 'Asia/Manila')::date, v_started, 'runner')
  RETURNING run_id INTO v_run_id;

  RETURN v_run_id;
END;
$$;

COMMENT ON FUNCTION public.begin_roster_import_run() IS
  'Opens a roster import run (run_day = Manila date of now) and returns its run_id; first closes any open run IDLE for more than 6 hours (neither started nor touched since) at greatest(started_at, last_activity_at, last linked movement created_at) AS FAILED with closed_stale = true (ok = false: it never completed, so it is not a statistics window boundary and the next successful run counts its work, R2-F3; the explicit finish_roster_import_run() of the tooling replaces that guess, #1616). A run that keeps being touched is never closed. Call before the reseed chunk loop, then touch_roster_import_run(run_id) after each committed chunk and finish_roster_import_run(run_id, ok). Service role only.';

REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run() TO service_role;

-- 2b. finish: on a run closed as stale the explicit outcome REPLACES the guess; otherwise exactly today's behaviour.
-- (Same signature as before, so CREATE OR REPLACE leaves no second overload behind.)
CREATE OR REPLACE FUNCTION public.finish_roster_import_run(p_run_id bigint, p_ok boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Every SET expression below reads the OLD row, so closed_stale is the value before this call in all three.
  -- A run closed as stale (closed_stale): the tooling's explicit word wins over the guess. ok becomes the reported outcome (a NULL
  -- p_ok is the default, true), the run is no longer a guess, and finished_at is the later of the stale close's evidence and the
  -- last touch (a chunk that committed after the close extends it); it is never the time of this call, which would stretch the
  -- run's window over everything filed meanwhile.
  -- Any other run: idempotent, an already finished run keeps its finished_at, and a failure is sticky: ok only ever goes from true
  -- to false, so a later plain finish(run_id) (the hint the tooling prints, a retried call) can never turn a failed run back into a
  -- window boundary.
  UPDATE public.roster_import_runs
     SET finished_at = CASE WHEN closed_stale THEN greatest(finished_at, last_activity_at)
                            ELSE coalesce(finished_at, greatest(started_at, clock_timestamp())) END,
         ok          = CASE WHEN closed_stale THEN coalesce(p_ok, true)
                            ELSE ok AND coalesce(p_ok, true) END,
         closed_stale = false
   WHERE run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'roster import run % does not exist', p_run_id USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.finish_roster_import_run(bigint, boolean) IS
  'Closes a roster import run (finished_at = now) when still open and records its outcome: p_ok = false marks the run failed (ok = false, sticky; the import tooling passes it when the run raised). On a run begin_roster_import_run() closed as stale (closed_stale), the explicit outcome REPLACES that guess: ok = p_ok (default true), closed_stale = false, finished_at = greatest(its stale-close finished_at, last_activity_at), so a run that really succeeded but whose finish call was lost is reinstated as a window boundary (#1616). A failed run is not a statistics window boundary and covers no day (R1-B1). A no-op for finished_at when already finished; raises no_data_found when the run does not exist. Service role only.';

REVOKE EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.finish_roster_import_run(bigint, boolean) TO service_role;

-- 2c. touch: the runner's evidence, bound to the run id. Whatever the run's state (open, finished, closed as stale): a chunk that
-- commits after a stale close still extends the evidence the reinstating finish reads. Never moves backwards. An unknown id raises
-- (like finish_roster_import_run), so a runner holding a wrong or deleted id shows it instead of silently recording nothing; the
-- runner treats a failed touch as non-fatal.
CREATE OR REPLACE FUNCTION public.touch_roster_import_run(p_run_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.roster_import_runs
     SET last_activity_at = greatest(coalesce(last_activity_at, started_at), clock_timestamp())
   WHERE run_id = p_run_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'roster import run % does not exist', p_run_id USING ERRCODE = 'no_data_found';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.touch_roster_import_run(bigint) IS
  'Records that a roster import run is alive: last_activity_at = greatest(coalesce(last_activity_at, started_at), clock_timestamp()) for exactly that run, whatever its state (open, finished, closed as stale). Called by the import runner after each committed apply chunk. It keeps a long run from being closed as idle by a concurrent begin_roster_import_run() and backs the evidence-based finished_at of a stale close or reinstatement. Raises no_data_found for an unknown run. Service role only.';

REVOKE EXECUTE ON FUNCTION public.touch_roster_import_run(bigint) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.touch_roster_import_run(bigint) TO service_role;

-- ============================================================================================================
-- 3. The statistics expansion: filed returns are counted, only unfiled ones are inferred  (D3, D4; [C1] [C5] [F2] [F5] [R1] [R2])
-- ============================================================================================================
-- Replaces _deployment_stat_import_windows() and _deployment_stat_event_rows() of 20261103140000 (SPREAD) with their bodies verbatim
-- plus ONLY the changes below, and adds the two helpers every status-map / moved_at reader shares. Signatures, SECURITY INVOKER, the
-- pinned search_path and the service_role-only grants are exactly as before; v_deployment_stat_events and deployment_stat_events_for_day()
-- read the function, so they need no change (the view keeps security_invoker = true, it is not replaced here).
--   1. ONE status map (_movement_target_status): assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> NULL,
--      every other type itself. Arm A, arm C and the accounted-for rule all read it (arm C no longer assumes target = movement_type).
--   2. ONE moved_at (_movement_moved_at), shared with the rollup: an import-filed movement is applied at its created_at, not at the
--      INSERT entry of guard_movement_audit (a backfilled return's INSERT entry is the backfill time, its created_at the historical flip).
--   3. Windows: neither the implicit-span CTE nor the run-day union reads a provenance row with status_audit_id IS NOT NULL, so a filed
--      return can never create, widen or move a span, a run day or a window boundary ([C5], [R2]).
--   4. Arm C = import-dated import movements that are NOT returns. Arm D = two branches over the SAME pipeline: FILED returns (movement
--      key m:<id>, run day by span containment of the LINKED flip, [R2]) and INFERRED ones (r:<audit id>, every linked flip dropped).
--      The accounted-for rule ([C1] [R1] [F5]) and the same-cycle dedup, from_day and spread run on both. A filed return the spans cannot
--      place (an orphan run that has only returns) is exact, not lost ([F2]).
--   5. D4/#1618: arm A awol_unverified falls back to coalesce(expected_return + 1, moved_at day, reviewed_at day, effective_date).
-- 3a. The status a movement type puts the guard in. Pure CASE with no SET, so the planner inlines it.
CREATE OR REPLACE FUNCTION public._movement_target_status(p_movement_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE p_movement_type
           WHEN 'request_back_to_duty' THEN NULL
           WHEN 'assignment_order'     THEN 'on_duty'
           WHEN 'on_duty_borrowed'     THEN 'borrowed'
           ELSE p_movement_type
         END
$$;

COMMENT ON FUNCTION public._movement_target_status(text) IS
  'SQL mirror of statusForMovement() in lib/movements/status-transitions.ts (change both): the employees.status a movement type moves the guard TO. assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> NULL (it changes no status), every other type is its own status. Read by _deployment_stat_event_rows() (arm A, arm C, the accounted-for rule) and meant for every other SQL reader that needs the same map. Pure and inlinable. Service role only.';

REVOKE ALL ON FUNCTION public._movement_target_status(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._movement_target_status(text) TO service_role;

-- 3b. The moment a movement was APPLIED. ONE definition, read by _deployment_stat_event_rows() (the arm-D dedup, the accounted-for rule,
-- the awol_unverified day) and by compute_deployment_stats() (the rollup's status_change_unfiled tiers), so the two can never drift.
-- It is the LATEST guard_movement_audit entry that left the movement in an applied state (acknowledged / deployed / borrowed / flagged)
-- from a state that is not applied (an UPDATE), or filed it already applied (an INSERT: an admin-filed movement). A re-flag
-- (acknowledged <-> flagged) is applied -> applied and is not an application; an undo followed by a new acknowledge is, and the new entry wins.
-- IMPORT-FILED movement (p_is_import: a roster_import_movements row): it is filed already applied, so its moment is its created_at and its
-- INSERT entry is NOT read (for a live row the two are equal, both are the chunk's now(); for a backfilled return the INSERT entry is the
-- backfill time while created_at is the historical flip). A later non-applied -> applied UPDATE entry still wins. NULL = no known moment
-- (a movement older than the audit trigger, or whose entries are gone).
-- Not inlinable (a correlated sub-select), so the callers evaluate it only where they need it, inside a CASE or a late predicate.
CREATE OR REPLACE FUNCTION public._movement_moved_at(p_movement_id uuid, p_created_at timestamptz, p_is_import boolean)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT max(ga.changed_at)
       FROM public.guard_movement_audit ga
      WHERE ga.movement_id = p_movement_id
        AND ga.op IN ('insert', 'update')
        AND ga.new_row ->> 'review_status' IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
        AND ((ga.op = 'insert' AND NOT coalesce(p_is_import, false))
             OR (ga.op = 'update'
                 AND coalesce(ga.old_row ->> 'review_status', '') NOT IN ('acknowledged', 'deployed', 'borrowed', 'flagged')))),
    CASE WHEN p_is_import THEN p_created_at END)
$$;

COMMENT ON FUNCTION public._movement_moved_at(uuid, timestamptz, boolean) IS
  'The moment a movement was applied: the latest guard_movement_audit entry that left it in an applied state (acknowledged/deployed/borrowed/flagged) from a non-applied state (UPDATE), or filed it already applied (INSERT, not read for an import-filed movement); a re-flag is not an application. Import-filed movement (p_is_import = a roster_import_movements row): its created_at replaces the INSERT entry (a live row: equal; a backfilled return: the historical flip, not the backfill time); a later non-applied -> applied UPDATE entry still wins. NULL = no known moment. Call as _movement_moved_at(m.id, m.created_at, EXISTS (SELECT 1 FROM roster_import_movements i WHERE i.movement_id = m.id)). Shared by _deployment_stat_event_rows() and the rollup. Not inlinable; evaluate it lazily. Service role only.';

REVOKE ALL ON FUNCTION public._movement_moved_at(uuid, timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._movement_moved_at(uuid, timestamptz, boolean) TO service_role;
-- 3c. _deployment_stat_import_windows(): SPREAD 20261103140000 section 6 verbatim, except that the span of an UNFINISHED run ends 6 hours after its
-- last sign of life (last_activity_at), not 6 hours after its start [R1-B3], and that BOTH the implicit-span CTE and the run-day
-- union ignore the provenance rows of filed returns (status_audit_id IS NOT NULL) [C5] [R2]. A filed return is placed by the spans that
-- the out-movements (and the recorded runs) build; it never builds one.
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
                   -- an unfinished run counts for 6 hours after its last sign of life (greatest(start, last touch)): the same IDLE rule as the
                   -- recorder (section 1a) and begin_roster_import_run() (section 2a), so a flip a run filed after its sixth hour but while it kept
                   -- touching still lies in its span ([R1-B3]); a run never touched keeps start + 6 h. Where it overlaps the next run, the LATEST run day wins.
                   coalesce(r.finished_at, greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) + interval '6 hours') AS span_end
              FROM public.roster_import_runs r) x
     WHERE x.run_day IS NOT NULL
    UNION ALL
    SELECT m.run_day,
           min(m.created_at) - interval '60 minutes',
           max(m.created_at) + interval '60 minutes'
      FROM public.roster_import_movements m
     WHERE m.run_id IS NULL
       -- [C5]/[R2]: only evidence that predates the returns builds a span: a filed return (status_audit_id) never widens or creates one
       AND m.status_audit_id IS NULL
     GROUP BY m.run_day
  ), days AS (
    SELECT s.run_day FROM spans s
    UNION
    SELECT m.run_day FROM public.roster_import_movements m
     -- [C5]/[R2]: nor does a filed return create a run day
     WHERE m.status_audit_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.roster_import_runs r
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
  'Weekly roster import run days with their spread window and time spans (one row per run day and span). Run days = the run_day of every successful roster_import_runs row (ok and finished) + the run_day of every import movement not linked to a failed or unfinished run; a FAILED run (including one closed as stale by begin_roster_import_run()) and an UNFINISHED run (finished_at NULL) are not run days (their span counts for the first successful run on or after them, none yet = dropped; R2-F3); a recorded run spans [started_at, finished_at], or for a run that has not finished [started_at, 6 h after its last sign of life = greatest(started_at, last_activity_at) + 6 h, the idle rule of the recorder and begin_roster_import_run()], movements with no run record span min..max created_at +/- 60 min per run day. Provenance rows of FILED RETURNS (status_audit_id not null) are ignored by both the implicit spans and the run days, so a filed return never creates, widens or moves a span, a run day or a window (C5/R2). Window = greatest(previous run day + 1, floor) .. run day (first run: run day - 6), never before _deployment_stat_zero_floor(); no cap. Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_import_windows() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_import_windows() TO service_role;
-- 3d. _deployment_stat_event_rows(): SPREAD section 7 (read its arm A-D description there) with these differences. Everything not
-- mentioned is verbatim.
--   gm     + is_filed_return (a provenance row with status_audit_id); moved_at from _movement_moved_at(); a filed return's run day is
--          the LATEST run day whose span contains its LINKED flip (the same containment the inferred branch uses, failed/unfinished runs
--          already counted for their adopting run day, [R2]), never the provenance run_day; [F2] a filed return no span can place (an orphan
--          run with only returns, a run before the floor, a re-dated return) is NOT import-dated, so it is an exact movement-in in arm A and
--          creates no window; a filed return of a failed or unfinished run with no retry yet stays pending, like the out-movements of it.
--   A      awol_unverified (D4): moved_at day before reviewed_at day; target_status through the shared map.
--   C      only out-movements: a return (mapped target on_duty / borrowed) is arm D's.
--   D      FILED branch (r_fil: key m:<movement>, movement_id set, moment = moved_at) + INFERRED branch (r_inf: key r:<audit>, every
--          flip linked by status_audit_id dropped unconditionally); the accounted-for rule (r_acc, [C1] [R1] [F5]) on both; then the
--          unchanged same-cycle dedup (reads the candidate's moment and its Manila day), from_day and spread.
--   r      MATERIALIZED (perf only, T6): from_day is computed once per candidate instead of once per spread day row.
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
    SELECT * FROM public._deployment_stat_import_windows()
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
                THEN (SELECT max(w.run_day)
                        FROM win w, public.employees_status_audit fa
                       WHERE fa.id = i.status_audit_id
                         AND fa.changed_at BETWEEN w.span_start AND w.span_end)
                WHEN ir.run_id IS NOT NULL AND NOT (ir.ok AND ir.finished_at IS NOT NULL)
                THEN (SELECT min(o.run_day) FROM public.roster_import_runs o
                       WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= ir.run_day)
                ELSE i.run_day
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
           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.run_day, w.window_start,
           w.run_day AS eff_date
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
       AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements pm WHERE pm.status_audit_id = au.id)
     ORDER BY au.id, w.run_day DESC
  ), r_fil AS (
    -- (D, FILED) the returns the import filed: an import-dated filed return (a span places its linked flip on a run day of a selected
    -- window, [R2]) is a candidate on its own moment, spread exactly like the inferred twin of the same flip. changed_at / audit_day below
    -- are the candidate's MOMENT: here the movement's moved_at (the flip's changed_at for every live and backfilled row).
    SELECT 'm:' || g.id::text AS event_key, g.id AS movement_id,
           g.guard_id, g.prior_status AS old_status, public._movement_target_status(g.movement_type) AS new_status, g.moved_at AS changed_at,
           (g.moved_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, s.run_day, s.window_start,
           g.effective_date AS eff_date
      FROM gm g
      JOIN sel s ON s.run_day = g.import_run_day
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
    SELECT q.event_key, q.movement_id, q.eff_date, q.guard_id, q.old_status, q.new_status, q.run_day, q.window_start,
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
      FROM r_acc q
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
           (10000 / (q.run_day - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.run_day - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.run_day      AS import_run_day,
           q.event_key    AS event_key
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
  'The statistics event expansion for stat days p_from..p_to (NULL = unbounded). Exact movements and sheet-dated exits carry units = 10000; weekly-import out-movements still dated by the import (arm C) and import returns to duty (arm D) are spread over the run window (units sum to 10000 per event, estimated = true, import_run_day = the run). Arm D = FILED returns (the import filed an acknowledged movement for the flip: event_key m:<movement>, movement_id set, placed by the span containing its linked status flip) + INFERRED returns (a no-actor out-status -> on duty flip nobody filed: event_key r:<audit row>, movement_id NULL); a candidate is dropped when ANOTHER applied movement that is not itself a filed return has the same transition and was applied within 2 minutes (moved_at; reviewed_at only for an applied movement that no guard_movement_audit entry ever moved into an applied state). A filed return no span can place, or one a person re-dated, is an exact movement-in on its effective_date. event_key identifies the event (m:<movement>, x:<episode>, r:<audit row>) so callers can count events, not rows. The single source of v_deployment_stat_events and deployment_stat_events_for_day(). Service role only.';

REVOKE ALL ON FUNCTION public._deployment_stat_event_rows(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._deployment_stat_event_rows(date, date) TO service_role;

-- ============================================================================================================
-- 4. The statistics rollup  (D3 section 11 + [C8]/[R4] 1e, D4, [F5], [X2])
-- ============================================================================================================
-- compute_deployment_stats(date) = the 20261103140000 (SPREAD) body verbatim, plus ONLY:
--   * section 11 (deployment_stat_import_state): the batch split no longer depends on whether a movement stands behind the event. A
--     filed return carries a movement_id (event_source 'import'), so the old split (movement_id IS NOT NULL = out-movements) would have
--     filed it under batch_events. batch_returns = distinct import events whose TARGET status is on duty / borrowed (filed + inferred),
--     batch_events = the other import events;
--   * 1e status_change_unfiled ([R4]): a flip is "filed" when (a) an import-filed return is linked to it (status_audit_id), or (b) a movement
--     that is NOT an import-filed return was applied (moved_at, never the mutable reviewed_at) within two minutes, or (c) a currently applied
--     movement that no guard_movement_audit entry ever moved into an applied state was reviewed within two minutes. Import-filed returns never take part in the time rule;
--   * [X2] the two new columns of deployment_stat_import_state, run_span_start / run_span_end: min start / max end of the spans of
--     _deployment_stat_import_windows() that count for the row's run_day (a failed or unfinished run's span counts for its adopting run
--     day, exactly as in the expansion). NULL while awaiting. Written by the same upsert as the rest of the row;
--   * speed only (T6): the day's events are expanded ONCE into v_day_events (jsonb) and sections 1 (its guard), 1a-1c and 1d read them
--     back with jsonb_to_recordset; they used to call deployment_stat_events_for_day(p_date) six times. Same rows, same sums.
-- SECURITY DEFINER, SET search_path = public (the ONLY SET the function carries), owner, grants and COMMENT are carried (hard rules h28, h33).
-- The table keeps its table-level SELECT grant for authenticated and its read policy (USING true), so the two timestamps are readable by
-- exactly the audience that reads the other columns; they hold no personal data. No new grant, no new policy.
ALTER TABLE public.deployment_stat_import_state
  ADD COLUMN IF NOT EXISTS run_span_start timestamptz,
  ADD COLUMN IF NOT EXISTS run_span_end   timestamptz;

COMMENT ON COLUMN public.deployment_stat_import_state.run_span_start IS 'Earliest start of the spans that count for run_day (the same spans the statistics expansion places a return by: each recorded run, a failed or unfinished run counting for the first successful run on or after it, and the implicit min..max created_at +/- 60 min span of movements with no run record): the first moment of the import work the covering run did. NULL while awaiting, or for a day before the first window. Written by compute_deployment_stats().';
COMMENT ON COLUMN public.deployment_stat_import_state.run_span_end IS 'Latest end of the spans that count for run_day (finished_at of a run, 6 h after its last sign of life (last_activity_at, else started_at) for one that has not finished, max created_at + 60 min for the implicit span): the last moment of the import work the covering run did. With run_span_start it bounds "the returns this run filed" (system-filed import movements created inside the span). NULL while awaiting, or for a day before the first window. Written by compute_deployment_stats().';
-- Restated (the wording said the covering run "filed" the status-change movements and "recorded" the returns; the import now files both).
COMMENT ON COLUMN public.deployment_stat_import_state.batch_events IS 'Import events the covering run spread over its window that are NOT returns to duty (distinct event keys whose target status is not on duty / borrowed: the out-movements the import filed); NULL while awaiting.';
COMMENT ON COLUMN public.deployment_stat_import_state.batch_returns IS 'Import events the covering run spread over its window that ARE returns to duty (distinct event keys whose target status is on duty / borrowed): the returns the import FILED as movements plus the returns inferred from a status flip nobody filed. NULL while awaiting.';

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
  v_span_start    timestamptz;
  v_span_end      timestamptz;
  -- The day's events (deployment_stat_events_for_day), expanded ONCE per call (T6 perf): sections 1-1d read them six times, and
  -- every read re-ran the whole expansion. Each section reads them back with jsonb_to_recordset, naming the columns it uses with
  -- the helper's own types (text, uuid, date, integer and boolean round-trip through jsonb unchanged).
  v_day_events    jsonb;
BEGIN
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
    SELECT w.run_day, w.window_start, w.span_start, w.span_end
      INTO v_run_day, v_window_start, v_span_start, v_span_end
      FROM (SELECT iw.run_day, iw.window_start, min(iw.span_start) AS span_start, max(iw.span_end) AS span_end
              FROM _deployment_stat_import_windows() iw
             GROUP BY iw.run_day, iw.window_start) w
     WHERE w.run_day >= p_date
     ORDER BY w.run_day
     LIMIT 1;
    v_awaiting := NOT FOUND;

    IF NOT v_awaiting AND p_date >= v_window_start THEN
      SELECT count(DISTINCT e.event_key) FILTER (WHERE e.target_status IS NULL OR e.target_status NOT IN ('on_duty', 'borrowed')),
             count(DISTINCT e.event_key) FILTER (WHERE e.target_status IN ('on_duty', 'borrowed'))
        INTO v_batch_events, v_batch_returns
        FROM _deployment_stat_event_rows(v_window_start, v_run_day) e
       WHERE e.event_source = 'import'
         AND e.import_run_day = v_run_day;
    ELSE
      v_run_day := NULL;
      v_window_start := NULL;
      v_span_start := NULL;
      v_span_end := NULL;
    END IF;

    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, batch_events, batch_returns, run_span_start, run_span_end, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_batch_events, v_batch_returns, v_span_start, v_span_end, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting       = EXCLUDED.awaiting,
          run_day        = EXCLUDED.run_day,
          window_start   = EXCLUDED.window_start,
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
  'Recomputes every source=''app'' row in deployment_stat_daily for one PHT calendar day and returns the row count. Idempotent (deletes the day''s app rows first); sheet/manual rows for the same day are untouched. Movement metrics count events on the day they happened (deployment_stat_events_for_day / v_deployment_stat_events: effective_date, awol_unverified on expected_return + 1, roster-sheet exit dates for exits with no movement), never on the day they were encoded; what the weekly roster import files (its out-movements and, since 20261105120000, its returns to duty) or only reports as "changed since last time" (a return nobody filed, inferred from the status flip) is SPREAD over the days since the previous import in exact units of 1/10000 and recorded in `estimated`. From 2026-08-13 on a quiet day writes zeros for every movement metric, status_change_unfiled and accessibility_filed (never NULL); before it nothing is written for a day without events. Status changes with no movement behind them are their own metric, status_change_unfiled, on the day they were recorded: a flip is filed when an import-filed return is linked to it (status_audit_id), when a movement that is not an import-filed return was applied (moved_at) within 2 minutes, or when a currently applied movement that no guard_movement_audit entry ever moved into an applied state was reviewed within 2 minutes; an import-filed return never hides an unrelated flip by time. The returns nobody filed are also counted, as estimates, in movement_in: the two overlap. Also emits the movement-derived dims (resigned desirable/undesirable, dismissed may_reapply/blacklisted, suspension 5d/10d/15d/over_15d: answered checkboxes / exact rows only) and, from the floor on, the day''s deployment_stat_import_state row (awaiting, covering run day and window, batch_events = out-movements and batch_returns = returns of the run, run_span_start / run_span_end). Scheduled nightly as deployment-stats-daily, which recomputes a trailing window so late filings land on their day.';

REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;

-- ============================================================================================================
-- 5. The overdue view, the lifecycle guard of a filed return and the open-run RPC  (T4: D7e, D7h, [F6], [F7], [X4])
-- ============================================================================================================
-- 5a. D7e v_overdue_movements. Definition = 20260610160000 (the latest; checked: no later migration replaces it) column for column, with ONE
-- more way to close a leave: an ACKNOWLEDGED assignment_order / on_duty_borrowed filed by the system actor (the import's filed return).
-- Why: the stale-leave sweep (close_stale_leave_returns, 20260709170000) reads this view and files its own 'deployed' assignment order for
-- every guard still listed whose stored status is on_duty. Without this the sweep would file a SECOND order for a guard the import already
-- returned. The sweep's own orders are 'deployed' (not touched by this change), so an app-only leave behaves exactly as before.
-- security_invoker = true and the grants are restated (CREATE OR REPLACE keeps the ACL; the ALTER keeps the option).
CREATE OR REPLACE VIEW public.v_overdue_movements AS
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
        -- D7e: a return the roster import FILED (actor ...0005a5, acknowledged, assignment_order / on_duty_borrowed) closes the leave too,
        -- so the stale-leave sweep stops filing a second order for a guard the import already returned. The sweep's own orders are
        -- 'deployed' (above) and keep closing as before; a cancelled import return (not 'acknowledged') closes nothing.
        OR (r.review_status = 'acknowledged'
            AND r.movement_type IN ('assignment_order', 'on_duty_borrowed')
            AND r.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid)
        -- All other closing types are filed/applied as 'acknowledged'.
        OR (r.review_status = 'acknowledged' AND r.movement_type = ANY (ARRAY[
              'request_back_to_duty', 'awol_confirmed', 'resigned',
              'dismissed', 'deceased', 'backout', 'awol_unverified'
            ]::text[]))
      )
  );;

ALTER VIEW public.v_overdue_movements SET (security_invoker = true);

-- 5b. D7h + [F6] The lifecycle guard of a filed return. A movement the import filed to record a status flip (roster_import_movements.status_audit_id
-- IS NOT NULL) is bookkeeping: the app's cancel / undo / withdraw / flag / "mark deployed" transitions would revert or re-apply the guard's
-- status and detachment (status-transitions.ts) from a row that only records a flip the roster sheet made. So, for every SESSION role - the
-- admin tier included, unlike the cited pattern of 20261104120000 - this trigger refuses any change to what the row says happened and refuses
-- DELETE. Only service_role (server code, rollback and repair tools) and a session with NO JWT claims at all (migrations, the owner's SQL)
-- pass. The JWT role is read from request.jwt.claims (invariant 17: a DEFINER guard cannot use current_user, which is the function owner here);
-- a claims value that is present but has another role (anon, authenticated, a role-less claim) is checked, so the guard fails closed.
--   * refused when OLD.x IS DISTINCT FROM NEW.x: review_status, applied_to_status, guard_id, movement_type, prior_status, prior_detachment_id,
--     detachment_id, borrowed_to_detachment_id ([F7]), submitted_by ([R1-B2]: who filed it - every app reader keys "system-filed" on it, so re-attributing the row would unprotect it). The edit action rewrites every column (actions.ts:845-875): an unchanged value passes,
--     so a notes-only edit is allowed.
--   * notes are editable only while they still start with the import prefix (an edit that removes it would unlink the row from the sheet
--     in every reader that keys on the prefix); effective_date and every other column are free (a re-dated return becomes exact, D3).
--   * DELETE is refused.
-- A detachment deleted from a session role would reach this guard through the ON DELETE SET NULL foreign keys of detachment_id /
-- prior_detachment_id / borrowed_to_detachment_id (the cascade updates the movement as the deleting session); today only migrations delete
-- detachments (no JWT -> exempt), so nothing changes - if that ever moves to a session role, this guard will rightly stop it.
-- Index: roster_import_movements.movement_id is its PRIMARY KEY, so the probe is one index lookup per write by a session role; service_role
-- and no-JWT writes return before it.
-- SECURITY DEFINER because roster_import_movements has no session grant (SPREAD:102-105).
CREATE OR REPLACE FUNCTION public.guard_movement_import_return_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_msg    constant text := 'Recorded by the roster import — correct the roster sheet instead.';
BEGIN
  -- no JWT claims at all (migrations, the owner's SQL) and service_role pass
  IF v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role' THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- only a movement the import filed as a RETURN (it records a status flip); an out-movement or any app movement is not guarded
  IF NOT EXISTS (SELECT 1 FROM public.roster_import_movements i WHERE i.movement_id = OLD.id AND i.status_audit_id IS NOT NULL) THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = '42501';
  END IF;

  IF OLD.review_status               IS DISTINCT FROM NEW.review_status
     OR OLD.applied_to_status        IS DISTINCT FROM NEW.applied_to_status
     OR OLD.guard_id                 IS DISTINCT FROM NEW.guard_id
     OR OLD.movement_type            IS DISTINCT FROM NEW.movement_type
     OR OLD.prior_status             IS DISTINCT FROM NEW.prior_status
     OR OLD.prior_detachment_id      IS DISTINCT FROM NEW.prior_detachment_id
     OR OLD.detachment_id            IS DISTINCT FROM NEW.detachment_id
     OR OLD.borrowed_to_detachment_id IS DISTINCT FROM NEW.borrowed_to_detachment_id
     OR OLD.submitted_by             IS DISTINCT FROM NEW.submitted_by THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = '42501';
  END IF;

  -- notes may be edited while they still start with the import prefix; an edit that drops it (or clears the notes) is refused
  IF OLD.notes LIKE 'Auto-filed by roster reseed%'
     AND (NEW.notes IS NULL OR NEW.notes NOT LIKE 'Auto-filed by roster reseed%') THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.guard_movement_import_return_guard() IS
  'BEFORE UPDATE OR DELETE trigger function on guard_movement_reports (20261105120000, D7h/F6): for a movement the roster import filed as a RETURN (roster_import_movements.status_audit_id not null) every session role - the admin tier included - is refused a change of review_status, applied_to_status, guard_id, movement_type, prior_status, prior_detachment_id, detachment_id, borrowed_to_detachment_id or submitted_by, refused DELETE, and refused a notes edit that drops the import prefix; notes (keeping the prefix) and effective_date stay editable. Passes service_role (JWT role) and a session with no JWT claims (migrations, owner SQL). A detachment delete from a session role would hit it through the ON DELETE SET NULL foreign keys; today only migrations delete detachments. Trigger-only.';

REVOKE EXECUTE ON FUNCTION public.guard_movement_import_return_guard() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.guard_movement_import_return_guard() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_movement_import_return_guard ON public.guard_movement_reports;
CREATE TRIGGER trg_guard_movement_import_return_guard
  BEFORE UPDATE OR DELETE ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_import_return_guard();

-- 5c. [X4] roster_import_open_runs(): the open import runs (finished_at IS NULL) for the dashboard anomaly and the Cron health notice,
-- oldest first, with the moment each last showed life (idle_since = the later of its start and its last touch, the [F3] idle rule). Readable
-- through the signed-in admin's own session only: SECURITY DEFINER because roster_import_runs has no session grant, gated on
-- (SELECT public.is_admin_tier()) inside, and no rows for anyone else (service_role has no auth.uid(), so it reads none).
CREATE OR REPLACE FUNCTION public.roster_import_open_runs()
RETURNS TABLE (run_id bigint, started_at timestamptz, last_activity_at timestamptz, idle_since timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.run_id,
         r.started_at,
         r.last_activity_at,
         greatest(r.started_at, coalesce(r.last_activity_at, r.started_at))
    FROM public.roster_import_runs r
   WHERE r.finished_at IS NULL
     AND (SELECT public.is_admin_tier())
   ORDER BY r.started_at, r.run_id
$$;

COMMENT ON FUNCTION public.roster_import_open_runs() IS
  'The roster import runs that have not finished (finished_at IS NULL), oldest first: run_id, started_at, last_activity_at and idle_since = greatest(started_at, coalesce(last_activity_at, started_at)). Rows only for an admin-tier caller ((SELECT public.is_admin_tier()), the caller''s own session); everyone else, service_role included, gets none. SECURITY DEFINER with a pinned search_path because roster_import_runs has no session grant. EXECUTE for authenticated and service_role (20261105120000, X4).';

REVOKE EXECUTE ON FUNCTION public.roster_import_open_runs() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.roster_import_open_runs() TO authenticated, service_role;

-- 5d. The effect checks of this section: the view kept its invoker option and its grants (a CREATE OR REPLACE VIEW must not widen them).
-- replay-ok: the checks read only the view this migration itself replaces and the system actor's uuid is no production row id; no row of any table is read, so they hold on an empty database.
DO $verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.v_overdue_movements'::regclass AND relkind = 'v'
                    AND reloptions @> ARRAY['security_invoker=true']) THEN
    RAISE EXCEPTION 'v_overdue_movements lost security_invoker';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.v_overdue_movements', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.v_overdue_movements', 'SELECT')
     OR has_table_privilege('anon', 'public.v_overdue_movements', 'SELECT')
     OR has_table_privilege('authenticated', 'public.v_overdue_movements', 'INSERT')
     OR has_table_privilege('authenticated', 'public.v_overdue_movements', 'UPDATE') THEN
    RAISE EXCEPTION 'v_overdue_movements grants changed';
  END IF;
END
$verify$;

-- ============================================================================================================
-- 6. The backfill: file every historical import return since the zero floor  (T5: D6, [F1], [F7], [F8], owner decision Q2 = (a))
-- ============================================================================================================
-- Until migration B the import files nothing for a guard it returns to duty, so the statistics INFER every return from the status
-- flip (arm D, inferred branch). This section files the HISTORICAL ones, so the past and the future look alike: one acknowledged
-- movement of the system actor per flip the statistics still infer over run days on or after the zero floor (2026-08-13), written the
-- way a live chunk writes it and dated where the flip happened. The statistics do not change (the filed return is spread exactly like
-- its inferred twin: section 3); the 1e status_change_unfiled metric stops listing the linked flips.
--
-- THE CANDIDATES (_import_return_candidates, 6a) are EXACTLY the flips the inferred branch of arm D starts from, BEFORE the same-cycle
-- dedup against exact movements-in: a no-actor out-status -> on duty / borrowed audit row, inside a span ([C5] spans) of a run day on
-- or after the floor (the LATEST run day whose span holds it), not accounted for by another applied movement ([C1] [R1] [F5]: same
-- transition, applied within 2 minutes), not yet linked. Why before the dedup: a flip the dedup hides (an exact order of the same leave
-- cycle already counts the guard's return) is filed all the same; the filed return then meets the SAME dedup in section 3, so it counts
-- nothing extra, and the flip is no longer "unfiled" in 1e. The selection is written out here a second time (the expansion's own CTEs
-- carry the per-range pruning the nightly recompute relies on, which a shared function would give up); supabase/tests/
-- deployment_stats_import_returns.test.sql proves the two agree on a rich fixture (the candidates = the expansion's inferred keys plus
-- exactly the dedup-hidden flips) and that filing them changes no statistic.
--
-- WHAT IS FILED (D1's row, with the backfill differences of D6):
--   type          assignment_order, or on_duty_borrowed when the flip went to borrowed (the status map of section 3)
--   created_at / reviewed_at / updated_at   the audit row's changed_at (the flip), so the movement sits in its place in every history list
--   effective_date   the Manila date of the flip: what a live chunk would have written (its run date, R1-B3)
--   detachment_id AND prior_detachment_id   owner decision Q2 = (a): the detachment of the guard's latest OUT-movement created before the
--                 flip that took effect (acknowledged / deployed / borrowed / flagged: the leave this return closes), else the guard's
--                 current employees.detachment_id; neither -> skipped, left inferred (guard_movement_reports.detachment_id is NOT NULL)
--   borrowed_to_detachment_id   = detachment_id for a borrowed return ([F7]: the Borrowed consumers read it)
--   submitted_by / reviewer_id   the system actor; review_status 'acknowledged'; applied_to_status true; prior_status = the flip's old status
--   notes         'Auto-filed by roster reseed (backfilled <Manila date of the backfill> from the status history) - sheet moved status
--                 <old> -> <new>; ...': it STARTS with the live import's exact prefix, so the provenance trigger, the app badge and the
--                 lifecycle guard recognise it, and ends like a live return's notes
-- THE LINK ([F1]): before each INSERT the function sets the transaction-local setting eaglewatch.return_audit_id to the audit id of the
-- flip; roster_import_movement_record() checks it against the movement (same guard, same transition, changed_at = created_at) and links
-- the provenance row (status_audit_id) to its historical run (by created_at) and to its flip. The setting is reset afterwards.
--
-- SIDE EFFECTS - none beyond the three rows per return. The INSERT fires exactly two triggers on guard_movement_reports:
--   trg_guard_movement_audit (AFTER INSERT: one guard_movement_audit row) and trg_roster_import_movement_record (AFTER INSERT, system
--   actor: one roster_import_movements row). The others (trg_guard_movement_import_return_guard BEFORE UPDATE OR DELETE,
--   trg_movement_exit_sub_reason_sync AFTER UPDATE OF exit_sub_reason) never fire on an INSERT; no trigger, rule or policy sits on the two
--   tables those write to; the function writes no employees row (the status and detachment are what the import already applied) and
--   sends nothing: notifications are application-side (lib/movements/submit.ts). The only outside effect is the realtime publication of
--   guard_movement_reports, which the movement queue and roster pages debounce into a refresh; the filed rows are 'acknowledged', so
--   they raise no "new pending movement" toast. pgTAP pins the trigger list and the per-table row counts of a run.

-- 6a. The candidates. INVOKER, STABLE, service_role only.
CREATE OR REPLACE FUNCTION public._import_return_candidates()
RETURNS TABLE (audit_id bigint, employee_id uuid, old_status text, new_status text, changed_at timestamptz, run_day date)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH outs AS (
    -- the 13 statuses the roster import files a movement for (v_out_statuses of _reseed_employees_run)
    SELECT ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                 'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[] AS s
  ), win AS MATERIALIZED (
    SELECT * FROM public._deployment_stat_import_windows()
  )
  SELECT DISTINCT ON (au.id)
         au.id, au.employee_id, au.old_status, au.new_status, au.changed_at, w.run_day
    FROM public.employees_status_audit au
    JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
    CROSS JOIN outs o
   WHERE au.changed_by IS NULL
     AND au.old_status = ANY (o.s)
     AND au.new_status IN ('on_duty', 'borrowed')
     -- run days from the zero floor on only (an earlier run day has an empty window: the statistics place nothing there)
     AND w.run_day >= public._deployment_stat_zero_floor()
     -- not yet filed: no import-filed return is linked to the flip
     AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements pm WHERE pm.status_audit_id = au.id)
     -- not ACCOUNTED FOR (r_acc of section 3, [C1] [R1] [F5]): another applied movement of the guard that is not itself a filed return,
     -- filed from the status the flip left onto the status it entered, applied within 2 minutes of the flip (moved_at; reviewed_at only
     -- for an applied movement no guard_movement_audit entry ever moved into an applied state)
     AND NOT EXISTS (SELECT 1
                       FROM public.guard_movement_reports mv
                       LEFT JOIN public.roster_import_movements mi ON mi.movement_id = mv.id
                      WHERE mv.guard_id = au.employee_id
                        AND mv.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                        AND mi.status_audit_id IS NULL
                        AND mv.prior_status = au.old_status
                        AND public._movement_target_status(mv.movement_type) = au.new_status
                        AND coalesce(public._movement_moved_at(mv.id, mv.created_at, mi.movement_id IS NOT NULL), mv.reviewed_at)
                            BETWEEN au.changed_at - interval '2 minutes' AND au.changed_at + interval '2 minutes')
   -- a flip inside the spans of two run days belongs to the LATER run day: DISTINCT ON keeps the row with the latest run_day (the expansion
   -- restricts its join to the selected windows and so needs the explicit later-span test; here every window is joined)
   ORDER BY au.id, w.run_day DESC
$$;

COMMENT ON FUNCTION public._import_return_candidates() IS
  'The status flips a roster-import return would be filed for (the backfill''s candidates): the inferred candidates of arm D of _deployment_stat_event_rows BEFORE its same-cycle dedup. A no-actor out-status -> on duty / borrowed employees_status_audit row inside a span of _deployment_stat_import_windows() whose latest run day is on or after _deployment_stat_zero_floor(), that no import-filed return is linked to (status_audit_id), and that no other applied movement which is not itself a filed return accounts for (same transition, applied within 2 minutes; moved_at, reviewed_at only for a movement no guard_movement_audit entry ever applied). Returns audit_id, employee_id, old_status, new_status, changed_at and the run day. Read by _backfill_import_returns() and its pgTAP equality proof against the expansion. Service role only.';

REVOKE ALL ON FUNCTION public._import_return_candidates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._import_return_candidates() TO service_role;

-- 6b. The postcondition's subject: every system-actor, import-prefixed, return-shaped movement must carry a status_audit_id. A person who
-- types the prefix is not the system actor; an out-movement (prior_status on_duty) or a lifecycle row of another type is not return-shaped.
-- A cancelled or re-dated filed return stays linked (the link is never edited), so this lists only a return that was filed without one.
CREATE OR REPLACE FUNCTION public._import_returns_without_link()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT m.id
    FROM public.guard_movement_reports m
    LEFT JOIN public.roster_import_movements i ON i.movement_id = m.id
   WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
     AND m.notes LIKE 'Auto-filed by roster reseed%'
     AND m.movement_type IN ('assignment_order', 'on_duty_borrowed')
     AND m.prior_status = ANY (ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                                     'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                                     'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[])
     AND i.status_audit_id IS NULL
   ORDER BY m.id
$$;

COMMENT ON FUNCTION public._import_returns_without_link() IS
  'The ids of the return-shaped movements of the roster import (system actor ...0005a5, notes starting "Auto-filed by roster reseed", type assignment_order / on_duty_borrowed, prior_status one of the 13 out-statuses) that have no status_audit_id: none may exist once migration 20261105120000 is applied (the F8 postcondition). Service role only.';

REVOKE ALL ON FUNCTION public._import_returns_without_link() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._import_returns_without_link() TO service_role;

-- 6c. The backfill. SECURITY DEFINER (it inserts system-actor movements; the provenance table has no session grant), pinned search_path,
-- EXECUTE for service_role only. Idempotent: a filed flip is linked and no longer a candidate; a skipped one is skipped again.
-- Returns {filed, skipped_no_detachment, inferred_left, out_of_span_linked}:
--   filed                  returns filed by THIS call
--   skipped_no_detachment  candidates of this call with no detachment to file under (they stay inferred)
--   inferred_left          candidates still unfiled AFTER the call (a fresh read of the candidates; pre-dedup, so it can exceed the number of
--                          inferred events the statistics show); on a clean run = skipped_no_detachment
--   out_of_span_linked     linked filed returns (all of them, not just this call's) whose flip lies in NO span ([F2]); the backfill files
--                          none (its candidates are inside spans), a live run of migration B can. Expected 0 on prod.
CREATE OR REPLACE FUNCTION public._backfill_import_returns()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';
  c_outs         constant text[] := ARRAY['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave',
                                          'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
                                          'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']::text[];
  v_today        constant text   := to_char((now() AT TIME ZONE 'Asia/Manila')::date, 'YYYY-MM-DD');
  v_filed        integer := 0;
  v_skipped      integer := 0;
  v_left         integer;
  v_out_of_span  integer;
  r              record;
BEGIN
  -- The candidates are read once, by a cursor opened before the first insert: nothing this loop files can change which flips it visits.
  FOR r IN
    SELECT c.audit_id, c.employee_id, c.old_status, c.new_status, c.changed_at,
           coalesce(
             -- Q2 (a): the detachment of the leave this return closes: the guard's latest OUT-movement created before the flip that took effect
             (SELECT m.detachment_id
                FROM public.guard_movement_reports m
               WHERE m.guard_id = c.employee_id
                 AND m.movement_type = ANY (c_outs)
                 AND m.review_status IN ('acknowledged', 'deployed', 'borrowed', 'flagged')
                 AND m.created_at < c.changed_at
               ORDER BY m.created_at DESC, m.id DESC
               LIMIT 1),
             -- else where the guard is now
             (SELECT e.detachment_id FROM public.employees e WHERE e.id = c.employee_id)) AS det
      FROM public._import_return_candidates() c
     ORDER BY c.audit_id
  LOOP
    -- no detachment to file under: stays inferred (guard_movement_reports.detachment_id is NOT NULL)
    IF r.det IS NULL THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    -- [F1] name the flip this return records; roster_import_movement_record() turns the setting into the provenance link (or raises)
    PERFORM set_config('eaglewatch.return_audit_id', r.audit_id::text, true);

    INSERT INTO public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, borrowed_to_detachment_id,
      notes, created_at, updated_at
    ) VALUES (
      r.employee_id,
      CASE r.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END,
      r.det,
      (r.changed_at AT TIME ZONE 'Asia/Manila')::date,
      c_system_actor, 'acknowledged', c_system_actor, r.changed_at, true,
      r.old_status, r.det,
      CASE WHEN r.new_status = 'borrowed' THEN r.det END,
      'Auto-filed by roster reseed (backfilled ' || v_today || ' from the status history) — sheet moved status '
        || r.old_status || ' → ' || r.new_status
        || '; sheet carries no dates, effective date = reseed run date',
      r.changed_at, r.changed_at
    );
    v_filed := v_filed + 1;
  END LOOP;
  PERFORM set_config('eaglewatch.return_audit_id', '', true);

  SELECT count(*)::integer INTO v_left FROM public._import_return_candidates();

  WITH win AS MATERIALIZED (SELECT * FROM public._deployment_stat_import_windows())
  SELECT count(*)::integer
    INTO v_out_of_span
    FROM public.roster_import_movements i
    JOIN public.employees_status_audit fa ON fa.id = i.status_audit_id
   WHERE NOT EXISTS (SELECT 1 FROM win w WHERE fa.changed_at BETWEEN w.span_start AND w.span_end);

  RETURN jsonb_build_object(
    'filed', v_filed,
    'skipped_no_detachment', v_skipped,
    'inferred_left', v_left,
    'out_of_span_linked', v_out_of_span);
END;
$$;

COMMENT ON FUNCTION public._backfill_import_returns() IS
  'One-time (idempotent) backfill of the roster import''s returns to duty (20261105120000, D6): files one acknowledged system-actor movement per candidate flip of _import_return_candidates() (the inferred arm-D flips since the zero floor, before the same-cycle dedup), created and reviewed at the flip, effective on its Manila date, under the detachment of the guard''s latest taken-effect OUT-movement before the flip (owner decision Q2 a) else the guard''s current detachment (none: skipped, stays inferred), borrowed returns also borrowed_to_detachment_id; notes start with "Auto-filed by roster reseed". Sets eaglewatch.return_audit_id per row so roster_import_movement_record() links each to its flip, and resets it. Writes no employees row. Returns jsonb {filed, skipped_no_detachment, inferred_left, out_of_span_linked}. SECURITY DEFINER, pinned search_path, EXECUTE for service_role only.';

REVOKE EXECUTE ON FUNCTION public._backfill_import_returns() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public._backfill_import_returns() TO service_role;

-- ============================================================================================================
-- 7. The one-time call, the postconditions and the recompute  (T5: D6, [F2], [F8])
-- ============================================================================================================
-- 7a. Before the backfill: no legacy return-shaped system movement without a link may exist (the recorder would have refused one, so one
-- can only be older than this migration). On production this is confirmed read-only beforehand; here it aborts loudly instead of letting
-- the postcondition below trip after the filing.
-- replay-ok: the check raises only when a row EXISTS (count > 0), never on an empty table, and the system actor's uuid is no production row id; the replay (empty database) passes it.
DO $legacy$
DECLARE
  v_legacy integer;
BEGIN
  SELECT count(*) INTO v_legacy FROM public._import_returns_without_link();
  IF v_legacy > 0 THEN
    RAISE EXCEPTION 'stats_import_files_returns: % system-filed import return(s) older than this migration have no status_audit_id; the backfill cannot link them (see public._import_returns_without_link())', v_legacy;
  END IF;
END
$legacy$;

-- 7b. The backfill, once. The summary goes to the migration log (RAISE NOTICE): the production rehearsal (BEGIN ... ROLLBACK) reads
-- filed / skipped / inferred-left from it, and the [F2] count, which is expected to be 0.
-- replay-ok: no assertion and no RAISE EXCEPTION; on an empty database the backfill finds no candidate and files nothing.
DO $backfill$
DECLARE
  v_summary jsonb;
BEGIN
  v_summary := public._backfill_import_returns();
  RAISE NOTICE 'stats_import_files_returns backfill: %', v_summary;
  RAISE NOTICE 'stats_import_files_returns backfill: linked returns outside every span ([F2], expected 0): %', v_summary ->> 'out_of_span_linked';
END
$backfill$;

-- 7c. [F8] The postconditions, over ALL such rows (not just the ones the backfill filed): every system-actor, import-prefixed,
-- return-shaped movement has a status_audit_id; every link is this guard's flip with the movement's transition at its created_at; the
-- new functions carry the intended privileges (service_role only).
-- replay-ok: the data checks raise only when a violating row EXISTS (count > 0), never on an empty table; the privilege checks read pg_proc, which the replay builds.
DO $verify_returns$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_unlinked integer;
  v_mislinked integer;
  v_fn text;
BEGIN
  SELECT count(*) INTO v_unlinked FROM public._import_returns_without_link();
  IF v_unlinked > 0 THEN
    problems := problems || (v_unlinked || ' system-filed import return(s) have no status_audit_id')::text;
  END IF;

  SELECT count(*) INTO v_mislinked
    FROM public.roster_import_movements i
    JOIN public.guard_movement_reports m ON m.id = i.movement_id
    LEFT JOIN public.employees_status_audit a ON a.id = i.status_audit_id
   WHERE i.status_audit_id IS NOT NULL
     AND (a.id IS NULL
          OR a.employee_id IS DISTINCT FROM m.guard_id
          OR a.old_status  IS DISTINCT FROM m.prior_status
          OR a.new_status  IS DISTINCT FROM CASE m.movement_type WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE 'on_duty' END
          OR a.changed_at  IS DISTINCT FROM m.created_at);
  IF v_mislinked > 0 THEN
    problems := problems || (v_mislinked || ' import return(s) are linked to a status flip that is not theirs')::text;
  END IF;

  FOREACH v_fn IN ARRAY ARRAY['public._backfill_import_returns()', 'public._import_return_candidates()', 'public._import_returns_without_link()'] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = v_fn::regprocedure AND x.grantee = 0) THEN
      problems := problems || (v_fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public._backfill_import_returns()'::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public']) THEN
    problems := problems || '_backfill_import_returns() is not SECURITY DEFINER with a pinned search_path'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'stats_import_files_returns postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_returns$;

-- 7d. Recompute the zero-filled era so the numbers reflect the linked flips (status_change_unfiled drops by the returns now filed;
-- movement_in/out are unchanged by construction). compute_deployment_stats is idempotent per day and sheet/manual rows survive. Floor
-- (2026-08-13) to yesterday PHT, exactly as 20261103140000 does it: days before the floor are untouched.
-- replay-ok: pure recompute — no prod-keyed ids, no assertions, no RAISE; on an empty database every day writes only its zero rows and the loop completes silently.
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
