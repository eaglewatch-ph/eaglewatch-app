-- R6-B1 + R7-B1 + R8-B1 (auto-close of ended stores, PR #1773): the nightly close never waits on a guard or store row, re-checks staffing,
-- and closes nothing until the writer-side closed-store guard (#1803) is installed.
-- Supersedes the BODY of public.auto_close_ended_detachment(uuid, date) from 20261110140000_detachment_auto_close.sql (already applied
-- on production; that file is not edited). Everything not named below is the 20261110140000 body verbatim: SECURITY INVOKER,
-- VOLATILE, search_path = public, pg_temp, plan_cache_mode = force_custom_plan, EXECUTE for postgres + service_role only (restated
-- below, h28 / h33); the one new SET is lock_timeout = '5s'.
--
-- LOCK ORDER. (1) the store-group advisory lock, only when a gapless client exists (same condition and key as set_detachment_status,
-- 20261012120000; transaction-level advisory locks are re-entrant, so the nested set_detachment_status re-takes it for free; reversing
-- the order deadlocks against a manual status change); (2) the store's employees rows FOR SHARE NOWAIT, ORDER BY id; (3) the detachment
-- row FOR UPDATE NOWAIT; (4) the covering payroll-period rows FOR SHARE (hold 8; a reopen UPDATE waits for our commit, one that
-- committed first is seen); (5) the store's IDOF rows FOR SHARE, the LAST wait (a later extension waits for our commit); then the
-- nested set_detachment_status (re-locks the detachment row we already own, no wait). Every row-lock read is ORDER BY id.
--
-- WHY NOWAIT (R7-B1, owner review). A plain FOR SHARE on the employees rows, then a wait, made the cron one side of a deadlock with
-- interactive writers: bulk_apply_guard_movement locks guards FOR UPDATE in the CALLER's order, and a multi-row
-- UPDATE employees ... WHERE detachment_id = S locks in scan order, so two of them (or a writer and the cron) can wait on each other in
-- a cycle, and Postgres aborts one after 1 s with 40P01 - possibly an admin's 200-guard bulk action. The other cycle: a writer that
-- moved or inserted a guard onto S already holds FOR KEY SHARE on the store row (employees.detachment_id REFERENCES detachments(id),
-- 010_unified_employees.sql:51), then locks a guard of S that the cron holds FOR SHARE while the cron waits for FOR UPDATE on S. So the
-- cron never WAITS on an employees or detachments row: any conflicting lock (an uncommitted write of a guard of S, a writer's
-- FOR KEY SHARE on S, a manual status change mid-flight) raises lock_not_available (55P03) immediately, the function closes NOTHING
-- and answers held / hold key 'busy', and the runner (auto-close-run) counts it under heldAtCommit and retries on the next nightly run.
-- A cron that never waits on those rows cannot be part of a cycle and always yields to interactive writers. Only these two lock
-- statements sit in the narrow BEGIN ... EXCEPTION WHEN lock_not_available block, so every other error still rolls the call back.
-- What still waits (bounded by lock_timeout = '5s', 55P03 = the call rolls back, nothing closed, the runner counts an error and
-- retries): the advisory lock (held while we hold nothing else, so no cycle through us), the payroll-period rows and the IDOF rows.
-- Those two are read while we hold the store's employees and detachment locks, so a writer that holds a period or IDOF row and then
-- writes a guard onto S can still form a cycle with us; Postgres resolves it in a second or so by aborting whichever session's
-- deadlock timer fires first. That is usually ours (the cron typically starts waiting first, and then the cron retries, arm "(e)"),
-- but not always: if the writer begins waiting on S before we reach the period/IDOF read, the writer is the one aborted (40P01).
-- No current writer has that shape (period/IDOF row first, then S); a new one would need its own retry.
--
-- WHAT THE LOCKS GUARANTEE. Hold 4 (guards_posted) and the re-check read the guards' status after the locks above. A writer of a guard
-- already on S (gm_commit_transition and every employee writer lock the employees row FOR UPDATE first) either committed before our
-- read (seen) or conflicts with our FOR SHARE (we answer busy). A guard moving or inserted ONTO S whose UPDATE/INSERT ran before our
-- FOR UPDATE holds FOR KEY SHARE on S, so our detachment lock fails (busy) - or it committed and hold 4 sees it. Nothing that
-- conflicts can commit during the later waits, so the staffing re-check after the final IDOF read (R6-B1: hold 4's exact predicate and
-- status list, parity-tested twice in lib/detachments/__tests__/auto-close-sql-parity.test.ts) is DEFENCE IN DEPTH today: it covers any
-- writer that bypasses the FK / row locks (arm "(e)" drops the FK to prove it still bites). The hold ORDER is unchanged.
-- Global lock order, no cycle through the cron: employees row -> detachment row (the movement funnel: guard row FOR UPDATE, then - once
-- #1803 lands - the destination store FOR SHARE inside gm_closed_store_conflict, then the movement row; no advisory lock, read in
-- 20261108120200 and in #1803's 20261111210000); the cron takes the same order and never waits on either.
--
-- WRITER-GUARD GATE (R8-B1). Our locks make a writer WAIT, they do not stop it afterwards. A move of a guard onto S (or an INSERT of a
-- guard with detachment_id = S, e.g. 20261006200000:155) whose write ran BEFORE our FOR UPDATE makes us answer busy (the FOR KEY SHARE
-- it holds conflicts with our lock) or, once committed, is seen by hold 4. One that runs AFTER our lock waits for our commit and, with
-- nothing else in the way, still lands an ACTIVE guard on the now terminated store: the FK only checks that the store row exists. The
-- fix lives in the writer: #1803's public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) takes FOR SHARE on the destination
-- store, re-reads it after the wait and refuses a move onto a terminated store. Merge order of #1803 and this migration is not
-- guaranteed, so the function checks first (before taking any lock): while the writer-side guard is not fully in place it answers held /
-- hold key 'writer_guard_missing' for EVERY store and closes nothing (the runner stops at the first such answer and reports it once).
-- "Fully in place" (#1830, R9-F2) is three facts, not one: gm_closed_store_conflict exists AND the bodies of gm_commit_transition(jsonb)
-- and gm_file_movement(jsonb) - the movement funnel's two writers - both reference it (pg_proc.prosrc). The helper alone is not enough:
-- #1803's runbook reverts gm_file_movement and gm_commit_transition FIRST and drops the helper LAST, so a rollback that pauses between
-- those steps leaves the helper present with unguarded writers. A missing writer function counts as missing too.
--
-- BODY MARKER (R9-F1). The gate above exists only in THIS body, and production already holds the 20261110140000 body under the same name
-- and argument list (no gate, no NOWAIT locks, no staffing re-check). If the code deployed before this migration is applied, the nightly
-- runner would drive that old body and close stores with the kill switch defaulting ON. So this migration also installs
-- public.detachment_auto_close_body_version() (service_role only); the runner (lib/detachments/auto-close-run.ts, step 1b)
-- requires it before its close loop and, when it is missing or < 2, closes nothing and reports the run degraded. The marker DERIVES its
-- answer from the installed body (R10-F1): 2 only when pg_proc.prosrc of auto_close_ended_detachment(uuid, date) contains the gate's
-- literal answer 'writer_guard_missing'::text (the shape the postcondition and the parity test also pin; the bare words in a comment do not count), else 1 (also 1 when the function is missing: fail-closed). A constant would keep answering 2 after
-- an operator re-installed the 20261110140000 body and the runner would drive the unguarded body.
--
-- ROLLBACK (R10-F1). Drop public.detachment_auto_close_body_version() FIRST, then restore the 20261110140000 body of
-- auto_close_ended_detachment(uuid, date). With the marker gone the runner (step 1b) closes nothing and reports the run degraded for the
-- whole window in which the old body is being put back. The derived marker makes this order belt-and-braces: a restored old body
-- answers 1 even if the marker is still there, so the runner refuses it either way.
-- With the gate, the "move after our lock lands a guard on a terminated store" exposure is closed for the movement funnel (arm "(d)").
-- Still open, and the same exposure as a manual close today: the writers that do not call the helper yet (bulk apply / undo, HR forms,
-- cron materialize, AWOL apply / revert, ...) - PR 3b; the closed-store-active-guards anomaly surfaces a store that ends up that way.
-- Also unchanged: the IDOF row lock covers the rows that exist, the INSERT of a brand-new IDOF row is not blocked, and an extension
-- that commits after our commit lands on an already terminated store.
CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
RETURNS TABLE (outcome text, hold_key text, batch_id uuid)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET plan_cache_mode = force_custom_plan
SET lock_timeout = '5s'
AS $$
#variable_conflict use_column
DECLARE
  v_today     date := public.detachment_today_pht();
  v_det       record;
  v_rows      int;
  v_open      int;
  v_last      date;
  v_rows2     int;
  v_open2     int;
  v_last2     date;
  v_hist_at   timestamptz;
  v_periods   text[];
  v_batch     uuid;
  v_changed   int;
BEGIN
  IF p_id IS NULL OR p_expected_last_end IS NULL THEN
    RETURN QUERY SELECT 'held'::text, 'not_candidate'::text, NULL::uuid; RETURN;
  END IF;

  -- Writer-guard gate (R8-B1 + #1830), before ANY lock: the closed-store check on the writer side must exist AND be wired into both
  -- movement writers (see WRITER-GUARD GATE above).
  IF to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NULL
     OR to_regprocedure('public.gm_commit_transition(jsonb)') IS NULL
     OR to_regprocedure('public.gm_file_movement(jsonb)') IS NULL
     OR EXISTS (SELECT 1 FROM pg_proc p
                WHERE p.oid IN (to_regprocedure('public.gm_commit_transition(jsonb)')::oid, to_regprocedure('public.gm_file_movement(jsonb)')::oid)
                  AND p.prosrc NOT LIKE '%gm_closed_store_conflict%') THEN
    RETURN QUERY SELECT 'held'::text, 'writer_guard_missing'::text, NULL::uuid; RETURN;
  END IF;

  -- Lock order (R3-2): advisory lock, THEN the row.
  IF EXISTS (SELECT 1 FROM public.clients c WHERE c.gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  -- R7-B1: the store's guards FOR SHARE NOWAIT (id order), THEN the detachment row FOR UPDATE NOWAIT: the funnel's employees ->
  -- detachment order, and never a wait. Anything that conflicts (a guard of this store being written, a writer's FOR KEY SHARE on the
  -- store) means the store is being edited right now: close nothing, answer held 'busy', the next nightly run looks again. Only these
  -- two statements are inside the handler, so every other error still rolls the whole call back.
  BEGIN
    PERFORM 1 FROM (SELECT e.id FROM public.employees e WHERE e.detachment_id = p_id ORDER BY e.id FOR SHARE NOWAIT) l;
    SELECT d.id, d.status, d.is_main_office, d.start_date, d.batch_id INTO v_det
      FROM public.detachments d WHERE d.id = p_id FOR UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN QUERY SELECT 'held'::text, 'busy'::text, NULL::uuid; RETURN;
  END;

  -- Candidate rules 1-3, re-judged on the locked row.
  IF NOT FOUND OR v_det.status NOT IN ('operational', 'single_post') THEN
    RETURN QUERY SELECT 'held'::text, 'not_candidate'::text, NULL::uuid; RETURN;
  END IF;
  SELECT count(*), count(*) FILTER (WHERE i.end_date IS NULL OR i.end_date >= v_today), max(i.end_date)
    INTO v_rows, v_open, v_last
    FROM public.idof_entries i WHERE i.detachment_id = p_id;
  IF v_rows = 0 OR v_open > 0 THEN
    RETURN QUERY SELECT 'held'::text, 'not_candidate'::text, NULL::uuid; RETURN;
  END IF;
  IF v_last IS DISTINCT FROM p_expected_last_end THEN
    RETURN QUERY SELECT 'held'::text, 'stale'::text, NULL::uuid; RETURN;
  END IF;

  -- Hold 2 main_office.
  IF v_det.is_main_office THEN
    RETURN QUERY SELECT 'held'::text, 'main_office'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 3 live_subs.
  IF EXISTS (SELECT 1 FROM public.detachments s WHERE s.parent_detachment_id = p_id AND s.status <> 'terminated') THEN
    RETURN QUERY SELECT 'held'::text, 'live_subs'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 4 guards_posted (EMPLOYEE_INACTIVE_STATUSES; a NULL status counts as posted — the stricter side).
  IF EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = p_id
             AND (e.status IS NULL OR e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))) THEN
    RETURN QUERY SELECT 'held'::text, 'guards_posted'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 4b guard_on_loan: one of this store's guards is out on a borrowed-duty loan that is APPLIED and not yet returned
  -- (employees.detachment_id already points at the borrower, prior_detachment_id is this store, returned_at not yet set).
  -- Every review_status that applies a loan counts (R2-B1): 'borrowed' (confirmed), 'flagged' (pending/needs_review -> flagged
  -- applies like acknowledge, and flagged -> pending/cancelled/withdrawn sends the guard back here) and 'acknowledged' (an old
  -- row may sit there and a cancel / undo reverts it; the roster reseed files this shape too, see the next paragraph).
  -- cron_return_due_borrowed, a backout or such a revert puts the guard back here whatever this store's status, expected_return
  -- included or not. Cancelled / withdrawn / pending / needs_review loans are not applied.
  -- R3-F1: NOT a loan the roster / stats import filed as a RETURN (roster_import_movements.status_audit_id, the marker behind
  -- isSystemFiledImportReturn; the import's filed returns are acknowledged, applied, never returned_at). Nothing can end such a
  -- hold: returned_at is written only for review_status 'borrowed', and the lifecycle trigger (20261105120000, D7h/F6) refuses
  -- every session role a change of review_status / applied_to_status / prior_detachment_id on it, so the row can never revert the
  -- guard onto this store either. roster_import_movements is service_role-readable (the only caller of this INVOKER function).
  IF EXISTS (SELECT 1 FROM public.guard_movement_reports m
              WHERE m.movement_type = 'on_duty_borrowed' AND m.applied_to_status = true
                AND m.review_status IN ('borrowed', 'flagged', 'acknowledged')
                AND m.returned_at IS NULL AND m.prior_detachment_id = p_id
                AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements i
                                 WHERE i.movement_id = m.id AND i.status_audit_id IS NOT NULL)) THEN
    RETURN QUERY SELECT 'held'::text, 'guard_on_loan'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 4c movement_disputed (R2-F1): a FLAGGED movement is applied (flag applies for every movement type) and every exit from
  -- flagged (-> pending / cancelled / withdrawn) reverts it, writing the guard back with the prior status (and, for an assignment
  -- order or a loan, the prior store). So a flagged, applied movement can put a not-inactive guard back on this store after it is
  -- closed: (a) an assignment order or loan whose prior store is this one (the loan already held above unless it was returned);
  -- (b) any other type whose guard still sits on this store (a flagged resignation / backout / dismissal / awol_permanent has
  -- already made that guard inactive, so hold 4 does not see it), unless the snapshot status is itself inactive (a NULL snapshot
  -- counts as not inactive, the stricter side).
  IF EXISTS (SELECT 1 FROM public.guard_movement_reports m
              WHERE m.review_status = 'flagged' AND m.applied_to_status = true
                AND NOT (m.movement_type = 'on_duty_borrowed' AND m.returned_at IS NULL AND m.prior_detachment_id = p_id)
                AND ((m.movement_type IN ('assignment_order', 'on_duty_borrowed') AND m.prior_detachment_id = p_id)
                  OR (m.movement_type NOT IN ('assignment_order', 'on_duty_borrowed')
                      AND (m.prior_status IS NULL OR m.prior_status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
                      AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = m.guard_id AND e.detachment_id = p_id)))) THEN
    RETURN QUERY SELECT 'held'::text, 'movement_disputed'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 5 incoming: (a) a not-yet-materialized transfer naming this store as destination (any start date, the subject
  -- guard not permanently out — the materializer's own test, 20260812170000), (b) an unapplied assignment order or
  -- borrowed-duty movement still in the review queue.
  IF EXISTS (
       SELECT 1 FROM public.guard_requests g
         JOIN public.employees e ON e.id = g.subject_guard_id
        WHERE g.request_type = 'transfer' AND g.status IN ('approved', 'pending', 'flagged')
          AND g.materialized_movement_id IS NULL AND g.admin_assigned_detachment_id = p_id
          AND NOT public.is_permanent_out_status(e.status))
     OR EXISTS (
       SELECT 1 FROM public.guard_movement_reports m
        WHERE m.review_status IN ('pending', 'needs_review') AND m.applied_to_status = false
          AND ((m.movement_type = 'assignment_order' AND m.detachment_id = p_id)
            OR (m.movement_type = 'on_duty_borrowed' AND m.borrowed_to_detachment_id = p_id))) THEN
    RETURN QUERY SELECT 'held'::text, 'incoming'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 6 reactivated_after: the newest status-history row (INSERTs write history too) is dated, in PHT, after the last day.
  SELECT h.changed_at INTO v_hist_at FROM public.detachment_status_history h
    WHERE h.detachment_id = p_id ORDER BY h.changed_at DESC, h.id DESC LIMIT 1;
  IF v_hist_at IS NOT NULL AND (v_hist_at AT TIME ZONE 'Asia/Manila')::date > v_last THEN
    RETURN QUERY SELECT 'held'::text, 'reactivated_after'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 7 starts_after.
  IF v_det.start_date IS NOT NULL AND v_det.start_date > v_last THEN
    RETURN QUERY SELECT 'held'::text, 'starts_after'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 8 period_unknown / period_open (R3-1): the row's CURRENT batch (the row lock stops a re-batch), then the covering
  -- period FOR SHARE. No batch, no covering row, or more than one → unknown; not closed → open.
  IF v_det.batch_id IS NULL THEN
    RETURN QUERY SELECT 'held'::text, 'period_unknown'::text, NULL::uuid; RETURN;
  END IF;
  SELECT array_agg(s.status) INTO v_periods FROM (
    SELECT pp.status FROM public.payroll_periods pp
     WHERE pp.batch_id = v_det.batch_id AND pp.start_date <= v_last AND pp.end_date >= v_last
     ORDER BY pp.id FOR SHARE) s;
  IF v_periods IS NULL OR cardinality(v_periods) <> 1 THEN
    RETURN QUERY SELECT 'held'::text, 'period_unknown'::text, NULL::uuid; RETURN;
  END IF;
  IF v_periods[1] IS DISTINCT FROM 'closed' THEN
    RETURN QUERY SELECT 'held'::text, 'period_open'::text, NULL::uuid; RETURN;
  END IF;

  -- Final IDOF judgement (R1-B1): re-read the store's IDOF rows FOR SHARE now that every lock wait is behind us. Read Committed
  -- re-evaluates a row an extension just committed, so it is seen here; a later UPDATE waits for our commit.
  SELECT count(*), count(*) FILTER (WHERE r.end_date IS NULL OR r.end_date >= v_today), max(r.end_date)
    INTO v_rows2, v_open2, v_last2
    FROM (SELECT i.end_date FROM public.idof_entries i WHERE i.detachment_id = p_id ORDER BY i.id FOR SHARE) r;
  IF v_rows2 = 0 OR v_open2 > 0 THEN
    RETURN QUERY SELECT 'held'::text, 'not_candidate'::text, NULL::uuid; RETURN;
  END IF;
  IF v_last2 IS DISTINCT FROM v_last THEN
    RETURN QUERY SELECT 'held'::text, 'stale'::text, NULL::uuid; RETURN;
  END IF;
  -- Staffing re-check (R6-B1): hold 4 again, after the last lock wait. Same status list as hold 4 (parity-tested twice in
  -- lib/detachments/__tests__/auto-close-sql-parity.test.ts); a guard activated while we waited is seen here.
  IF EXISTS (SELECT 1 FROM public.employees e WHERE e.detachment_id = p_id
             AND (e.status IS NULL OR e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))) THEN
    RETURN QUERY SELECT 'held'::text, 'guards_posted'::text, NULL::uuid; RETURN;
  END IF;

  -- Close it through the existing function (unchanged), guarded by the status we locked.
  SELECT s.batch_id, s.changed INTO v_batch, v_changed
    FROM public.set_detachment_status(ARRAY[p_id], 'terminated', v_last, NULL, NULL, v_det.status) s;
  IF v_changed IS DISTINCT FROM 1 THEN
    RETURN QUERY SELECT 'held'::text, 'stale'::text, NULL::uuid; RETURN;
  END IF;
  INSERT INTO public.detachment_auto_closures (detachment_id, batch_id, previous_status, last_end)
  VALUES (p_id, v_batch, v_det.status, v_last);
  RETURN QUERY SELECT 'closed'::text, NULL::text, v_batch;
END $$;
REVOKE EXECUTE ON FUNCTION public.auto_close_ended_detachment(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auto_close_ended_detachment(uuid, date) TO service_role;

-- R9-F1 / R10-F1: the body marker, derived from the installed body (pg_proc is readable by every role, so SECURITY INVOKER suffices). Bump the number whenever a later migration replaces the body with one the runner must not run without.
CREATE OR REPLACE FUNCTION public.detachment_auto_close_body_version()
RETURNS int
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.auto_close_ended_detachment(uuid,date)')::oid
      AND strpos(p.prosrc, '''writer_guard_missing''::text') > 0
  ) THEN 2 ELSE 1 END
$$;
COMMENT ON FUNCTION public.detachment_auto_close_body_version() IS
  'Version of the INSTALLED auto_close_ended_detachment body, derived from pg_proc.prosrc: 2 = it carries the writer-guard gate (hold key writer_guard_missing; with the NOWAIT locks + staffing re-check of 20261111230000), 1 = anything else, including a missing function. The nightly runner refuses to close anything while this is missing or < 2.';
REVOKE ALL ON FUNCTION public.detachment_auto_close_body_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_auto_close_body_version() TO service_role;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure := to_regprocedure('public.auto_close_ended_detachment(uuid,date)');
  v_cfg text[];
  v_src text;
  v_mk regprocedure := to_regprocedure('public.detachment_auto_close_body_version()');
  v_mkcfg text[];
BEGIN
  -- R9-F1: the body marker the runner requires.
  IF v_mk IS NULL THEN
    problems := problems || format('function detachment_auto_close_body_version() is missing');
  ELSE
    SELECT p.proconfig INTO v_mkcfg FROM pg_proc p WHERE p.oid = v_mk::oid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = v_mk::oid) THEN problems := problems || format('detachment_auto_close_body_version must be SECURITY INVOKER'); END IF;
    IF (SELECT provolatile FROM pg_proc WHERE oid = v_mk::oid) <> 's' THEN problems := problems || format('detachment_auto_close_body_version must be STABLE'); END IF;
    IF v_mkcfg IS NULL OR NOT (v_mkcfg @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('detachment_auto_close_body_version search_path is not pinned (%s)', coalesce(array_to_string(v_mkcfg, ','), 'none'));
    END IF;
    IF has_function_privilege('anon', v_mk, 'EXECUTE') THEN problems := problems || format('anon can EXECUTE detachment_auto_close_body_version'); END IF;
    IF has_function_privilege('authenticated', v_mk, 'EXECUTE') THEN problems := problems || format('authenticated can EXECUTE detachment_auto_close_body_version'); END IF;
    IF NOT has_function_privilege('service_role', v_mk, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE detachment_auto_close_body_version'); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = v_mk::oid AND a.grantee = 0) THEN
      problems := problems || format('PUBLIC can EXECUTE detachment_auto_close_body_version');
    END IF;
    IF public.detachment_auto_close_body_version() IS DISTINCT FROM 2 THEN problems := problems || format('detachment_auto_close_body_version() must return 2'); END IF;
  END IF;
  IF v_fn IS NULL THEN
    problems := problems || format('function auto_close_ended_detachment(uuid,date) is missing');
  ELSE
    SELECT p.proconfig, p.prosrc INTO v_cfg, v_src FROM pg_proc p WHERE p.oid = v_fn::oid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('auto_close_ended_detachment must be SECURITY INVOKER'); END IF;
    IF (SELECT provolatile FROM pg_proc WHERE oid = v_fn::oid) <> 'v' THEN problems := problems || format('auto_close_ended_detachment must be VOLATILE'); END IF;
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('search_path is not pinned (%s)', coalesce(array_to_string(v_cfg, ','), 'none'));
    END IF;
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['plan_cache_mode=force_custom_plan']) THEN
      problems := problems || format('plan_cache_mode is not pinned (%s)', coalesce(array_to_string(v_cfg, ','), 'none'));
    END IF;
    IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN problems := problems || format('anon can EXECUTE auto_close_ended_detachment'); END IF;
    IF has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN problems := problems || format('authenticated can EXECUTE auto_close_ended_detachment'); END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE auto_close_ended_detachment'); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = v_fn::oid AND a.grantee = 0) THEN
      problems := problems || format('PUBLIC can EXECUTE auto_close_ended_detachment');
    END IF;
    IF position('pg_advisory_xact_lock(hashtext(''store_group_renumber''))' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its advisory-lock line');
    END IF;
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['lock_timeout=5s']) THEN
      problems := problems || format('lock_timeout is not pinned (%s)', coalesce(array_to_string(v_cfg, ','), 'none'));
    END IF;
    IF position('ORDER BY e.id FOR SHARE NOWAIT) l;' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its employees FOR SHARE NOWAIT lock (R7-B1)');
    END IF;
    IF position('WHERE d.id = p_id FOR UPDATE NOWAIT;' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its detachment FOR UPDATE NOWAIT lock (R7-B1)');
    END IF;
    IF position('to_regprocedure(''public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)'') IS NULL' IN v_src) = 0
       OR position('to_regprocedure(''public.gm_commit_transition(jsonb)'') IS NULL' IN v_src) = 0
       OR position('to_regprocedure(''public.gm_file_movement(jsonb)'') IS NULL' IN v_src) = 0
       OR position('p.prosrc NOT LIKE ''%gm_closed_store_conflict%''' IN v_src) = 0
       OR position('''writer_guard_missing''::text' IN v_src) = 0
       OR position('''writer_guard_missing''::text' IN v_src) > position('pg_advisory_xact_lock' IN v_src) THEN
      problems := problems || format('auto_close_ended_detachment lost its writer-guard gate, or it no longer runs before the first lock (R8-B1)');
    END IF;
    IF position('EXCEPTION WHEN lock_not_available THEN' IN v_src) = 0 OR position('''busy''::text' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its busy answer for a lock conflict (R7-B1)');
    END IF;
    IF (length(v_src) - length(replace(v_src, '''guards_posted''::text', ''))) / length('''guards_posted''::text') <> 2 THEN
      problems := problems || format('auto_close_ended_detachment must judge guards_posted exactly twice (hold 4 and the post-lock re-check)');
    END IF;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'detachment_auto_close_staffing_recheck: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
