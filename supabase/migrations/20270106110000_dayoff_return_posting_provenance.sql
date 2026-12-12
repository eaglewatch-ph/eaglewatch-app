-- Back-to-back day-offs: restore the automatic return of the newer day-off in ENFORCE mode with an expired licence, with a provable record of which request
-- posted which movement (issue #2579); also closes #2558 (a false ledger note left by a posting that changes nothing).
--
-- WHAT WAS WRONG. Two day-offs of one guard, A (older) and B (newer, same type): B is posted onto the UNCHANGED status, so the employees trigger
-- (licence_posting_guard) returns early and writes NO ledger row for B; the one live licence_applied_ops row is A's. B's nightly return is checked against B's
-- own id, finds no live row of B, and (licence expired, enforce) is refused EWL01: a return hold + a blocked_licence_return notice, a person must return the
-- guard. PR #2557 tried to pass A's id (the borrow) and was cut after six rounds: nothing proved "this movement was posted FOR this request" (a client-writable
-- column, a re-pointed link, a hand-copied link, a re-created movement id, a backdated third request, an op that merely carries A's ids all stayed satisfiable).
--
-- WHAT THIS DOES.
-- (a) guard_request_postings: an OWNER-ONLY table (RLS on, no policy, every role revoked) written only by materialize_one_request (and only for the cron / service role or a caller with Deployment edit; R2-B2: an authenticated session with no user id is NOT the cron). One row per materialized
--     request: the movement it created, the guard, the request type and start date at that moment, and ledger_op_id = the licence_applied_ops row that was
--     live right after the posting UPDATE (the exact op B was posted onto). Only request_id has a foreign key (ON DELETE CASCADE); movement_id has none, on
--     purpose (the order of the existing SET NULL action and a new CASCADE cannot be proven). The row lives only while the request link equals its movement:
--     the AFTER UPDATE trigger guard_requests_postings_invalidate deletes it whenever the link, the guard or the start date changes or the request is not
--     approved (a revert that keeps the movement, a cancel with a kept movement, a deleted movement whose FK nulls the link, every hand repair).
--     (R2-B1) The movement's own state is admin-writable (admin-tier UPDATE policy, no column guard), so the AFTER UPDATE trigger
--     guard_movement_reports_postings_invalidate deletes the row of a movement that is cancelled / withdrawn, not applied, or re-assigned to another guard:
--     the withdrawal lives in the owner-only table and is one-way (a later flip back by an admin re-mints nothing). The cron keeps reading the live movement
--     state as a second check.
--     No back-fill: provenance cannot be proven after the fact. A request materialized before this migration, or a lender without a row, keeps today's own-id
--     check (fail closed: return hold + notice, a person returns the guard).
-- (b) cron_materialize_due_requests: the reversal is checked against COALESCE(<lender>, the request's own id). The lender is the request whose live ledger
--     row is the one B's posting pinned, and only when that row came from a posting of its own (request, movement, guard AND the same ledger row). The
--     strict-inverse proof stays in licence_grant_reversal_core. The locked recheck of the return loop gains the selection's window-or-hold predicate, so
--     a start date corrected out of the window between the selection and the locks no longer returns him (with the borrow it could release an expired guard).
-- (c) materialize_one_request: writes the posting row after the link UPDATE, and (#2558) notes the ledger op only when the status or store really changes
--     (an unchanged UPDATE never consumes the note, which then falsely named B as the poster of A's row).
-- STILL HELD on purpose (fail closed, unchanged, issue #2648): a mixed-type chain (swap then consecutive), a day-off posted by a movement / HR then B, and a
-- real undo or cancel of such a B in enforce with an expired licence (licence_unprovable). Out of scope: the SQL Deployment-edit gate of
-- materialize_one_request (issue #2647).
--
-- BACKOUT (all-or-none, one transaction; delivered as a separate owner script): CREATE OR REPLACE the two previous bodies (20261231200000 cron,
-- 20261227100100 materialize_one_request), each guarded by the md5 of the body installed here, then DROP both TRIGGERs, DROP both trigger FUNCTIONs and
-- DROP TABLE guard_request_postings. A later re-apply starts from an empty table. A backout restores #2558 and leaves completed returns as they are.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the three functions are exactly the bodies
-- this migration was written against (or the bodies this file writes: a re-run). gm_revert_request_restoring_guard is NOT replaced, but the invalidation
-- design assumes its link-clear / keep logic, so its body is pinned too.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_provenance$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('cron_materialize_due_requests',     'e05eb1cb716899c6a04c119d482fd7f1', 'db033c46a9775d83394e4dc262e4dfad'),
    ('materialize_one_request',           'd57623f3a5e8ffee65593476c7af1136',  '80b4d6f4dcb73d5a1de4d4160884e826'),
    ('gm_revert_request_restoring_guard', '35bd49ebeb7cdd65302e8dbbd260999e',      '35bd49ebeb7cdd65302e8dbbd260999e')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_return_posting_provenance: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_return_posting_provenance: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_dayoff_provenance$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. guard_request_postings (owner-only) and its invalidation trigger
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_request_postings (
  request_id   uuid        PRIMARY KEY REFERENCES public.guard_requests (id) ON DELETE CASCADE,
  movement_id  uuid        NOT NULL UNIQUE,   -- no foreign key / cascade on purpose: the row is dropped by the invalidation trigger when the request link changes
  employee_id  uuid        NOT NULL,          -- the guard at posting time
  request_type text        NOT NULL,          -- posted facts: trusted copies, compared at return
  start_date   date        NOT NULL,
  ledger_op_id bigint,                        -- the licence_applied_ops.id live right after the posting UPDATE; NULL if none (no foreign key: the ledger is append-only history)
  posted_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.guard_request_postings ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: guard_request_postings: no role holds any privilege and there is no policy; a row authorises a day-off return to borrow another request's ledger row, so it is written only by materialize_one_request and deleted only by guard_requests_postings_invalidate and guard_movement_reports_postings_invalidate (all SECURITY DEFINER, owner) and read only by cron_materialize_due_requests (owner). guard_requests and guard_movement_reports are writable by admins, so no column there could carry it.
REVOKE ALL ON public.guard_request_postings FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.guard_request_postings IS 'Owner-only proof that materialize_one_request created a movement for an approved request (#2579): request, movement, guard, type, start date and the ledger row live right after the posting. Written only by materialize_one_request, deleted by the trigger guard_requests_postings_invalidate when the link, guard, start date or approval changes, and by the trigger guard_movement_reports_postings_invalidate when the movement is cancelled, withdrawn, not applied or re-assigned. Read only by the nightly day-off return, to borrow the older request''s ledger row.';

CREATE OR REPLACE FUNCTION public.guard_requests_postings_invalidate()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  DELETE FROM public.guard_request_postings WHERE request_id = NEW.id;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_requests_postings_invalidate() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.guard_requests_postings_invalidate() IS 'AFTER UPDATE trigger function on guard_requests (#2579): drops the request''s guard_request_postings row whenever its movement link, guard or start date changes or it is no longer approved. SECURITY DEFINER because the callers (the revert RPC, a direct admin repair, the movement FK''s SET NULL) cannot write the owner-only table.';

DROP TRIGGER IF EXISTS guard_requests_postings_invalidate ON public.guard_requests;
CREATE TRIGGER guard_requests_postings_invalidate
  AFTER UPDATE ON public.guard_requests
  FOR EACH ROW
  WHEN (OLD.materialized_movement_id IS DISTINCT FROM NEW.materialized_movement_id
        OR OLD.subject_guard_id IS DISTINCT FROM NEW.subject_guard_id
        OR OLD.start_date IS DISTINCT FROM NEW.start_date
        OR NEW.status IS DISTINCT FROM 'approved')
  EXECUTE FUNCTION public.guard_requests_postings_invalidate();

-- (R2-B1) the same for the movement side. guard_movement_reports.review_status / applied_to_status / guard_id are writable by any active admin (admin-tier UPDATE
-- policy), so a movement that is cancelled, withdrawn, undone or re-assigned loses its proof for good: nothing re-mints the row, a flip back changes nothing.
CREATE OR REPLACE FUNCTION public.guard_movement_reports_postings_invalidate()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  DELETE FROM public.guard_request_postings WHERE movement_id = NEW.id;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_postings_invalidate() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.guard_movement_reports_postings_invalidate() IS 'AFTER UPDATE trigger function on guard_movement_reports (#2579, R2-B1): drops the guard_request_postings row of a movement that is cancelled / withdrawn, no longer applied or moved to another guard, so an admin flipping the movement back cannot restore the proof. SECURITY DEFINER because the callers cannot write the owner-only table.';

DROP TRIGGER IF EXISTS guard_movement_reports_postings_invalidate ON public.guard_movement_reports;
CREATE TRIGGER guard_movement_reports_postings_invalidate
  AFTER UPDATE ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (NEW.review_status IN ('cancelled', 'withdrawn')
        OR NEW.applied_to_status IS NOT TRUE
        OR OLD.guard_id IS DISTINCT FROM NEW.guard_id)
  EXECUTE FUNCTION public.guard_movement_reports_postings_invalidate();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. materialize_one_request: the previous body (20261227100100) + the conditional ledger note (#2558) + the posting row (#2579)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.materialize_one_request(p_request_id uuid, p_actor_role text DEFAULT 'cron'::text)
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
  v_lstate          text;
  v_lexp            date;
  v_lgen            uuid;
  v_lov             public.guard_request_licence_overrides%ROWTYPE;
  v_lover           boolean := false;
  v_moves           boolean;
  v_op              bigint;
  v_claims          text := nullif(current_setting('request.jwt.claims', true), '');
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
  SELECT status, detachment_id, license_expiry_date, license_generation INTO v_guard_status, v_guard_det, v_lexp, v_lgen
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

  -- expired-licence duty block: only a transfer POSTS the guard (the other request types move them off duty). A blocked person materializes only
  -- with the override recorded atomically at approval, for THIS employee and THIS store (checked before the NULL-safe licence compare), not yet used and
  -- for the licence as it still stands. Enforce raises EWL01 with nothing written (the request stays approved); report labels and proceeds.
  IF r.request_type = 'transfer' AND public.licence_is_posting(v_guard_status, v_guard_det, 'on_duty', r.admin_assigned_detachment_id, false) THEN
    SELECT s.state INTO v_lstate FROM public.licence_posting_state(r.subject_guard_id, v_today) s;
    IF v_lstate IN ('expired', 'missing') THEN
      SELECT o.* INTO v_lov FROM public.guard_request_licence_overrides o
       WHERE o.request_id = r.id AND o.employee_id = r.subject_guard_id AND o.target_detachment_id = r.admin_assigned_detachment_id
         AND r.status = 'approved' AND o.used_at IS NULL
         AND o.licence_expiry_date IS NOT DISTINCT FROM v_lexp AND o.license_generation IS NOT DISTINCT FROM v_lgen;
      IF FOUND THEN
        PERFORM public.licence_grant_internal('override', r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, 'materialize_one_request', v_lov.reason, v_lov.actor_id);
        v_lover := true;
      ELSIF public.licence_posting_mode() = 'enforce' THEN
        RAISE EXCEPTION '%', CASE WHEN v_lstate = 'missing' THEN 'No licence expiry date on file'
                                  ELSE 'Licence expired on ' || to_char(v_lexp, 'FMDD Mon YYYY') END
          USING ERRCODE = 'EWL01';
      ELSE
        PERFORM public.licence_grant_override(r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, NULL, 'materialize_one_request');
      END IF;
    ELSIF public.licence_posting_mode() = 'report' THEN
      PERFORM public.licence_grant_override(r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, NULL, 'materialize_one_request');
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

  IF v_lover THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lov.reason, licence_override_by = v_lov.actor_id, licence_override_at = v_lov.at WHERE id = v_movement_id;   -- display only (D7)
  END IF;
  -- provenance ledger: the row a later cancel or auto-return is checked against. The note is consumed only by an employees UPDATE that really changes
  -- the status or the store (licence_posting_guard returns early otherwise and leaves the note behind), so it is written only when this posting changes
  -- one of them: a day-off posted onto the SAME day-off status writes no ledger row and no stale note (#2558). Both values were read under the guard lock.
  v_moves := CASE WHEN r.request_type = 'transfer'
                  THEN v_guard_status IS DISTINCT FROM 'on_duty' OR v_guard_det IS DISTINCT FROM r.admin_assigned_detachment_id
                  ELSE v_guard_status IS DISTINCT FROM v_employee_status END;
  IF v_moves THEN
    PERFORM public.licence_note_applied_op_core(v_movement_id, r.id, r.subject_guard_id);
  END IF;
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

  -- #2579: the posting record. Only this function writes it: "this function created this movement for this approved request, and the ledger row that
  -- was live right after the status UPDATE is ledger_op_id" (NULL: none). The link UPDATE above fired guard_requests_postings_invalidate, which dropped any
  -- stale row of a reverted / re-approved request, so the upsert only ever replaces it (the primary key is the request).
  -- (R1-B3) The proof is written only for the cron (R2-B2: no JWT claims at all, or role service_role; NOT merely a null auth.uid(), which an authenticated session
  -- with claims but no sub also has) or a caller who may EDIT Deployment (the section gate the materializeNow action applies;
  -- the admin tier alone, all this function checks above, is not enough to mint authority for a later borrow). Any other admin materializes exactly as before
  -- but leaves no row: a later return that would borrow from this request is held (fail closed). Gating the materialization itself is issue #2647.
  IF v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role'
     OR (auth.uid() IS NOT NULL AND public.licence_override_actor_ok(auth.uid())) THEN
    SELECT l.id INTO v_op FROM public.licence_applied_ops l WHERE l.employee_id = r.subject_guard_id AND l.superseded_at IS NULL;
    INSERT INTO public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date, ledger_op_id)
    VALUES (r.id, v_movement_id, r.subject_guard_id, r.request_type, r.start_date, v_op)
    ON CONFLICT (request_id) DO UPDATE
      SET movement_id = EXCLUDED.movement_id, employee_id = EXCLUDED.employee_id, request_type = EXCLUDED.request_type,
          start_date = EXCLUDED.start_date, ledger_op_id = EXCLUDED.ledger_op_id, posted_at = now();
  END IF;

  -- single use: a request override is consumed by the materialization of its request, whether or not it was needed this night (a renewal later rejected
  -- would otherwise leave a live authority behind), so a reset link or a deleted movement can never replay it
  IF r.request_type = 'transfer' THEN
    UPDATE public.guard_request_licence_overrides SET used_at = now(), used_movement_id = v_movement_id WHERE request_id = r.id AND used_at IS NULL;
  END IF;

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

REVOKE ALL ON FUNCTION public.materialize_one_request(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.materialize_one_request(uuid,text) TO service_role, authenticated;
COMMENT ON FUNCTION public.materialize_one_request(uuid,text) IS $cmt$Materialize one approved guard request: movement row + employees.status flip + linkage + audit. Does NOT notify — every caller (guard-requests-materialize cron route, materializeNow action) fires request_materialized via fanOutNotifications so the kind routes through the registry. A transfer whose target store has closed raises EWT02 (nothing written; DETAIL is the helper's JSON reply); a permanently-out guard raises EWT01. The request is re-read under its row lock after the guard lock: one that was cancelled, un-approved or materialized while this call waited raises EWT03 (nothing written). A target store row still locked after the helper's 5 s bound raises EWT04 (busy, retry; nothing written). On success the request's guard_request_materialize_deferrals row (set by an earlier busy night) is deleted without ever waiting for it: a row another session (the nightly run) holds is skipped and left to the cron's stale-deferral pass. The ledger note for the posting is written only when the guard's status or store really changes. #2579: on success it also records the posting in guard_request_postings (request, movement, guard, type, start date and the ledger row live right after the status UPDATE; owner-only table), the proof the nightly day-off return needs to borrow the older request's ledger row; written only for the cron or a caller who may edit Deployment (licence_override_actor_ok), otherwise no row and a later borrow from it is held.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. cron_materialize_due_requests: the previous body (20261231200000) + the locked window recheck + the provenanced reversal (#2579)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
 RETURNS TABLE(out_event text, out_request_id uuid, out_guard_status text)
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
  tg RECORD;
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

  -- Licence holds (guard_request_licence_holds) of requests that no longer need them: the request is no longer approved; a materialize hold whose
  -- request is materialized; a return hold whose guard is no longer on that day-off status (back on duty through HR or an earlier run). Own sub-block, same reason.
  BEGIN
    DELETE FROM public.guard_request_licence_holds h
    USING  public.guard_requests gr
    WHERE  gr.id = h.request_id
    AND    (gr.status <> 'approved'
            OR (h.kind = 'materialize' AND gr.materialized_movement_id IS NOT NULL)
            OR (h.kind = 'materialize' AND gr.start_date < v_catchup_start AND NOT (CASE gr.request_type
                    WHEN 'transfer'            THEN true
                    WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                    WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                    WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                    ELSE false
                  END))
            OR (h.kind = 'return' AND NOT EXISTS (
                  SELECT 1 FROM public.employees e
                  WHERE  e.id = gr.subject_guard_id
                  AND    e.status = gr.request_type)));
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale licence hold cleanup skipped (SQLSTATE %)', SQLSTATE;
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

  -- Blocked materializations (guard permanently out): audit breadcrumb once per request (the
  -- NOT EXISTS guard, on its own 'guard record' prefix), and each NEWLY-breadcrumbed request comes back as a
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
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
      AND    a.reason LIKE 'materialization blocked: guard record%'
    )
    RETURNING guard_request_audit.request_id AS rid
  )
  SELECT 'blocked'::text, b.rid, e.status
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.rid
  JOIN   public.employees e ON e.id = gr.subject_guard_id;

  -- Closed-target transfers (3b-1), only for the new route (p_emit_store_closed): one breadcrumb per request under its own NOT EXISTS guard (the
  -- 'target store closed' prefix; a licence or permanently-out breadcrumb does not count), each newly-breadcrumbed request returned once as 'blocked_store_closed'. With the flag off nothing is written or returned (the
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
        SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                       UNION ALL
                       SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
        AND    a.reason LIKE 'materialization blocked: target store closed%'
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
  -- always), until it materializes, is cancelled / un-approved, expires or is blocked (R1-B2, R2-B1). A licence-refused request is kept eligible
  -- the same way by its 'materialize' hold (guard_request_licence_holds), NOT by a deferral row: the stuck sweep counts deferral nights.
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
          AND    a.reason LIKE 'materialization blocked: target store closed%'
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
            AND    a.reason LIKE 'materialization blocked: target store closed%'
          );
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows > 0 THEN
            out_event := 'blocked_store_closed'; out_request_id := r.rid; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        END IF;
      WHEN SQLSTATE 'EWL01' THEN
        -- the expired-licence duty block refused the posting (enforce only); the sub-block's writes are rolled back and the request stays approved.
        -- It is retried every night: a HOLD row (guard_request_licence_holds, kind 'materialize') keeps it selectable after start_date has left the
        -- 3-day window, under the deferral bounds (transfers never expire; vacation: end_date; swap day-off: -4; consecutive: -5), and remembers that
        -- the notice is still owed: the event is returned on every run until the route confirms delivery
        -- (no deferral row on purpose: guard_request_stuck_sweep counts deferral nights and would call a licence refusal a busy record). Delivery is confirmed by guard_request_licence_hold_mark_notified, so a failed fan-out is retried, not lost. ONE audit row per request for history, deduped
        -- on its own prefix (a store-closed breadcrumb neither blocks nor is blocked by it). The batch never aborts.
        BEGIN
          INSERT INTO public.guard_request_licence_holds (request_id, kind)
          SELECT gr.id, 'materialize'
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
                notified_at     = CASE WHEN public.guard_request_licence_holds.kind = EXCLUDED.kind THEN public.guard_request_licence_holds.notified_at END,
                kind            = EXCLUDED.kind;
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired'
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked: licence%'
          );
          IF EXISTS (SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = r.rid AND h.kind = 'materialize' AND h.notified_at IS NULL) THEN
            out_event := 'blocked_licence'; out_request_id := r.rid; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % licence hold not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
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
  -- #2535: a newer approved, materialized leave of the same type of that guard owns the status: this request is never the one that returns him
  -- (if the newer leave's own return is due, THAT request is selected here: one request per guard, one auto_returned event). Applies to the window
  -- arm too: an older day-off still inside its window must not end the newer one on its first day. Only a newer request this selection can still pick
  -- excludes (inside its window, not yet due, or holding a return hold): one past its window with no hold would never return him, and must not strand
  -- the older one. "Newer" is (start_date, id), so two requests with the same start_date still leave exactly one winner.
  AND    NOT EXISTS (
    SELECT 1 FROM public.guard_requests n
    WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
    AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
    AND    (n.start_date, n.id) > (gr.start_date, gr.id)
    AND    (n.start_date >= v_swap_floor
            OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')))
  AND    (gr.start_date BETWEEN (v_today - 4) AND v_yesterday
          OR (gr.start_date <= v_yesterday AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return')))
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  -- #2535: a newer approved, materialized leave of the same type of that guard owns the status: this request is never the one that returns him
  -- (if the newer leave's own return is due, THAT request is selected here: one request per guard, one auto_returned event). Applies to the window
  -- arm too: an older day-off still inside its window must not end the newer one on its first day. Only a newer request this selection can still pick
  -- excludes (inside its window, not yet due, or holding a return hold): one past its window with no hold would never return him, and must not strand
  -- the older one. "Newer" is (start_date, id), so two requests with the same start_date still leave exactly one winner.
  AND    NOT EXISTS (
    SELECT 1 FROM public.guard_requests n
    WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
    AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
    AND    (n.start_date, n.id) > (gr.start_date, gr.id)
    AND    (n.start_date >= v_consec_floor
            OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')))
  AND    (gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
          OR (gr.start_date <= v_two_days_ago AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return')))
  AND    e.status = 'consecutive_day_off';

  -- One guard at a time, each in its own sub-block (the run is ONE transaction: an uncaught refusal, lock wait or deadlock would roll the whole run
  -- back). The return is a reversal checked against the provenance ledger (the core issues nothing when the write is not a posting). A guard the licence
  -- block refuses stays on leave this run, gets no auto_returned row, and is retried every night (a 'return' hold keeps it selectable after the window
  -- closes); the notice event is returned until the route confirms delivery, so the person is not left unseen.
  FOR tg IN SELECT x.subject_guard_id, x.request_id FROM tmp_returned_guards x ORDER BY x.request_id LOOP
    BEGIN
      -- (#2535) Lock the guard first, then re-check in a SEPARATE statement (a new snapshot): the selection above ran before any lock, so an admin may
      -- have materialized a newer leave of this type meanwhile (the status is the same, so only the request tells). If so the request is no longer his return.
      PERFORM 1 FROM public.employees e1 WHERE e1.id = tg.subject_guard_id FOR NO KEY UPDATE;
      PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = tg.request_id FOR NO KEY UPDATE;
      IF NOT EXISTS (
        SELECT 1 FROM public.guard_requests g2 JOIN public.employees e2 ON e2.id = g2.subject_guard_id
        WHERE  g2.id = tg.request_id AND g2.subject_guard_id = tg.subject_guard_id AND g2.status = 'approved' AND e2.status = g2.request_type
        -- (#2579) the selection's own window-or-hold predicate again, under the locks: a date corrected out of the window between the selection and the
        -- locks (the filer guard freezes dates only for authenticated callers) must not return him, and with the borrow below it could release an expired guard
        AND    (   (g2.request_type = 'swap_day_off'        AND g2.start_date BETWEEN (v_today - 4) AND v_yesterday)
                OR (g2.request_type = 'consecutive_day_off' AND g2.start_date BETWEEN (v_today - 5) AND v_two_days_ago)
                OR (g2.start_date <= CASE g2.request_type WHEN 'swap_day_off' THEN v_yesterday ELSE v_two_days_ago END
                    AND EXISTS (SELECT 1 FROM public.guard_request_licence_holds hg WHERE hg.request_id = g2.id AND hg.kind = 'return')))
        AND    NOT EXISTS (
          SELECT 1 FROM public.guard_requests n
          WHERE  n.subject_guard_id = g2.subject_guard_id AND n.request_type = g2.request_type AND n.id <> g2.id
          AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
          AND    (n.start_date, n.id) > (g2.start_date, g2.id)
          AND    (n.start_date >= CASE g2.request_type WHEN 'swap_day_off' THEN v_swap_floor ELSE v_consec_floor END
                  OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')))
      ) THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        CONTINUE;
      END IF;
      -- (#2579) The reversal is checked against the ledger row that provably belongs to this request: its OWN id, or, for a newer day-off posted onto the
      -- UNCHANGED status (it wrote no ledger row), the id of the request whose live ledger row that posting found. "Provably" is guard_request_postings (written
      -- by materialize_one_request alone, invalidated by every change of link / guard / date / approval): B's own posting names the exact ledger row live
      -- when B was posted, that row is live NOW, and it came from a posting of its own (request, movement, guard and the very same ledger row). Anything
      -- else (no row, a corrected request, another leave period, a pre-migration lender, a movement-posted day-off) finds no lender and keeps the request's
      -- own id: the core refuses (EWL01) as before, with the usual return hold. The strict-inverse proof stays in the core.
      PERFORM public.licence_grant_reversal_core(NULL,
                COALESCE((SELECT l.request_id
                          FROM   public.guard_request_postings p
                          JOIN   public.guard_requests m          ON m.id = p.request_id
                          JOIN   public.guard_movement_reports mv ON mv.id = p.movement_id
                          JOIN   public.licence_applied_ops l     ON l.id = p.ledger_op_id
                          JOIN   public.guard_request_postings q  ON q.request_id = l.request_id AND q.movement_id = l.movement_id
                                                                 AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
                          JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id
                          WHERE  p.request_id = tg.request_id
                          AND    l.employee_id = tg.subject_guard_id AND l.superseded_at IS NULL
                          AND    p.employee_id = tg.subject_guard_id AND m.subject_guard_id = tg.subject_guard_id
                          AND    m.materialized_movement_id = p.movement_id
                          AND    m.request_type = p.request_type AND m.start_date = p.start_date
                          AND    mv.guard_id = tg.subject_guard_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
                          -- (R1-B2) the CURRENT state of both movements, not only the posting rows: an undone lender (back to pending) or a cancelled borrower
                          -- leaves the employee and the live ledger row untouched, so neither may still vouch for the borrow
                          AND    lmv.guard_id = tg.subject_guard_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')), tg.request_id),
                tg.subject_guard_id, 'on_duty',
                (SELECT e0.detachment_id FROM public.employees e0 WHERE e0.id = tg.subject_guard_id), 'cron_auto_return', NULL);
      UPDATE public.employees SET status = 'on_duty' WHERE id = tg.subject_guard_id;
    EXCEPTION
      WHEN SQLSTATE 'EWL01' THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        -- A HOLD row (kind 'return') keeps the return selectable after its 4 / 5-day window has passed (while the request is approved and the guard
        -- is still on that day-off status) and remembers that the notice is still owed (returned every run until the route confirms delivery).
        -- ONE audit row for history under its own prefix. Own sub-block: a lock wait here must not abort the run.
        BEGIN
          INSERT INTO public.guard_request_licence_holds (request_id, kind)
          SELECT gr.id, 'return'
          FROM   public.guard_requests gr
          WHERE  gr.id = tg.request_id
          AND    gr.status = 'approved'
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
                notified_at     = CASE WHEN public.guard_request_licence_holds.kind = EXCLUDED.kind THEN public.guard_request_licence_holds.notified_at END,
                kind            = EXCLUDED.kind;
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired (return from day off)'
          FROM   public.guard_requests gr
          WHERE  gr.id = tg.request_id
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked: licence%'
          );
          IF EXISTS (SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = tg.request_id AND h.kind = 'return' AND h.notified_at IS NULL) THEN
            out_event := 'blocked_licence_return'; out_request_id := tg.request_id; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % licence return hold not written (SQLSTATE %)', tg.request_id, SQLSTATE;
        END;
      WHEN lock_not_available OR deadlock_detected THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % left for the next run (SQLSTATE %)', tg.request_id, SQLSTATE;
    END;
  END LOOP;

  -- (A return, held or inside its window, is skipped while a newer approved, materialized leave of the same type of that guard exists that can itself still be selected: the guard is
  -- then on THAT leave, and the old request's return must not end it early; the newer request returns him by its own dates.)
  -- Returned guards: their 'return' hold (if any) is done. Own sub-block; the next run's cleanup would also drop it (the guard is back on duty).
  BEGIN
    DELETE FROM public.guard_request_licence_holds h
    WHERE  h.kind = 'return'
    AND    h.request_id IN (SELECT t.request_id FROM tmp_returned_guards t);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: licence return hold cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  RETURN QUERY
  SELECT 'auto_returned'::text, t.request_id, NULL::text
  FROM   tmp_returned_guards t;

  DROP TABLE IF EXISTS tmp_returned_guards;
END;
$function$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests(boolean) TO service_role;
COMMENT ON FUNCTION public.cron_materialize_due_requests(boolean) IS $cmt$Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). Materializes approved guard_requests due in the 3-day catch-up window, auto-returns Swap/Consec day-offs, stamps blocked-materialization breadcrumbs — and returns one row per event for the route to fan notifications out from (no notification INSERTs here). p_emit_store_closed (default false = skip-only, the old route): when true a transfer whose target store has closed is breadcrumbed once and returned as blocked_store_closed, including one that closes between discovery and the loop (EWT02, same run). A request whose materialize raises EWT03 (changed while waiting), EWT04 / 55P03 (a store or guard row stayed locked) or 40P01 (deadlock) is left approved for the next run (one RAISE LOG line: request id and SQLSTATE; no event) and never aborts the other requests, the breadcrumbs or the auto-returns. It also gets a row in guard_request_materialize_deferrals (server-only; never the user-writable audit table), which keeps it selectable after start_date has left the 3-day window until it materializes, is cancelled / un-approved, is blocked or its period is over (vacation_leave: end_date < today; swap day-off: start_date < today - 4; consecutive day-off: start_date < today - 5; transfers never expire), plus ONE informational audit row 'materialization deferred: record busy or request changed (SQLSTATE <code>)' (actor cron). A deferred request whose period is over is not applied: ONE audit row 'materialization expired: period over while deferred', its deferral row deleted, no event. Expired-licence duty block (enforce mode): a posting refused with EWL01 is retried every night, not just for 3 days: a materialize refusal gets a licence hold in guard_request_licence_holds (server-only; NO deferral row, which the stuck sweep would count as a busy record) that keeps it eligible under the deferral bounds and remembers that its notice is owed. blocked_licence / blocked_licence_return are returned on every run while the hold's notified_at is NULL (the route stamps it through guard_request_licence_hold_mark_notified after a successful fan-out), so a failed fan-out is retried; ONE history audit row 'materialization blocked: licence expired%' per request, deduped separately from the store-closed ('target store closed') and permanently-out ('guard record') breadcrumbs. A swap / consecutive day-off return the block refused stays selectable after its 4 / 5-day window while a 'return' hold exists, the request is approved, the guard is still on that day-off status. A request is never auto-returned (window or hold) while a newer (by start_date, then id) approved, materialized request of the same type of that guard exists that can itself still be selected (inside its window, not yet due, or holding a return hold): the guard is on that leave, and it returns him by its own dates (one auto_returned event per guard, #2535). The return loop locks the guard row and the request row and re-checks, under those locks, that the request is still approved, still belongs to the locked guard, is still inside its return window (or holds a return hold) and that no such newer request exists, before returning him. The licence reversal is checked against the ledger row that provably belongs to the request: its own id, or, for a newer day-off posted onto the unchanged status (no ledger row of its own), the id of the request whose live ledger row it was posted onto, only when guard_request_postings (written by materialize_one_request alone, owner-only) proves B's posting, the exact ledger row pinned at that moment and the lender's own posting of that very row; anything else keeps the request's own id (refused with a return hold until a person returns the guard, as before; issue #2579). Holds are cleaned at the start of each run and after a successful return.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_provenance$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  v_role text;
  r record;
  v_src text;
BEGIN
  IF to_regclass('public.guard_request_postings') IS NULL THEN
    v_bad := v_bad || 'guard_request_postings is missing; ';
  ELSE
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.guard_request_postings'::regclass) THEN v_bad := v_bad || 'guard_request_postings has no RLS; '; END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.guard_request_postings'::regclass) <> 0 THEN v_bad := v_bad || 'guard_request_postings has a policy; '; END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_table_privilege(v_role, 'public.guard_request_postings', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN v_bad := v_bad || v_role || ' holds a privilege on guard_request_postings; '; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.guard_request_postings'::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on guard_request_postings; '; END IF;
    IF (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.guard_request_postings'::regclass) <> v_me THEN v_bad := v_bad || 'guard_request_postings is not owned by the migration role; '; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = 'public.guard_request_postings'::regclass AND k.contype = 'f'
                   AND k.confrelid = 'public.guard_requests'::regclass AND k.confdeltype = 'c') THEN v_bad := v_bad || 'the request_id foreign key does not cascade; '; END IF;
    IF (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = 'public.guard_request_postings'::regclass AND k.contype = 'f') <> 1 THEN v_bad := v_bad || 'guard_request_postings must have exactly one foreign key; '; END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_postings_invalidate'
                 AND NOT t.tgisinternal AND t.tgenabled = 'O') THEN v_bad := v_bad || 'the invalidation trigger is missing or disabled; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_postings_invalidate'
                 AND NOT t.tgisinternal AND t.tgenabled = 'O') THEN v_bad := v_bad || 'the movement invalidation trigger is missing or disabled; '; END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('cron_materialize_due_requests', 'materialize_one_request', 'guard_requests_postings_invalidate', 'guard_movement_reports_postings_invalidate') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF r.proacl IS NULL
       OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon'))
                  OR (a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'authenticated') AND r.proname <> 'materialize_one_request')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or (cron / trigger function) authenticated; ';
    END IF;
    IF r.proname NOT LIKE '%postings_invalidate' AND NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' is not executable by service_role; '; END IF;
    IF r.proname LIKE '%postings_invalidate' AND has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' is executable by service_role; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('cron_materialize_due_requests', 'materialize_one_request')) <> 2 THEN
    v_bad := v_bad || 'a replaced function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'cron_materialize_due_requests';
  IF v_src NOT LIKE '%#2579%' OR v_src NOT LIKE '%guard_request_postings%' OR v_src NOT LIKE '%#2535%' OR v_src NOT LIKE '%hg.kind = ''return''%' OR v_src NOT LIKE '%materialization blocked: licence%' OR v_src NOT LIKE '%lmv.review_status%' THEN
    v_bad := v_bad || 'cron_materialize_due_requests is not the new body; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request';
  IF v_src NOT LIKE '%v_moves%' OR v_src NOT LIKE '%INSERT INTO public.guard_request_postings%' OR v_src NOT LIKE '%EWT03%' OR v_src NOT LIKE '%licence_override_actor_ok%' OR v_src NOT LIKE '%request.jwt.claims%' THEN
    v_bad := v_bad || 'materialize_one_request is not the new body; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_return_posting_provenance postcondition failed: %', v_bad;
  END IF;
END
$post_dayoff_provenance$;
