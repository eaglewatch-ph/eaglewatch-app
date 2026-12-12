-- Auto-close ended stores (plan docs/superpowers/plans/2026-11-10-auto-close-ended-stores.md, rev 3, T1 + T4 seed).
-- A store whose IDOF lines have ALL ended, with no guards left, is closed by a nightly job through ONE database
-- transaction that re-checks the facts: public.auto_close_ended_detachment(). Held (not closed) stores write nothing.
--
-- 1. detachment_auto_closures: the durable record of every automatic close (makes the audit entry and the admin notice
--    retryable, and feeds the drill page's "Closed automatically" list). No FK to detachments, like
--    detachment_status_history. Written only by the function below (as service_role); read by the admin tier.
-- 2. admin_notifications_auto_closed_dedupe_idx: one 'detachment.auto_closed' notice per closure, enforced by the database.
-- 3. auto_close_ended_detachment(p_id, p_expected_last_end): the close, SECURITY INVOKER, service_role only.
-- 4. notification_registry seed row for 'detachment.auto_closed'.
--
-- Hold keys the function returns (rules 2-8 of the plan; rule 1 `grace` is judged in TS only), in check order:
--   not_candidate  not found / not active / no IDOF rows / an IDOF row open-ended or not yet ended
--   stale          max(idof end_date) is not p_expected_last_end (the caller classified an older picture)
--   main_office, live_subs, guards_posted, guard_on_loan, movement_disputed, incoming, reactivated_after, starts_after, period_unknown, period_open
-- The inactive-employee list below must equal EMPLOYEE_INACTIVE_STATUSES (lib/employee-statuses.ts) and the active-store list
-- DETACHMENT_ACTIVE_STATUSES (lib/detachment-statuses.ts); lib/detachments/__tests__/auto-close-sql-parity.test.ts compares them.

-- ── 1. detachment_auto_closures ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.detachment_auto_closures (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id    uuid NOT NULL,
  batch_id         uuid,
  previous_status  text,
  last_end         date NOT NULL,
  closed_at        timestamptz NOT NULL DEFAULT now(),
  notified_at      timestamptz,
  audit_logged_at  timestamptz
);
CREATE INDEX IF NOT EXISTS detachment_auto_closures_det_idx ON public.detachment_auto_closures (detachment_id);
-- The reconcile scan: closures whose audit entry or notice is still owed.
CREATE INDEX IF NOT EXISTS detachment_auto_closures_unfinished_idx ON public.detachment_auto_closures (id)
  WHERE notified_at IS NULL OR audit_logged_at IS NULL;
ALTER TABLE public.detachment_auto_closures ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "detachment_auto_closures: admin read" ON public.detachment_auto_closures;
CREATE POLICY "detachment_auto_closures: admin read" ON public.detachment_auto_closures
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
-- service_role is revoked too: a default ACL may have handed it ALL (incl. DELETE/TRUNCATE) at CREATE; it gets exactly what it needs.
REVOKE ALL ON public.detachment_auto_closures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.detachment_auto_closures TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.detachment_auto_closures TO service_role;

-- ── 2. Notice dedupe (pattern: 20260520030600_admin_notifications_empty_pool_unique.sql) ─────────────────
CREATE UNIQUE INDEX IF NOT EXISTS admin_notifications_auto_closed_dedupe_idx
  ON public.admin_notifications ((payload->>'closure_id'))
  WHERE type = 'detachment.auto_closed';

-- ── 3. The close ────────────────────────────────────────────────────────────────────────────────────────
-- Lock order = set_detachment_status (20261012120000): the store-group advisory lock FIRST (only when a gapless client
-- exists, same condition and key), THEN the detachment row FOR UPDATE. The nested set_detachment_status re-takes the
-- same advisory lock (transaction-level advisory locks are re-entrant). Reversing the order deadlocks against a manual
-- status change. Hold `period_*` reads the covering payroll period FOR SHARE, so a concurrent reopen (an UPDATE of that
-- row) waits for our commit and a reopen that committed first is seen.
-- The store's IDOF rows are read twice: once unlocked up front (to get the last day the later holds are judged against, and to
-- leave early) and once more FOR SHARE as the LAST step before set_detachment_status, i.e. after every lock wait above. An IDOF
-- extension (updateIdof writes idof_entries directly, without the detachment lock) that committed while we waited is therefore
-- seen and answers held; one arriving later waits for our commit. Lock order: advisory lock, detachment row, then payroll-period
-- rows, then idof rows (each ORDER BY id).
-- Stated limit: the IDOF row lock covers the rows that exist; the INSERT of a brand-new IDOF row is not blocked, and an
-- extension that commits after our commit lands on an already terminated store. Writers of employees and requests do not lock the
-- detachment row either, so a write landing in the milliseconds between the re-check and the commit is not seen.
CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
RETURNS TABLE (outcome text, hold_key text, batch_id uuid)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET plan_cache_mode = force_custom_plan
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

  -- Lock order (R3-2): advisory lock, THEN the row.
  IF EXISTS (SELECT 1 FROM public.clients c WHERE c.gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  SELECT d.id, d.status, d.is_main_office, d.start_date, d.batch_id INTO v_det
    FROM public.detachments d WHERE d.id = p_id FOR UPDATE;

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

-- ── 4. Notification kind (T4) — copied from detachment.shift_time_changed (20261014150100) ───────────────
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'detachment.auto_closed', 'Store closed automatically',
   'A store whose authorized manhours had all ended, with no guards left and its payroll period closed, was closed by the nightly job. Review it under Anomalies → Active store, authorized manhours ended; reactivate it from the store page if it was closed in error.',
   'Deployment', 'low', false, true, array['in_app'], false,
   '[{"t":"class_admin","c":"operations"},{"t":"class_manager","c":"operations"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   false, '2026-11-10')
ON CONFLICT (source, key) DO NOTHING;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure := to_regprocedure('public.auto_close_ended_detachment(uuid,date)');
  v_cfg text[];
  v_src text;
  v_pol text;
  v_idx text;
  v_t text := 'public.detachment_auto_closures';
  r record;
BEGIN
  -- table + RLS + policy
  IF to_regclass(v_t) IS NULL THEN
    problems := problems || format('table %s is missing', v_t);
  ELSE
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_t::regclass) THEN
      problems := problems || format('RLS is off on %s', v_t);
    END IF;
    SELECT pg_get_expr(polqual, polrelid) INTO v_pol FROM pg_policy
      WHERE polrelid = v_t::regclass AND polname = 'detachment_auto_closures: admin read' AND polcmd = 'r';
    IF v_pol IS NULL THEN
      problems := problems || format('read policy missing on %s', v_t);
    ELSIF v_pol NOT LIKE '%is_active_user%' OR v_pol NOT LIKE '%is_admin_tier%' THEN
      problems := problems || format('read policy on %s is not active-user AND admin-tier: %s', v_t, v_pol);
    END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = v_t::regclass) <> 1 THEN
      problems := problems || format('%s should carry exactly one policy', v_t);
    END IF;
    IF NOT has_table_privilege('authenticated', v_t, 'SELECT') THEN problems := problems || format('authenticated lacks SELECT on %s', v_t); END IF;
    IF has_table_privilege('authenticated', v_t, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      problems := problems || format('authenticated can write %s', v_t);
    END IF;
    IF has_table_privilege('anon', v_t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      problems := problems || format('anon has a privilege on %s', v_t);
    END IF;
    IF NOT has_table_privilege('service_role', v_t, 'SELECT, INSERT, UPDATE') THEN
      problems := problems || format('service_role lacks SELECT/INSERT/UPDATE on %s', v_t);
    END IF;
    IF has_table_privilege('service_role', v_t, 'DELETE') THEN problems := problems || format('service_role can DELETE %s', v_t); END IF;
    FOR r IN SELECT a.grantee FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = v_t::regclass AND a.grantee = 0 LOOP
      problems := problems || format('PUBLIC holds a privilege on %s', v_t);
    END LOOP;
  END IF;
  IF to_regclass('public.detachment_auto_closures_unfinished_idx') IS NULL THEN
    problems := problems || format('unfinished-rows index is missing');
  END IF;

  -- dedupe index: unique, partial, on the closure id expression
  SELECT pg_get_indexdef(i.indexrelid) INTO v_idx FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.admin_notifications_auto_closed_dedupe_idx');
  IF v_idx IS NULL THEN
    problems := problems || format('admin_notifications_auto_closed_dedupe_idx is missing');
  ELSIF v_idx NOT LIKE 'CREATE UNIQUE INDEX%' OR v_idx NOT LIKE '%closure_id%' OR v_idx NOT LIKE '%detachment.auto_closed%' THEN
    problems := problems || format('dedupe index has the wrong shape: %s', v_idx);
  END IF;

  -- function: invoker, pinned config, closed to everyone but service_role
  IF v_fn IS NULL THEN
    problems := problems || format('function auto_close_ended_detachment(uuid,date) is missing');
  ELSE
    SELECT p.proconfig, p.prosrc INTO v_cfg, v_src FROM pg_proc p WHERE p.oid = v_fn::oid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('auto_close_ended_detachment must be SECURITY INVOKER'); END IF;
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
  END IF;

  -- registry row
  IF NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'admin' AND key = 'detachment.auto_closed' AND enabled AND channels = array['in_app']) THEN
    problems := problems || format('notification_registry row detachment.auto_closed is missing or not in-app only');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'detachment_auto_close: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
