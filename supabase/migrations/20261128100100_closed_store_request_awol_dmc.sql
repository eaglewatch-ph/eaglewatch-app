-- Closed-store refusals on the remaining writers: Guard Request materialize (transfer target), the AWOL-Unverified pair, DMC free-text
-- placeholders (issue #1778, PR 3b-1 part SQL-B; plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md: "Rev 4 addendum", its
-- "Codex plan pass on rev 4 ... resolution", and the older B8 / B10 / B11 sections).
--
-- The shared predicate public.gm_closed_store_conflict (3a, migration 20261111210000) answers "would this write NEWLY put a not-permanently-out
-- guard on a terminated store?". This file asks it from three more writers (and a date-aware sibling for DMC placeholders). Every function
-- below is restated from the NEWEST body on main (B1 baseline .verify/3b1-baseline.md: each is logic-identical to production; two differ from
-- prod in comments only) with EVERY function-level SET carried and the exact ACL re-asserted (h28 / h33).
--
--  1. public.materialize_one_request(uuid, text)                 [B8; 20260818170000]
--     The guard row is now locked FIRST (SELECT ... FOR UPDATE; before this only the final UPDATE locked it), then, for a `transfer` only, the
--     helper is asked about (guard status, guard store, 'on_duty', the admin-assigned target store). On a hit: RAISE ... ERRCODE 'EWT02' (the
--     EWT01 precedent), message "Cannot materialize a transfer request: the target store <name> closed on <end_date>. Cancel this request and
--     file a new transfer to an open store.", DETAIL = the helper's reply as JSON text {"detachment_id","detachment_name","end_date"}. Nothing is
--     written: the request stays `approved`, no movement, the guard untouched. The terminal-guard block (EWT01) still wins (it runs first); an
--     open target, every non-transfer type and a transfer onto the store the guard already sits on behave exactly as before. No unassign flag:
--     a transfer onto a closed store is a mistake, the request must be re-pointed (cancel + new transfer). Lock order guard -> store, as every
--     other writer; the helper's FOR SHARE is bounded by its own lock_timeout (55P03 propagates). The caller gate (auth.uid() not null) moves from the
--     literal roles @> ARRAY['admin'] to (SELECT public.is_admin_tier()) (lint:rls-admin-tier): the same admins pass; the other admin-tier roles now do too.
--  2. public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)   [B8; 20260818170000]
--     DROP + CREATE (a new parameter is a new overload, and an overload would make the app's argument-less rpc call ambiguous): same RETURNS
--     TABLE (out_event, out_request_id, out_guard_status), SECURITY DEFINER, search_path = public, pg_catalog, ACL service_role only.
--       p_emit_store_closed = false (the OLD app during the migration-first interval; also what an argument-less call resolves to):
--         a closed-target transfer is only SKIPPED: no audit breadcrumb, no event, no movement, still `approved`. Nothing the old route
--         cannot name is emitted, and a later `true` run still notifies (the breadcrumb is what suppresses a notice).
--       p_emit_store_closed = true (the new route always passes it):
--         DISCOVERY before the loop: approved transfers in the 3-day catch-up window, not yet materialized, guard not permanently out, target
--         store terminated (helper with p_lock := false) get ONE audit row 'materialization blocked: target store closed (<store>, <end_date>)'
--         under the SAME `NOT EXISTS (reason LIKE 'materialization blocked:%')` guard as the permanent-out breadcrumb (each request breadcrumbs
--         and notifies once, whichever reason came first) and come back as the NEW event out_event = 'blocked_store_closed'
--         (out_guard_status NULL). The existing 'blocked' (permanent-out) event is unchanged.
--       THE LOOP skips closed-target transfers that already carry a breadcrumb (or every one when the flag is false) and catches EWT02 as well
--         as EWT01 per request. A store that closed AFTER discovery (or between discovery and the loop's own read) reaches materialize_one_request,
--         raises EWT02 inside the request's sub-block (its writes are already rolled back) and the handler breadcrumbs + emits
--         'blocked_store_closed' in the SAME run, so the oldest request in the window (start_date = today - 3) is never pushed out of the window
--         unreported. Any other error still aborts the run, as before; one bad transfer never rolls back the other materializations or the
--         auto-returns. (The plan describes the loop as excluding what discovery found; excluding only breadcrumbed ones is the same thing for
--         every case discovery saw and additionally closes the narrow gap where the store closes between the two statements.)
--     ROLLOUT (flag): apply this migration on the merge day, with the app. Migration-first interval: the old route's argument-less call runs the
--     false behaviour above (skip only: no breadcrumb, no notice, request still `approved` and visible in the queue); a closed-target transfer that
--     ages out of the 3-day window before the new route deploys gets no notice. A new app against the OLD (argument-less) function would fail the
--     call with a named-argument error, so the rollback order is app first, then SQL.
--  3. public.revert_awol_unverified(uuid)                         [B10; 20260606210300 + ACL 20260907100000]
--     Employee-first lock order (guard_id read plainly, employee FOR UPDATE, THEN the movement FOR UPDATE and the re-check; before this it was
--     movement-first), then the helper with (cur_status, cur_det, prior_status, COALESCE(prior_detachment_id, cur_det)). A hit raises
--     'revert_awol_unverified: the old store has closed' (P0001) with nothing written; `false` keeps meaning "not applicable".
--  4. public.apply_awol_unverified(uuid, uuid)                    [B10; 20260606210400 + ACL 20260907100000]
--     The helper right after the employee lock with (cur_status, cur_det, 'awol_unverified', cur_det): a LEGACY permanent-out row sitting on a
--     closed store now raises 'apply_awol_unverified: the store has closed' (P0001) instead of falling through to the status compare (nothing was
--     written either way); an ACTIVE guard on a closed store is still flagged (not a new placement). The sweep (lib/movements/awol-sweep.ts) counts a
--     raised error per target and carries on.
--  5. public.dmc_store_served_in_period(uuid, date, date)         [B11; NEW]
--     The SQL twin of lib/detachments/served-on.ts isServedInPeriod (used by lib/dmc-add-guard.ts): true iff the store is active (operational /
--     single_post), OR it is terminated WITH an end_date, period_start <= end_date, and at least one day of
--     [period_start, LEAST(period_end, end_date)] is outside every public.detachment_closures interval of the store. Terminated with no end_date,
--     an unknown store and any other status: false. Walks the closure intervals in order (no day-by-day expansion, so any window length is
--     cheap). STABLE SECURITY INVOKER, search_path = public, pg_temp; EXECUTE for service_role only (the claim RPC's only caller).
--     One JSON truth table (lib/detachments/__fixtures__/served-in-period-cases.json) is run against it by supabase/tests/
--     dmc_placeholder_closed_store.test.sql and against the TypeScript rule by lib/detachments/__tests__/served-in-period-parity.test.ts.
--  6. public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])   [B11; 20261006200000:59, unchanged since]
--     Refuses a period the store did not serve: RAISE 'This store closed before this period.' USING ERRCODE = 'P0001' (the same constant text as
--     the TypeScript CLOSED_BEFORE_PERIOD in lib/dmc-add-guard.ts), right after the argument checks and before ANY write (a raise also rolls the
--     whole call back). An unknown store is not judged here (the employees foreign key keeps judging it). Everything else is byte-identical:
--     still SECURITY INVOKER, search_path = public, pg_temp, service_role only. No lock is taken on the store: a DMC is a historical document and
--     the rule depends only on end_date and the closure intervals, so a termination that lands a moment later is the documented limit.
--
-- ROLLBACK (reverse order; app first: the new route passes p_emit_store_closed, and TypeScript maps P0001 / EWT02): restore dmc_claim_free_text_placeholder
-- to its 20261006200000_render_followups_additive.sql:59-163 body + ACL; DROP FUNCTION public.dmc_store_served_in_period(uuid, date, date); restore
-- apply_awol_unverified (20260606210400) and revert_awol_unverified (20260606210300), each with the 20260907100000 ACL; DROP FUNCTION
-- public.cron_materialize_due_requests(boolean) and recreate the argument-less body + ACL of 20260818170000 (only after the app revert); restore
-- materialize_one_request to its 20260818170000 body. Rehearsed by scripts/sql-arms/20261128100100-request-awol-dmc-rollback.mjs (md5 of
-- pg_get_functiondef, proconfig, proacl, prosecdef compared with the baseline).
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created or replaced (function settings and grants); it
-- names no production row and holds on a from-zero replay exactly as on production.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. materialize_one_request: the closed-store check on the transfer branch
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.materialize_one_request(
  p_request_id uuid,
  p_actor_role text DEFAULT 'cron'::text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  r RECORD;
  v_today           date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_movement_id     uuid;
  v_movement_type   text;
  v_employee_status text;
  v_submitted_by    uuid;
  v_audit_reason    text;
  v_guard_status    text;
  v_guard_det       uuid;
  v_conf            jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_active_user() THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;

  -- 3b-1: the admin gate is the tier (was the literal roles @> ARRAY['admin'], AGENTS.md 'Admin tier and RLS'): every admin keeps access
  IF auth.uid() IS NOT NULL AND NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'Forbidden: admin role required to call materialize_one_request';
  END IF;

  SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
         start_date, end_date, reason, status, approved_by, filing_supervisor_id,
         materialized_movement_id
  INTO   r
  FROM   public.guard_requests
  WHERE  id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Request not found: %', p_request_id;
  END IF;

  IF r.materialized_movement_id IS NOT NULL THEN
    RETURN r.materialized_movement_id;
  END IF;

  IF r.status <> 'approved' THEN
    RAISE EXCEPTION 'Cannot materialize a % request', r.status;
  END IF;

  -- The guard row is locked FIRST (3b-1: before this only the final UPDATE locked it), so the closed-store question below is asked
  -- with the guard's status and store held still; the store is locked after it (guard -> store, the order of every writer).
  SELECT status, detachment_id INTO v_guard_status, v_guard_det
  FROM   public.employees
  WHERE  id = r.subject_guard_id
  FOR UPDATE;

  IF public.is_permanent_out_status(v_guard_status) THEN
    RAISE EXCEPTION
      'Cannot materialize a % request: the guard''s record is % (permanently out). A returning guard must be re-enrolled as a new guard with a new guard code first.',
      r.request_type, v_guard_status
      USING ERRCODE = 'EWT01';
  END IF;

  -- A transfer onto a store that has closed is a mistake the request must be re-pointed for: no unassign flag, nothing written.
  IF r.request_type = 'transfer' THEN
    v_conf := public.gm_closed_store_conflict(v_guard_status, v_guard_det, 'on_duty', r.admin_assigned_detachment_id);
    IF v_conf IS NOT NULL THEN
      RAISE EXCEPTION
        'Cannot materialize a transfer request: the target store % closed on %. Cancel this request and file a new transfer to an open store.',
        v_conf->>'detachment_name', COALESCE(v_conf->>'end_date', 'a date that was not recorded')
        USING ERRCODE = 'EWT02', DETAIL = v_conf::text;
    END IF;
  END IF;

  v_movement_type := CASE r.request_type
    WHEN 'vacation_leave'       THEN 'on_vacation_leave'
    WHEN 'swap_day_off'         THEN 'swap_day_off'
    WHEN 'consecutive_day_off'  THEN 'consecutive_day_off'
    WHEN 'transfer'             THEN 'assignment_order'
  END;

  v_employee_status := CASE r.request_type
    WHEN 'transfer' THEN 'on_duty'
    ELSE v_movement_type
  END;

  v_submitted_by := COALESCE(r.approved_by, r.filing_supervisor_id);

  INSERT INTO public.guard_movement_reports
    (submitted_by, guard_id, detachment_id, movement_type, effective_date,
     expected_return, notes, review_status, applied_to_status)
  VALUES (
    v_submitted_by,
    r.subject_guard_id,
    CASE WHEN r.request_type = 'transfer' THEN r.admin_assigned_detachment_id ELSE r.detachment_id END,
    v_movement_type,
    r.start_date,
    r.end_date,
    r.reason,
    'acknowledged',
    TRUE
  )
  RETURNING id INTO v_movement_id;

  IF r.request_type = 'transfer' THEN
    UPDATE public.employees
    SET    status = 'on_duty', detachment_id = r.admin_assigned_detachment_id
    WHERE  id = r.subject_guard_id;
  ELSE
    UPDATE public.employees
    SET    status = v_employee_status
    WHERE  id = r.subject_guard_id;
  END IF;

  UPDATE public.guard_requests
  SET    materialized_movement_id = v_movement_id
  WHERE  id = r.id;

  v_audit_reason := CASE
    WHEN r.start_date = v_today
      THEN 'materialized on start_date'
    WHEN r.start_date <  v_today
      THEN format('materialized via catch-up (start_date was %s)', r.start_date)
    ELSE format('materialized on-demand (start_date is %s)', r.start_date)
  END;

  INSERT INTO public.guard_request_audit
    (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES
    (r.id, 'approved', 'approved', auth.uid(), p_actor_role, v_audit_reason);

  RETURN v_movement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.materialize_one_request(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.materialize_one_request(uuid, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.materialize_one_request(uuid, text) IS
  'Materialize one approved guard request: movement row + employees.status flip + linkage + audit. '
  'Does NOT notify — every caller (guard-requests-materialize cron route, materializeNow action) '
  'fires request_materialized via fanOutNotifications so the kind routes through the registry. '
  'A transfer whose target store has closed raises EWT02 (nothing written; DETAIL is the helper''s JSON reply); a permanently-out guard raises EWT01.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. cron_materialize_due_requests(p_emit_store_closed): discovery + same-run EWT02 handler, opt-in
-- ---------------------------------------------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.cron_materialize_due_requests();

CREATE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
RETURNS TABLE (
  out_event        text,   -- 'materialized' | 'auto_returned' | 'blocked' | 'blocked_store_closed' (the last only when p_emit_store_closed)
  out_request_id   uuid,
  out_guard_status text    -- 'blocked' rows only: the terminal employees.status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  v_emit           boolean := COALESCE(p_emit_store_closed, false);
  v_rows           integer;
  r RECORD;
BEGIN
  -- Blocked materializations: audit breadcrumb once per request (the
  -- NOT EXISTS guard), and each NEWLY-breadcrumbed request comes back as a
  -- 'blocked' event exactly once — the caller notifies the filing supervisor.
  RETURN QUERY
  WITH blocked AS (
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    SELECT gr.id, gr.status, gr.status, NULL, 'cron',
           format('materialization blocked: guard record is %s (permanently out)', e.status)
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date BETWEEN v_catchup_start AND v_today
    AND    gr.materialized_movement_id IS NULL
    AND    public.is_permanent_out_status(e.status)
    AND    NOT EXISTS (
      SELECT 1 FROM public.guard_request_audit a
      WHERE  a.request_id = gr.id
      AND    a.reason LIKE 'materialization blocked:%'
    )
    RETURNING guard_request_audit.request_id AS rid
  )
  SELECT 'blocked'::text, b.rid, e.status
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.rid
  JOIN   public.employees e ON e.id = gr.subject_guard_id;

  -- Closed-target transfers (3b-1), only for the new route (p_emit_store_closed): one breadcrumb per request under the SAME NOT EXISTS guard as
  -- above, each newly-breadcrumbed request returned once as 'blocked_store_closed'. With the flag off nothing is written or returned (the
  -- loop below skips them), so an old route never sees an event it cannot name and a later run with the flag on still notifies.
  IF v_emit THEN
    RETURN QUERY
    WITH blocked AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron',
             format('materialization blocked: target store closed (%s, %s)',
                    c.conf->>'detachment_name', COALESCE(c.conf->>'end_date', 'no end date'))
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      CROSS JOIN LATERAL (
        SELECT public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) AS conf
      ) c
      WHERE  gr.status = 'approved'
      AND    gr.request_type = 'transfer'
      AND    gr.start_date BETWEEN v_catchup_start AND v_today
      AND    gr.materialized_movement_id IS NULL
      AND    NOT public.is_permanent_out_status(e.status)
      AND    c.conf IS NOT NULL
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization blocked:%'
      )
      RETURNING guard_request_audit.request_id AS rid
    )
    SELECT 'blocked_store_closed'::text, b.rid, NULL::text
    FROM   blocked b;
  END IF;

  -- Materialize approved requests due in the catch-up window (oldest first).
  -- EWT01 (terminal guard) is swallowed — the normal case is already filtered
  -- out above. A transfer onto a closed store is skipped when the flag is off or
  -- it already carries a breadcrumb; otherwise (flag on) it goes through
  -- materialize_one_request, and EWT02 — a store that closed after discovery — is
  -- breadcrumbed and reported HERE, in the same run. Any other error aborts the run.
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date BETWEEN v_catchup_start AND v_today
    AND    gr.materialized_movement_id IS NULL
    AND    NOT public.is_permanent_out_status(e.status)
    AND    NOT (
      gr.request_type = 'transfer'
      AND public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) IS NOT NULL
      AND (
        NOT v_emit
        OR EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked:%'
        )
      )
    )
    ORDER BY gr.start_date
  LOOP
    BEGIN
      PERFORM public.materialize_one_request(r.rid);
      out_event := 'materialized'; out_request_id := r.rid; out_guard_status := NULL;
      RETURN NEXT;
    EXCEPTION
      WHEN SQLSTATE 'EWT01' THEN
        NULL;
      WHEN SQLSTATE 'EWT02' THEN
        -- the sub-block's writes are already rolled back; the request stays approved
        IF v_emit THEN
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                 format('materialization blocked: target store closed (%s, %s)', d.name, COALESCE(d.end_date::text, 'no end date'))
          FROM   public.guard_requests gr
          JOIN   public.detachments d ON d.id = gr.admin_assigned_detachment_id
          WHERE  gr.id = r.rid
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked:%'
          );
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows > 0 THEN
            out_event := 'blocked_store_closed'; out_request_id := r.rid; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        END IF;
    END;
  END LOOP;

  -- Auto-return Swap-DO / Consec-DO whose return date has passed (widened
  -- catch-up windows; employees.status guard keeps this idempotent).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 4) AND v_yesterday
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
  AND    e.status = 'consecutive_day_off';

  UPDATE public.employees
  SET    status = 'on_duty'
  WHERE  id IN (
    SELECT t.subject_guard_id FROM tmp_returned_guards t
  );

  RETURN QUERY
  SELECT 'auto_returned'::text, t.request_id, NULL::text
  FROM   tmp_returned_guards t;

  DROP TABLE IF EXISTS tmp_returned_guards;
END;
$function$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests(boolean) TO service_role;

COMMENT ON FUNCTION public.cron_materialize_due_requests(boolean) IS
  'Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). '
  'Materializes approved guard_requests due in the 3-day catch-up window, auto-returns '
  'Swap/Consec day-offs, stamps blocked-materialization breadcrumbs — and returns one row per '
  'event for the route to fan notifications out from (no notification INSERTs here). '
  'p_emit_store_closed (default false = skip-only, the old route): when true a transfer whose target store has closed is '
  'breadcrumbed once and returned as blocked_store_closed, including one that closes between discovery and the loop (EWT02, same run).';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. revert_awol_unverified: employee-first, the closed-store question, a refusal that cannot look like "not applicable"
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.revert_awol_unverified(p_movement_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_mv         record;
  v_conf       jsonb;
BEGIN
  -- employee FIRST (3b-1: this was movement-first), then the movement and the re-check under both locks
  SELECT guard_id INTO v_guard FROM guard_movement_reports WHERE id = p_movement_id;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT status, detachment_id INTO v_cur_status, v_cur_det
    FROM employees WHERE id = v_guard FOR UPDATE;

  SELECT guard_id, movement_type, prior_status, prior_detachment_id
    INTO v_mv FROM guard_movement_reports WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_mv.guard_id IS DISTINCT FROM v_guard THEN RETURN false; END IF;
  IF v_mv.movement_type <> 'awol_unverified' THEN RETURN false; END IF;
  IF v_mv.prior_status IS NULL THEN RETURN false; END IF;

  v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_mv.prior_status, COALESCE(v_mv.prior_detachment_id, v_cur_det));
  IF v_conf IS NOT NULL THEN
    RAISE EXCEPTION 'revert_awol_unverified: the old store has closed' USING ERRCODE = 'P0001', DETAIL = v_conf::text;
  END IF;

  UPDATE employees
     SET status = v_mv.prior_status,
         detachment_id = COALESCE(v_mv.prior_detachment_id, detachment_id)
   WHERE id = v_mv.guard_id;

  DELETE FROM guard_movement_reports WHERE id = p_movement_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.revert_awol_unverified(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. apply_awol_unverified: the same helper call, right after the employee lock
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_awol_unverified(p_guard_id uuid, p_source_movement_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_system_actor uuid := '00000000-0000-0000-0000-0000000005a5';
  v_status text;
  v_det    uuid;
  v_src    record;
  v_new_id uuid;
  v_conf   jsonb;
BEGIN
  -- Fresh snapshot under the row lock (TOCTOU guard).
  SELECT status, detachment_id INTO v_status, v_det
    FROM employees WHERE id = p_guard_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Never newly place a guard on a closed store: this only ever bites a LEGACY permanent-out row sitting on one (an active guard keeps its
  -- store, so it is not a new placement and is still flagged). A refusal raises and writes nothing.
  v_conf := public.gm_closed_store_conflict(v_status, v_det, 'awol_unverified', v_det);
  IF v_conf IS NOT NULL THEN
    RAISE EXCEPTION 'apply_awol_unverified: the store has closed' USING ERRCODE = 'P0001', DETAIL = v_conf::text;
  END IF;

  SELECT movement_type, effective_date, expected_return, detachment_id
    INTO v_src FROM guard_movement_reports WHERE id = p_source_movement_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Idempotency + safety: only flip if STILL on that exact leave.
  IF v_status IS DISTINCT FROM v_src.movement_type THEN RETURN NULL; END IF;

  INSERT INTO guard_movement_reports (
    guard_id, movement_type, review_status, applied_to_status,
    effective_date, expected_return, submitted_by, reviewer_id, reviewed_at,
    detachment_id, prior_status, prior_detachment_id, notes
  ) VALUES (
    p_guard_id, 'awol_unverified', 'acknowledged', true,
    v_src.effective_date, v_src.expected_return, v_system_actor, v_system_actor, now(),
    COALESCE(v_src.detachment_id, v_det), v_status, v_det,
    'Auto: ' || v_src.movement_type || ' lapsed ' || v_src.effective_date || '→' ||
      COALESCE(v_src.expected_return::text, '?') || ', no return filed'
  ) RETURNING id INTO v_new_id;

  UPDATE employees SET status = 'awol_unverified' WHERE id = p_guard_id;
  RETURN v_new_id;
END $$;

REVOKE ALL ON FUNCTION public.apply_awol_unverified(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_awol_unverified(uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. the date-aware predicate: the SQL twin of isServedInPeriod
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dmc_store_served_in_period(p_detachment_id uuid, p_period_start date, p_period_end date)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_end    date;
  v_last   date;
  v_day    date;
  c        record;
BEGIN
  SELECT d.status, d.end_date INTO v_status, v_end FROM public.detachments d WHERE d.id = p_detachment_id;
  IF NOT FOUND OR p_period_start IS NULL OR p_period_end IS NULL THEN
    RETURN false;
  END IF;
  IF v_status IN ('operational', 'single_post') THEN
    RETURN true;
  END IF;
  IF v_status IS DISTINCT FROM 'terminated' OR v_end IS NULL OR p_period_start > v_end THEN
    RETURN false;
  END IF;

  v_last := LEAST(p_period_end, v_end);
  -- v_day = the earliest day not yet known to be closed; a closure that starts after it leaves it served (isServedInPeriod's walk)
  v_day := p_period_start;
  FOR c IN SELECT dc.closed_from, dc.closed_to FROM public.detachment_closures dc
            WHERE dc.detachment_id = p_detachment_id ORDER BY dc.closed_from, dc.closed_to
  LOOP
    EXIT WHEN v_day > v_last;
    CONTINUE WHEN c.closed_to < v_day;
    EXIT WHEN c.closed_from > v_day;
    v_day := c.closed_to + 1;
  END LOOP;
  RETURN v_day <= v_last;
END
$$;

COMMENT ON FUNCTION public.dmc_store_served_in_period(uuid, date, date) IS
  'Was the store served on at least one day of [period_start, period_end]? SQL twin of lib/detachments/served-on.ts isServedInPeriod: active -> true; terminated -> only with an end_date >= period_start and a day of [period_start, LEAST(period_end, end_date)] outside every detachment_closures interval; otherwise false. STABLE SECURITY INVOKER, service_role only (3b-1 B11).';

REVOKE ALL ON FUNCTION public.dmc_store_served_in_period(uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_store_served_in_period(uuid, date, date) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. dmc_claim_free_text_placeholder: refuse a period the store did not serve (the only change is the marked block)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dmc_claim_free_text_placeholder(
  p_detachment_id uuid, p_display_name text, p_period_start date, p_period_end date,
  p_added_by uuid, p_history text[]
) RETURNS TABLE(guard_id uuid, outcome text)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key    text := lower(btrim(regexp_replace(coalesce(p_display_name, ''), '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')));
  v_holder uuid;
  v_pair   text;
  v_tbl    text;
  v_col    text;
  v_hit    boolean := false;
BEGIN
  IF v_key = '' THEN RAISE EXCEPTION 'empty name' USING ERRCODE = '22023'; END IF;
  -- A NULL here would make the advisory lock below a silent no-op (it is STRICT), so refuse it first.
  IF p_detachment_id IS NULL OR p_period_start IS NULL OR p_period_end IS NULL OR p_added_by IS NULL THEN
    RAISE EXCEPTION 'detachment, period and added_by are required' USING ERRCODE = '22023';
  END IF;
  -- PR 3b-1 (B11): refuse a period the store did not serve (the SQL twin of isServedInPeriod, same constant text as the TypeScript
  -- CLOSED_BEFORE_PERIOD in lib/dmc-add-guard.ts). Before ANY write; a raise rolls the whole call back. An unknown store is left to the
  -- employees foreign key.
  IF EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = p_detachment_id)
     AND NOT public.dmc_store_served_in_period(p_detachment_id, p_period_start, p_period_end) THEN
    RAISE EXCEPTION 'This store closed before this period.' USING ERRCODE = 'P0001';
  END IF;
  -- Validate the WHOLE history list up front (not only when a holder exists): only a real FK column of a
  -- public table into employees may be probed.
  FOREACH v_pair IN ARRAY coalesce(p_history, ARRAY[]::text[]) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.contype = 'f' AND c.confrelid = 'public.employees'::regclass
         AND r.relname = split_part(v_pair, '.', 1) AND a.attname = split_part(v_pair, '.', 2)) THEN
      RAISE EXCEPTION 'not a guard-history FK: %', v_pair USING ERRCODE = '22023';
    END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-placeholder:' || p_detachment_id::text || ':' || v_key, 0));

  -- Wedge guard (under the lock): a row still holding THIS name's open key although it no longer answers to the
  --    name — promoted (is_placeholder = false), given a guard code, or renamed — gives the key back. Without
  --    this, step 3's INSERT would hit the unique index for good (the name is un-addable on this detachment),
  --    and step 1 would call a renamed row "already on this DMC". Only the open key moves: the row and its
  --    permanent name key stay as they are. Same normalization expression as v_key above.
  UPDATE public.employees SET placeholder_open_key = NULL
   WHERE detachment_id = p_detachment_id AND placeholder_open_key = v_key
     AND NOT coalesce(is_placeholder AND guard_code IS NULL
                      AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key, false);

  -- 0. Adopt placeholders the pre-PR D code wrote (no keys) for this name — the Part 1/Part 2 backfill rule,
  --    scoped to this name and run under the lock, so a claim made between the deploy and Part 2 still sees
  --    an old row already on this DMC (Codex follow-up P1-1). Never-keyed rows only: a RETIRED holder always
  --    has its name key, so it is never re-opened here.
  IF NOT EXISTS (SELECT 1 FROM public.employees WHERE detachment_id = p_detachment_id AND placeholder_open_key = v_key) THEN
    UPDATE public.employees SET placeholder_open_key = v_key
     WHERE id = (SELECT id FROM public.employees
                  WHERE detachment_id = p_detachment_id AND is_placeholder AND guard_code IS NULL
                    AND employee_type = 'guard' AND placeholder_name_key IS NULL
                    AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key
                  ORDER BY created_at DESC, id ASC LIMIT 1);
  END IF;
  UPDATE public.employees SET placeholder_name_key = v_key
   WHERE detachment_id = p_detachment_id AND is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
     AND placeholder_name_key IS NULL
     AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key;

  -- 1. Any same-name placeholder (open OR retired) already on THIS period's roster → nothing to do.
  SELECT e.id INTO v_holder
    FROM public.employees e
    JOIN public.dmc_added_guards g ON g.guard_id = e.id
   WHERE e.detachment_id = p_detachment_id AND e.is_placeholder AND e.placeholder_name_key = v_key
     AND lower(btrim(regexp_replace(e.full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key   -- a renamed row no longer answers to the name
     AND g.detachment_id = p_detachment_id AND g.period_start = p_period_start AND g.period_end = p_period_end
   LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT v_holder, 'already_on_dmc'::text; RETURN;
  END IF;

  -- 2. The current holder of the name, if any.
  SELECT e.id INTO v_holder FROM public.employees e
   WHERE e.detachment_id = p_detachment_id AND e.placeholder_open_key = v_key AND e.is_placeholder
   FOR UPDATE;
  IF FOUND THEN
    FOREACH v_pair IN ARRAY coalesce(p_history, ARRAY[]::text[]) LOOP
      v_tbl := split_part(v_pair, '.', 1);
      v_col := split_part(v_pair, '.', 2);   -- validated above
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I = $1)', v_tbl, v_col) INTO v_hit USING v_holder;
      EXIT WHEN v_hit;
    END LOOP;
    IF NOT v_hit THEN
      INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by)
      VALUES (p_detachment_id, v_holder, p_period_start, p_period_end, p_added_by)
      ON CONFLICT DO NOTHING;   -- defensive only: step 1 already returned if this holder is on this roster, and the lock serializes same-name claims
      RETURN QUERY SELECT v_holder, 'reused'::text; RETURN;
    END IF;
    -- History: never hand it to a new same-name person. Retire (it keeps its rows and its name key).
    UPDATE public.employees SET placeholder_open_key = NULL WHERE id = v_holder;
  END IF;

  -- 3. A fresh placeholder takes the name, linked in the same transaction.
  INSERT INTO public.employees (full_name, employee_type, status, detachment_id, guard_code, is_placeholder,
                                placeholder_open_key, placeholder_name_key)
  VALUES (btrim(p_display_name), 'guard', 'on_duty', p_detachment_id, NULL, true, v_key, v_key)
  RETURNING id INTO v_holder;
  INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by)
  VALUES (p_detachment_id, v_holder, p_period_start, p_period_end, p_added_by);
  RETURN QUERY SELECT v_holder, 'inserted'::text;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[]) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. catalog postconditions (pg_catalog only: function settings and grants)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  v_bad text;
BEGIN
  IF to_regprocedure('public.cron_materialize_due_requests()') IS NOT NULL THEN
    RAISE EXCEPTION 'closed-store request/awol/dmc: the argument-less cron_materialize_due_requests() is still there (an overload would make the old call ambiguous)';
  END IF;
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.materialize_one_request(uuid, text)', true,  'search_path=public, pg_catalog', ARRAY['authenticated', 'service_role']),
      ('public.cron_materialize_due_requests(boolean)', true, 'search_path=public, pg_catalog', ARRAY['service_role']),
      ('public.revert_awol_unverified(uuid)', true,         'search_path=public', ARRAY['service_role']),
      ('public.apply_awol_unverified(uuid, uuid)', true,    'search_path=public', ARRAY['service_role']),
      ('public.dmc_store_served_in_period(uuid, date, date)', false, 'search_path=public, pg_temp', ARRAY['service_role']),
      ('public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])', false, 'search_path=public, pg_temp', ARRAY['service_role'])
    ) AS f(sig, definer, cfg, roles)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(f.sig)
   WHERE p.oid IS NULL
      OR p.prosecdef IS DISTINCT FROM f.definer
      OR NOT (f.cfg = ANY (COALESCE(p.proconfig, ARRAY[]::text[])))
      OR (SELECT COALESCE(array_agg(r.rolname::text ORDER BY r.rolname), ARRAY[]::text[])
            FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
            JOIN pg_roles r ON r.oid = a.grantee
           WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'postgres') IS DISTINCT FROM f.roles
      OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'closed-store request/awol/dmc: settings or grants differ from the intended ones for: %', v_bad;
  END IF;
END
$post$;
