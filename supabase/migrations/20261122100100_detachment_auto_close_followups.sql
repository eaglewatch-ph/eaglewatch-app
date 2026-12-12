-- Auto-close PR 2b (docs/superpowers/plans/2026-11-11-auto-close-followups.md, T2 + T3 + T5 + issue #1911 follow-up).
-- Supersedes the BODY of public.auto_close_ended_detachment(uuid, date) from 20261111230000_detachment_auto_close_staffing_recheck.sql
-- (already applied on production; that file is not edited). Same signature and RETURNS TABLE, so the grants survive CREATE OR REPLACE
-- (restated below, h28 / h33). Everything not named here is the 20261111230000 body: SECURITY INVOKER, VOLATILE, search_path =
-- public, pg_temp, plan_cache_mode = force_custom_plan, lock_timeout = '5s'.
--
-- T2. The payroll-period hold (hold keys period_open / period_unknown) is GONE. Closed stores stay visible in DAR, DMC and the past
--     reports for the days up to their last day (PR 2a, 20261121100000), so a store no longer waits for its payroll period to close.
--     Nothing stored a hold key (detachment_auto_closures has no key column), so no history is stranded. The lock order loses the
--     payroll-period rows: advisory lock, employees FOR SHARE NOWAIT, detachment FOR UPDATE NOWAIT, then the IDOF rows FOR SHARE.
-- The stored description of the 'detachment.auto_closed' notice drops "with its payroll period closed" (PR 1 seeded it with
-- ON CONFLICT DO NOTHING, so a plain re-seed would not refresh it).
--
-- Step 4 (#1893 follow-up). The writer-guard gate is no longer repeated inline: it calls detachment_auto_close_writer_guard_ready().
--     The body marker detachment_auto_close_body_version() is replaced and now answers 3 for THIS body (2 = the 20261111230000 body with the
--     inline gate, 1 = anything older or missing); the runner and the Anomalies card require >= 3 (lib/detachments/auto-close-readiness.ts
--     MIN_BODY_VERSION), so code deployed before this migration is applied closes nothing and reports the run degraded.
-- T3. reactivated_after now means a REAL reactivation only (see hold 6); INSERT rows after the last day answer the new hold key created_after.
--     Hold keys (check order): writer_guard_missing (answered first), busy, not_candidate, stale, keep_open_requested (T5), main_office, live_subs, guards_posted,
--     guard_on_loan, movement_disputed, incoming, reactivated_after, created_after, starts_after.
--
-- ROLLBACK. (1) UPDATE the app setting detachment_auto_close_enabled to false; (2) drop detachment_auto_close_body_version() FIRST, then restore
-- the 20261111230000 body of auto_close_ended_detachment(uuid, date) and its marker; (3) only then revert the 2b code. Old code keeps holding on payroll periods and ignores the
-- new hold keys.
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
  v_batch     uuid;
  v_changed   int;
BEGIN
  IF p_id IS NULL OR p_expected_last_end IS NULL THEN
    RETURN QUERY SELECT 'held'::text, 'not_candidate'::text, NULL::uuid; RETURN;
  END IF;

  -- Writer-guard gate (R8-B1 + #1830), before ANY lock: the closed-store check on the writer side must exist AND be wired into both
  -- movement writers. The three facts live in ONE place, the read-only twin detachment_auto_close_writer_guard_ready() (20261119110000,
  -- #1893), so the Anomalies card and this gate can never drift apart. It reads pg_proc only: no lock, no write.
  IF NOT public.detachment_auto_close_writer_guard_ready() THEN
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
    SELECT d.id, d.status, d.is_main_office, d.start_date INTO v_det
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

  -- Hold keep_open_requested (T5): an admin answered "No" to "Close this store automatically when this line ends?" on a line ending on
  -- the last day. ANY such No among all lines with end_date = lastEnd holds (a Yes never overrides a No, tied lines included); NULL = not
  -- asked = today's behaviour (the store closes). Needs lastEnd, so it sits after not_candidate / stale and before main_office.
  IF EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = p_id AND i.end_date = v_last AND i.auto_close_when_ended IS FALSE) THEN
    RETURN QUERY SELECT 'held'::text, 'keep_open_requested'::text, NULL::uuid; RETURN;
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
  -- Hold 6 reactivated_after (T3): EXISTS a history row that REOPENED the store (old_status 'terminated' -> an active status, any kind:
  -- change / correction / reopen / undo) dated, in PHT, after the last day. EXISTS over every row, not the newest. An operational <->
  -- single_post flip and the job's own close (active -> terminated) match neither this nor created_after. The active list must equal
  -- DETACHMENT_ACTIVE_STATUSES (lib/detachment-statuses.ts; the parity test compares them).
  IF EXISTS (SELECT 1 FROM public.detachment_status_history h
              WHERE h.detachment_id = p_id AND h.old_status = 'terminated' AND h.new_status IN ('operational', 'single_post')
                AND public.pht_date_of(h.changed_at) > v_last) THEN
    RETURN QUERY SELECT 'held'::text, 'reactivated_after'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 6b created_after (T3, owner decision): EXISTS an INSERT history row (old_status NULL) dated after the last day: a back-filled or
  -- re-created store about to get a new IDOF; closing it under the admin who just created it is the worst surprise. Stores created before
  -- 2026-10-07 have no INSERT row.
  IF EXISTS (SELECT 1 FROM public.detachment_status_history h
              WHERE h.detachment_id = p_id AND h.old_status IS NULL
                AND public.pht_date_of(h.changed_at) > v_last) THEN
    RETURN QUERY SELECT 'held'::text, 'created_after'::text, NULL::uuid; RETURN;
  END IF;
  -- Hold 7 starts_after.
  IF v_det.start_date IS NOT NULL AND v_det.start_date > v_last THEN
    RETURN QUERY SELECT 'held'::text, 'starts_after'::text, NULL::uuid; RETURN;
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
  -- A Yes -> No committed before the lock above is seen here (the final read is FOR SHARE, so a later change waits for our commit).
  IF EXISTS (SELECT 1 FROM public.idof_entries i WHERE i.detachment_id = p_id AND i.end_date = v_last2 AND i.auto_close_when_ended IS FALSE) THEN
    RETURN QUERY SELECT 'held'::text, 'keep_open_requested'::text, NULL::uuid; RETURN;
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

-- The body marker, DERIVED from the installed body (pg_proc is readable by every role, so SECURITY INVOKER suffices): 3 only when the body carries the
-- gate answer, the call of the shared gate twin AND the created_after hold of this migration; 2 for the 20261111230000 body (inline gate); else 1.
CREATE OR REPLACE FUNCTION public.detachment_auto_close_body_version()
RETURNS int
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.auto_close_ended_detachment(uuid,date)')::oid
        AND strpos(p.prosrc, '''writer_guard_missing''::text') > 0
        AND strpos(p.prosrc, 'public.detachment_auto_close_writer_guard_ready()') > 0
        AND strpos(p.prosrc, '''created_after''::text') > 0
        AND strpos(p.prosrc, '''keep_open_requested''::text') > 0
    ) THEN 3
    WHEN EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = to_regprocedure('public.auto_close_ended_detachment(uuid,date)')::oid
        AND strpos(p.prosrc, '''writer_guard_missing''::text') > 0
    ) THEN 2
    ELSE 1 END
$$;
COMMENT ON FUNCTION public.detachment_auto_close_body_version() IS
  'Version of the INSTALLED auto_close_ended_detachment body, derived from pg_proc.prosrc: 3 = the auto-close PR 2b body (shared writer-guard gate twin, created_after, no payroll hold), 2 = the 20261111230000 body (inline gate), 1 = anything else, including a missing function. The nightly runner refuses to close anything while this is missing or < 3.';
REVOKE ALL ON FUNCTION public.detachment_auto_close_body_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_auto_close_body_version() TO service_role;

UPDATE public.notification_registry
   SET description = 'A store whose authorized manhours had all ended, with no guards left and no open holds, was closed by the nightly job. Review it under Anomalies → Active store, authorized manhours ended; reactivate it from the store page if it was closed in error.'
 WHERE source = 'admin' AND key = 'detachment.auto_closed';

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure := to_regprocedure('public.auto_close_ended_detachment(uuid,date)');
  v_cfg text[];
  v_src text;
  v_desc text;
  v_mk regprocedure := to_regprocedure('public.detachment_auto_close_body_version()');
  v_mkcfg text[];
BEGIN
  IF to_regprocedure('public.detachment_auto_close_writer_guard_ready()') IS NULL THEN
    problems := problems || format('function detachment_auto_close_writer_guard_ready() is missing (20261119110000 must be applied first)');
  END IF;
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
    IF public.detachment_auto_close_body_version() IS DISTINCT FROM 3 THEN problems := problems || format('detachment_auto_close_body_version() must return 3'); END IF;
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
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['lock_timeout=5s']) THEN
      problems := problems || format('lock_timeout is not pinned (%s)', coalesce(array_to_string(v_cfg, ','), 'none'));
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
    IF position('ORDER BY e.id FOR SHARE NOWAIT) l;' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its employees FOR SHARE NOWAIT lock (R7-B1)');
    END IF;
    IF position('WHERE d.id = p_id FOR UPDATE NOWAIT;' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its detachment FOR UPDATE NOWAIT lock (R7-B1)');
    END IF;
    IF position('EXCEPTION WHEN lock_not_available THEN' IN v_src) = 0 OR position('''busy''::text' IN v_src) = 0 THEN
      problems := problems || format('auto_close_ended_detachment lost its busy answer for a lock conflict (R7-B1)');
    END IF;
    IF (length(v_src) - length(replace(v_src, '''guards_posted''::text', ''))) / length('''guards_posted''::text') <> 2 THEN
      problems := problems || format('auto_close_ended_detachment must judge guards_posted exactly twice (hold 4 and the post-lock re-check)');
    END IF;
    IF position('IF NOT public.detachment_auto_close_writer_guard_ready() THEN' IN v_src) = 0
       OR position('''writer_guard_missing''::text' IN v_src) = 0
       OR position('''writer_guard_missing''::text' IN v_src) > position('pg_advisory_xact_lock' IN v_src) THEN
      problems := problems || format('auto_close_ended_detachment no longer calls the shared writer-guard gate before its first lock (R8-B1)');
    END IF;
    IF position('to_regprocedure' IN v_src) > 0 THEN
      problems := problems || format('auto_close_ended_detachment repeats the writer-guard gate inline instead of calling detachment_auto_close_writer_guard_ready()');
    END IF;
    IF position('period_open' IN v_src) > 0 OR position('period_unknown' IN v_src) > 0 OR position('payroll_periods' IN v_src) > 0 THEN
      problems := problems || format('auto_close_ended_detachment still carries the payroll-period hold');
    END IF;
  END IF;
  SELECT r.description INTO v_desc FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'detachment.auto_closed';
  IF v_desc IS NULL THEN
    problems := problems || format('notification_registry row detachment.auto_closed is missing');
  ELSIF position('payroll period' IN v_desc) > 0 THEN
    problems := problems || format('detachment.auto_closed description still mentions a payroll period');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'detachment_auto_close_followups: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
