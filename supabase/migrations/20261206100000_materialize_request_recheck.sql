-- Guard Request materialize: re-check the request under its own lock, a busy-store answer, and a per-request catch in the cron loop
-- (issues #2131, #2132; the store-specific busy sentence the owner approved on top; follow-ups of PR #2095 items R8-F1 / R8-F2).
--
-- Both functions are restated from the NEWEST body on main (20261128100100_closed_store_request_awol_dmc.sql sections 1 and 2; no later
-- migration redefines them) with EVERY function-level SET carried (search_path TO 'public', 'pg_catalog'), SECURITY DEFINER kept and the exact
-- ACL re-asserted (h28 / h33). Nothing else in either body changes.
--
--  1. public.materialize_one_request(uuid, text)                                           [#2131]
--     The function read the request with a plain SELECT, tested materialized_movement_id and status on that copy, and only THEN waited for the
--     guard's row lock (a bulk apply of up to 200 guards holds those locks for its whole batch). Nothing was re-read after the wait and the
--     closing UPDATE is keyed on id alone, so (a) a request cancelled or un-approved by an admin while the materialize waited was still
--     materialized (a movement filed, the guard flipped, the link stamped on a cancelled / pending request), and (b) two callers on the same
--     approved request (the cron and an admin's "Materialize now") both passed the plain checks, the second waited on the guard, then filed a
--     SECOND movement and overwrote the link, leaving the first movement applied and orphaned.
--     Now, right after the guard FOR UPDATE and before the EWT01 check, the request is re-read WITH a row lock (SELECT ... FROM guard_requests
--     WHERE id = p_request_id FOR NO KEY UPDATE) into the same record the rest of the body uses (so every column the movement is built from is the
--     committed one, not the stale copy). If the request is gone, no longer `approved`, already carries materialized_movement_id, or now names a
--     DIFFERENT guard than the one just locked (defence in depth: no app path edits subject_guard_id), the call
--     RAISES with the NEW SQLSTATE EWT03 ("it changed while waiting") and writes nothing. The early plain-read checks are unchanged
--     (already materialized -> RETURN the existing id; not approved -> 'Cannot materialize a <status> request'), so a call that finds the
--     request in that state BEFORE it waits behaves exactly as before; EWT03 is only the race.
--     LOCK ORDER. Guard (employees) row first, then the request row, then (transfer only) the target store's row FOR SHARE inside
--     gm_closed_store_conflict. Every other writer that holds both a guard row and a request row in one transaction takes them in the same
--     order: gm_revert_request_restoring_guard (20261111210000 5b, restated by 20261128100000 (4)) locks the guard in
--     gm_restore_guard_after_request_revert (employees ... FOR UPDATE) and only then runs its guarded UPDATE of guard_requests, and it never
--     takes a store lock after the request. The request lock is FOR NO KEY UPDATE, not FOR UPDATE (R1-F2): every insert into a table that
--     references guard_requests(id) (guard_request_audit, comments, co-guard votes, access log, notifications) takes FOR KEY SHARE on the
--     request row until its transaction ends, and FOR KEY SHARE conflicts with FOR UPDATE but NOT with FOR NO KEY UPDATE. The nightly
--     cron's blocked / closed-store breadcrumb inserts hold exactly those locks on their requests for the rest of the run and take guard
--     row locks afterwards (the loop, then the auto-return UPDATE), so with FOR UPDATE an admin's "Materialize now" on a breadcrumbed
--     request (guard lock first, then a wait on the request) could close a deadlock cycle with the cron (request -> guard). FOR NO KEY
--     UPDATE still conflicts with every writer this lock serializes (a status UPDATE, another materialize, a DELETE) and does not wait
--     for the cron's breadcrumb locks, so no request -> guard wait order exists. The guard lock stays FOR UPDATE.
--     DEFERRAL ROW (R3-B1): the nightly run takes deferral-row locks (its stale and expiry DELETEs at the top, the handler's upsert in the
--     loop) and keeps them until it commits, and it takes guard rows afterwards (the loop, the auto-return UPDATE). So materialize_one_request,
--     which holds the guard first, must never WAIT on a deferral row: that would be guard -> deferral against the cron's deferral -> guard.
--     Its deferral DELETE therefore deletes only a row it can lock at once (a locking sub-select that skips locked rows picks the ctid);
--     a row the cron holds is left, and the cron's stale pass deletes it on the next run (the request is materialized, which that pass
--     matches). That DELETE is the only deferral-table access on the materialize path, so the materialize path never waits on a
--     deferral row (whoever holds it). The cron may wait for a deferral row an admin's materialize still holds, but a wait the other side
--     never answers with a wait of its own closes no cycle. The remaining guard_requests writers (transitionStatus' plain status UPDATE for approve / flag /
--     cancel without a restore, the movement-delete link clear, ON DELETE SET NULL, which the bulk undo reaches after its guard lock) lock no
--     employees row after the request, and no writer takes a store row and then a request row (set_detachment_status /
--     auto_close_ended_detachment only READ guard_requests). So guard -> request -> store adds no cycle; no request -> guard order exists.
--  2. (store busy sentence) materialize_one_request, transfer branch
--     The gm_closed_store_conflict call is wrapped in a sub-block: its bounded FOR SHARE on the target store (lock_timeout 5 s, 20261111210000
--     :118,139) used to surface as a raw 55P03 from the whole call. It is now answered with RAISE ... USING ERRCODE = 'EWT04' ("the target
--     store's record is busy, nothing was written, retry in a minute"). EWT02 (the store has closed) is raised outside the sub-block and
--     propagates unchanged. EWT04 means BUSY, RETRY; EWT01 / EWT02 / EWT03 are not retries of the same call.
--  3. public.cron_materialize_due_requests(boolean)                                         [#2132]
--     The per-request handler named only EWT01 and EWT02; a 55P03 from the store lock (a store termination or any transaction that touched that
--     detachment row, still open after 5 s) propagated out of the function and rolled back the WHOLE run: every other request, the blocked
--     breadcrumbs written earlier in the call, and the swap / consecutive day-off auto-returns, and the route threw with nothing notified.
--     The handler now also catches EWT03, EWT04, lock_not_available and deadlock_detected PER REQUEST: the sub-block's writes are already rolled
--     back, so the request stays `approved` and unmaterialized and is retried by the next run; one line is written
--     with RAISE LOG (constant text, the request id and the SQLSTATE only: no names, no free text) and the loop continues. NO new out_event
--     is added: the deployed route maps an unknown event to a fan-out failure, and a skipped request has nothing to notify. Any other error
--     still aborts the run, as before.
--     DEFERRED REQUESTS STAY ELIGIBLE (R1-B2) ... BUT ONLY WHILE APPLYING THEM STILL MAKES SENSE (R2-B1). The job runs once a day and selects
--     start_date BETWEEN today - 3 AND today, so a request deferred on its LAST window day would never be retried and nobody would know. The
--     handler therefore records the deferral in a DEDICATED table, public.guard_request_materialize_deferrals (section 0: one row per
--     request, upserted by the handler's own sub-block; only this SECURITY DEFINER owner path reads or writes it). The two blocked passes
--     and the materialize loop select an approved, unmaterialized request whose start_date is on or before today when it is inside the
--     window OR it has a deferral row AND its period is not over (below). It stays eligible until it materializes (materialize_one_request
--     deletes the row after the link UPDATE), is cancelled / un-approved, expires, or is blocked (permanently-out guard: the blocked pass,
--     the same breadcrumb and event as ever; closed target store: the same skip / breadcrumb / EWT02 paths).
--     TRUST (security review). Eligibility NEVER reads guard_request_audit: that table's "authenticated_insert" policy (20260518100500) lets
--     ANY active user insert ANY audit row, so a user could plant a 'materialization deferred:' row and make an old approved request
--     eligible. The deferral table has RLS enabled, NO policy and NO grant to any role (REVOKE ALL from PUBLIC, anon, authenticated and
--     service_role; the DEFINER owner bypasses both), so a client cannot write it at all.
--     The handler still writes the human-readable audit row ONCE ('materialization deferred: record busy or request changed (SQLSTATE
--     <code>)'; constant text plus the code; actor NULL, 'cron', the current status on both sides; a NOT EXISTS keeps it to one), for the
--     request history only: it is informational and nothing selects on it.
--     PERIOD OVER (R2-B1). A deferred request older than the window is only eligible while applying it still helps, because the status
--     it sets must be returned by something:
--       transfer              always (the move is the end state; nothing to return);
--       vacation_leave        end_date IS NULL OR end_date >= today (the column is NOT NULL for this type by chk_vl_dates; the NULL arm is
--                             defensive): a leave whose last day has passed would put the guard on leave with nobody to bring him back;
--       swap_day_off          start_date >= today - 4: the auto-return below takes BETWEEN today - 4 AND yesterday, so a materialize on the
--                             oldest eligible day is auto-returned in the SAME run (after the loop); one day older would never return;
--       consecutive_day_off   start_date >= today - 5: its auto-return window is BETWEEN today - 5 AND today - 2, same reasoning.
--     A deferred request outside its bound is NOT applied: an expiry pass before the loop writes ONE audit row 'materialization expired:
--     period over while deferred' (NOT EXISTS once-guard), deletes its deferral row and RAISEs LOG a constant line; no out_event. The same
--     pass drops deferral rows of requests no longer approved / already materialized, so a request approved again later starts clean.
--     'materialization deferred:' / 'materialization expired:' cannot collide with the 'materialization blocked:%' checks (different word,
--     and each LIKE is anchored on its own prefix). Every audit / deferral write in the handler has its own sub-block: a lock wait there
--     is logged and never aborts the run. The activity timeline prints the reason verbatim with the 'cron' actor (no code change).
--
-- ROLLBACK (no app change is needed first; the app maps EWT03 / EWT04 to fixed sentences and treats any other error as before): restore
-- public.materialize_one_request(uuid, text) and public.cron_materialize_due_requests(boolean) to their 20261128100100_closed_store_request_
-- awol_dmc.sql sections 1 and 2 bodies (CREATE OR REPLACE, same signatures, same ACL and COMMENT), THEN DROP TABLE public.
-- guard_request_materialize_deferrals (nothing but the new bodies reads it; after the old bodies are back no function references it). Any
-- 'materialization deferred:' / 'materialization expired:' audit rows written meanwhile are history and stay. Rehearsed by scripts/sql-arms/
-- 20261206100000-materialize-request-recheck-rollback.mjs (md5 of pg_get_functiondef, proconfig, proacl, prosecdef and the comment compared
-- with the baseline, and the table gone).
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just replaced (function settings, grants and source text);
-- it names no production row and holds on a from-zero replay exactly as on production.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 0. the deferral table: which approved requests the nightly run could not file yet (written and read ONLY by the DEFINER functions below)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.guard_request_materialize_deferrals (
  request_id        uuid        PRIMARY KEY REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  first_deferred_at timestamptz NOT NULL DEFAULT now(),
  last_deferred_at  timestamptz NOT NULL DEFAULT now(),
  last_sqlstate     text        NOT NULL,
  defer_count       integer     NOT NULL DEFAULT 1
);

ALTER TABLE public.guard_request_materialize_deferrals ENABLE ROW LEVEL SECURITY;

-- Grants (h27, h29, h32): closed, and nothing granted back. No policy either: RLS with no policy admits no session role. The owner of the
-- two SECURITY DEFINER functions below bypasses both, so they need nothing; service_role does not touch the table directly.
-- table-grant-ok: guard_request_materialize_deferrals: no role holds any privilege and there is no policy; only the SECURITY DEFINER functions (owner) read and write it, because eligibility to materialize past the 3-day window must not be writable by a client (guard_request_audit is: its insert policy admits every active user).
REVOKE ALL ON public.guard_request_materialize_deferrals FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.guard_request_materialize_deferrals IS
  'Approved guard requests the nightly materialize could not file yet (busy record, changed request): one row per request. '
  'Read by cron_materialize_due_requests to keep such a request eligible after start_date has left the 3-day window while its period is not over; '
  'deleted when it materializes or expires. Server-only: RLS on, no policy, no grant (a client-writable table must never decide eligibility).';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. materialize_one_request: the request re-read under its lock (EWT03) and the busy-store answer (EWT04)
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
  v_current         RECORD;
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

  -- #2131: the plain read above ran BEFORE the wait for the guard lock, so a cancel / un-approve / second materialize may have committed
  -- while we waited. Re-read the request WITH its row lock (lock order guard -> request, as gm_revert_request_restoring_guard) into the
  -- record the rest of the body builds the movement from, and refuse a request that is no longer approved or already materialized.
  -- Nothing has been written yet, so the raise leaves everything untouched.
  SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
         start_date, end_date, reason, status, approved_by, filing_supervisor_id,
         materialized_movement_id
  INTO   v_current
  FROM   public.guard_requests
  WHERE  id = p_request_id
  FOR NO KEY UPDATE;

  -- A request re-pointed at ANOTHER guard while we waited would make us write to a guard we never locked (the lock, the EWT01 check and the
  -- closed-store check above were taken for the guard of the first read), so that is refused too. No app path edits subject_guard_id; this
  -- is defence in depth against a direct admin / service-role UPDATE.
  IF NOT FOUND OR v_current.status IS DISTINCT FROM 'approved' OR v_current.materialized_movement_id IS NOT NULL
     OR v_current.subject_guard_id IS DISTINCT FROM r.subject_guard_id THEN
    RAISE EXCEPTION
      'Cannot materialize request %: it changed while waiting (status %, materialized %)',
      p_request_id, COALESCE(v_current.status, 'missing'), (v_current.materialized_movement_id IS NOT NULL)
      USING ERRCODE = 'EWT03';
  END IF;
  r := v_current;

  IF public.is_permanent_out_status(v_guard_status) THEN
    RAISE EXCEPTION
      'Cannot materialize a % request: the guard''s record is % (permanently out). A returning guard must be re-enrolled as a new guard with a new guard code first.',
      r.request_type, v_guard_status
      USING ERRCODE = 'EWT01';
  END IF;

  -- A transfer onto a store that has closed is a mistake the request must be re-pointed for: no unassign flag, nothing written.
  IF r.request_type = 'transfer' THEN
    -- the helper's FOR SHARE on the target store is bounded by its own 5 s lock_timeout: a store termination (or any transaction that
    -- touched that row) still open after that surfaces as EWT04 "busy, retry", with nothing written. EWT02 is raised OUTSIDE this
    -- sub-block and propagates unchanged.
    BEGIN
      v_conf := public.gm_closed_store_conflict(v_guard_status, v_guard_det, 'on_duty', r.admin_assigned_detachment_id);
    EXCEPTION
      WHEN lock_not_available THEN
        RAISE EXCEPTION
          'Cannot materialize request %: the target store % is busy (its record is locked by another change); nothing was written, try again shortly',
          p_request_id, r.admin_assigned_detachment_id
          USING ERRCODE = 'EWT04';
    END;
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

  -- a deferral recorded by an earlier busy night has done its job (the cron's eligibility reads this table, nothing else). This DELETE must
  -- NEVER WAIT (R3-B1): the guard is already held here, and the nightly run holds deferral-row locks (its stale / expiry DELETE, its handler
  -- upsert) until it commits while it still needs guard rows later (the loop, the auto-return UPDATE), so a wait here would close a
  -- guard -> deferral / deferral -> guard cycle. Only a row that can be locked right now is deleted (the ctid list comes from a locking
  -- sub-select that skips rows another session holds); a row the cron holds stays, and the cron's own stale pass removes it on its next run
  -- (the request is materialized now, so that pass's materialized_movement_id IS NOT NULL arm matches it). Nothing reads a leftover row
  -- meanwhile: every eligibility test also requires materialized_movement_id IS NULL.
  DELETE FROM public.guard_request_materialize_deferrals
  WHERE  ctid = ANY (ARRAY(
           SELECT d.ctid
           FROM   public.guard_request_materialize_deferrals d
           WHERE  d.request_id = r.id
           FOR UPDATE SKIP LOCKED));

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
  'A transfer whose target store has closed raises EWT02 (nothing written; DETAIL is the helper''s JSON reply); a permanently-out guard raises EWT01. '
  'The request is re-read under its row lock after the guard lock: one that was cancelled, un-approved or materialized while this call waited raises EWT03 (nothing written). '
  'A target store row still locked after the helper''s 5 s bound raises EWT04 (busy, retry; nothing written). '
  'On success the request''s guard_request_materialize_deferrals row (set by an earlier busy night) is deleted without ever waiting for it: a row another session (the nightly run) holds is skipped and left to the cron''s stale-deferral pass.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. cron_materialize_due_requests(p_emit_store_closed): the per-request handler also keeps EWT03 / EWT04 / lock timeouts / deadlocks local
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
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
  -- the oldest start_date a DEFERRED swap / consecutive day-off may still be applied for: the first day of its auto-return window below
  v_swap_floor     date := v_today - 4;
  v_consec_floor   date := v_today - 5;
  v_emit           boolean := COALESCE(p_emit_store_closed, false);
  v_rows           integer;
  v_code           text;
  r RECORD;
BEGIN
  -- Deferral rows of requests that are no longer approved or already materialized (cancelled, un-approved, filed by another caller) are
  -- stale: drop them, so a request approved again later starts clean. Its own sub-block: a lock wait here must not abort the run.
  BEGIN
    DELETE FROM public.guard_request_materialize_deferrals df
    USING  public.guard_requests gr
    WHERE  gr.id = df.request_id
    AND    (gr.status <> 'approved' OR gr.materialized_movement_id IS NOT NULL);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale deferral cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Expired deferrals (R2-B1): a deferred request older than the window whose period is over (see the migration header for the bounds) is
  -- NOT applied. ONE audit row (NOT EXISTS), the deferral row deleted, one constant RAISE LOG line, no out_event. Nothing was written to the
  -- guard, so no status is left that nothing returns.
  BEGIN
    WITH expired AS (
      DELETE FROM public.guard_request_materialize_deferrals df
      USING  public.guard_requests gr
      WHERE  gr.id = df.request_id
      AND    gr.status = 'approved'
      AND    gr.materialized_movement_id IS NULL
      AND    gr.start_date < v_catchup_start
      AND    NOT (CASE gr.request_type
                    WHEN 'transfer'            THEN true
                    WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                    WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                    WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                    ELSE false
                  END)
      RETURNING df.request_id AS rid
    ), crumbs AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization expired: period over while deferred'
      FROM   expired x
      JOIN   public.guard_requests gr ON gr.id = x.rid
      WHERE  NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization expired:%'
      )
      RETURNING request_id
    )
    SELECT count(*) INTO v_rows FROM expired;
    IF v_rows > 0 THEN
      RAISE LOG 'cron_materialize_due_requests: deferred request(s) expired, period over (not applied)';
    END IF;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: expired-deferral pass skipped (SQLSTATE %)', SQLSTATE;
  END;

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
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM public.guard_request_materialize_deferrals df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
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
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM public.guard_request_materialize_deferrals df
        WHERE  df.request_id = gr.id
        AND    CASE gr.request_type
                 WHEN 'transfer'            THEN true
                 WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                 WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                 WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                 ELSE false
               END))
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
  -- breadcrumbed and reported HERE, in the same run. EWT03 (the request changed while the call waited), EWT04 / lock_not_available (a store
  -- or guard row still locked after its bound) and deadlock_detected are kept per request too (#2132): the sub-block's writes are rolled
  -- back, the request stays approved and is retried by the next run, the loop carries on. Any other error aborts the run.
  -- A deferred request has a row in guard_request_materialize_deferrals (never the audit table, which any active user can write), which
  -- keeps it eligible here (and in the two blocked passes above) after start_date has left the 3-day window while its period is not over
  -- (vacation_leave: end_date >= today; swap day-off: start_date >= today - 4; consecutive day-off: start_date >= today - 5; transfer:
  -- always), until it materializes, is cancelled / un-approved, expires or is blocked (R1-B2, R2-B1).
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM public.guard_request_materialize_deferrals df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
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
      WHEN SQLSTATE 'EWT03' OR SQLSTATE 'EWT04' OR lock_not_available OR deadlock_detected THEN
        -- the sub-block's writes are already rolled back; the request stays approved and unmaterialized, the next run retries it.
        -- One constant line: the request id and the SQLSTATE only. No out_event: the deployed route maps an unknown event to a fan-out failure.
        RAISE LOG 'cron_materialize_due_requests: request % left approved for the next run (SQLSTATE %)', r.rid, SQLSTATE;
        v_code := SQLSTATE;
        -- The DEFERRAL ROW (R1-B2 / R2 trust fix): it keeps a request deferred on its LAST window day eligible for the selections above
        -- after start_date has left the 3-day window. It lives in a table only this DEFINER function writes (guard_request_audit is
        -- writable by every active user and is never read for eligibility). One row per request, upserted; only while the request is still
        -- approved and unmaterialized. Its own sub-block so a lock wait here cannot abort the run either.
        BEGIN
          INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate)
          SELECT gr.id, v_code
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_deferred_at = now(),
                last_sqlstate    = EXCLUDED.last_sqlstate,
                defer_count      = public.guard_request_materialize_deferrals.defer_count + 1;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral row not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
        -- ONE human-readable audit row per request for its history (informational only: nothing selects on it). Constant text plus the
        -- SQLSTATE; written once (the NOT EXISTS). Own sub-block, same reason.
        BEGIN
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                 format('materialization deferred: record busy or request changed (SQLSTATE %s)', v_code)
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization deferred:%'
          );
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral breadcrumb not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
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
  'breadcrumbed once and returned as blocked_store_closed, including one that closes between discovery and the loop (EWT02, same run). '
  'A request whose materialize raises EWT03 (changed while waiting), EWT04 / 55P03 (a store or guard row stayed locked) or 40P01 (deadlock) is left approved for the next run '
  '(one RAISE LOG line: request id and SQLSTATE; no event) and never aborts the other requests, the breadcrumbs or the auto-returns. '
  'It also gets a row in guard_request_materialize_deferrals (server-only; never the user-writable audit table), which keeps it selectable after start_date has left the 3-day window '
  'until it materializes, is cancelled / un-approved, is blocked or its period is over (vacation_leave: end_date < today; swap day-off: start_date < today - 4; consecutive day-off: start_date < today - 5; transfers never expire), '
  'plus ONE informational audit row ''materialization deferred: record busy or request changed (SQLSTATE <code>)'' (actor cron). '
  'A deferred request whose period is over is not applied: ONE audit row ''materialization expired: period over while deferred'', its deferral row deleted, no event.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. catalog postconditions (pg_catalog only: function settings, grants and the source text this migration adds)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.materialize_one_request(uuid, text)', ARRAY['authenticated', 'service_role'], ARRAY['EWT03', 'EWT04', 'guard_request_materialize_deferrals', 'SKIP LOCKED']),
      ('public.cron_materialize_due_requests(boolean)', ARRAY['service_role'], ARRAY['EWT03', 'EWT04', 'lock_not_available', 'deadlock_detected', 'materialization deferred: record busy or request changed (SQLSTATE %s)', 'materialization deferred:%', 'materialization expired: period over while deferred', 'guard_request_materialize_deferrals'])
    ) AS f(sig, roles, needles)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(f.sig)
   WHERE p.oid IS NULL
      OR p.prosecdef IS DISTINCT FROM true
      OR NOT ('search_path=public, pg_catalog' = ANY (COALESCE(p.proconfig, ARRAY[]::text[])))
      OR (SELECT COALESCE(array_agg(r.rolname::text ORDER BY r.rolname), ARRAY[]::text[])
            FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
            JOIN pg_roles r ON r.oid = a.grantee
           WHERE a.privilege_type = 'EXECUTE' AND r.rolname <> 'postgres') IS DISTINCT FROM f.roles
      OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)
      OR EXISTS (SELECT 1 FROM unnest(f.needles) AS n(needle) WHERE position(n.needle IN p.prosrc) = 0);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'materialize request recheck: settings, grants or body differ from the intended ones for: %', v_bad;
  END IF;
  -- the deferral table: present, RLS on, no policy, and an ACL that names nobody but the owner (no PUBLIC, no role, no column grant)
  SELECT string_agg(c.relname, ', ') INTO v_bad
    FROM pg_class c
   WHERE c.oid = to_regclass('public.guard_request_materialize_deferrals')
     AND (c.relkind <> 'r'
          OR NOT c.relrowsecurity
          OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
          OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a WHERE a.grantee <> c.relowner)
          OR EXISTS (SELECT 1 FROM pg_attribute at WHERE at.attrelid = c.oid AND at.attacl IS NOT NULL));
  IF v_bad IS NOT NULL OR to_regclass('public.guard_request_materialize_deferrals') IS NULL THEN
    RAISE EXCEPTION 'materialize request recheck: guard_request_materialize_deferrals is missing, has no RLS, has a policy or grants a role access';
  END IF;
  -- (R3-F1) both DEFINER functions reach the deferral table only as its owner (no grant, no policy). CREATE OR REPLACE keeps a function's
  -- EXISTING owner, so on a database where the functions and the table were created by different roles the cron's stale DELETE would raise
  -- 42501 (not caught by its handler: every nightly run aborts) and every materialize call would fail. Same owner, or a superuser, or fail here.
  SELECT string_agg(p.proname, ', ') INTO v_bad
    FROM pg_proc p
    JOIN pg_roles fo ON fo.oid = p.proowner
   WHERE p.oid IN (to_regprocedure('public.materialize_one_request(uuid, text)'), to_regprocedure('public.cron_materialize_due_requests(boolean)'))
     AND p.proowner IS DISTINCT FROM (SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass('public.guard_request_materialize_deferrals'))
     AND NOT fo.rolsuper;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'materialize request recheck: the owner of % is neither the owner of guard_request_materialize_deferrals nor a superuser (the functions could not use the table)', v_bad;
  END IF;
  IF to_regprocedure('public.cron_materialize_due_requests()') IS NOT NULL THEN
    RAISE EXCEPTION 'materialize request recheck: the argument-less cron_materialize_due_requests() is back (an overload would make the app call ambiguous)';
  END IF;
END
$post$;
