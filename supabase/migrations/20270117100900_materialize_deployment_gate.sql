-- #2647 (PR A): posting a guard request in SQL needs Deployment edit access, and must not happen before the request's start date.
--
-- WHAT WAS WRONG. materialize_one_request (newest body 20270106110000) checked only that the caller is active and in the admin tier. The app's materializeNow action also
-- calls requireSectionEdit('deployment') and refuses a request whose start date has not arrived; the database did not. Any admin barred from Deployment write (or an admin with
-- no classification, or an authenticated session with claims but no sub) could post any approved request by calling the RPC directly, including one that starts next month.
-- #2579 deferred the gate to #2647 (20270106110000:30-31); it only kept such a caller from minting the posting proof row.
--
-- WHAT THIS DOES (materialize_one_request only; the body is 20270106110000's, md5 80b4d6f4dcb73d5a1de4d4160884e826, plus three changes):
--   (a) a Deployment-edit gate right after the admin-tier gate: a session caller (auth.uid() not null: a user, or a service key naming a user, R4-1) must pass
--       licence_override_actor_ok(auth.uid()) (the SQL twin of canEditSection(access, 'deployment'): active, admin tier, super admin / department manager, or one classification
--       that is not restricted from Deployment write, "any allowing classification wins"), else 42501 'Forbidden: Deployment edit access required to post a guard request'.
--       R2-B2: claims with no sub that are not the service role are refused the same way. Allowed as the system: no sub, an effective database role of service_role / postgres / supabase_admin (the SET ROLE name, else the login), and claims that are absent or say service_role (owner SQL, pg_cron, a migration, pgTAP; R1-B1, R2-B1, R2-F1: claims alone are never the system).
--       The nightly cron (a service key without a sub, role service_role) is the system. The cron always passes: it is the only SQL caller on main.
--   (b) the start-date gate, SQLSTATE EWT06 (EWT01-05, 44 and 99 are taken), right after the request row is re-read under its lock and before any write: start_date > the Manila date
--       of the transaction raises 'Cannot materialize this request before its start date' with DETAIL = {"start_date":"YYYY-MM-DD","today":"YYYY-MM-DD"} (the EWT02 pattern). It binds
--       EVERY caller, the system included (owner decision 2026-12-02: the app never allowed an early post). The cron selects start_date <= the same Manila date under the same
--       locks, so the gate cannot fire for it. The audit wording 'materialized on-demand (start_date is ...)' is therefore unreachable and kept with a comment.
--   (c) the posting-row condition is unchanged (defence in depth); its comment no longer says the gate is a later issue.
-- The app sees no change but a mapped message for EWT06 (lib/guard-requests/materialize-errors.ts); only direct RPC / table callers lose access. PR B (the table-write rules:
-- a restricted admin can still create or approve a request by direct table write, the cron then posts it) is a separate migration that builds after this one is merged.
--
-- BACKOUT (owner script, ONE transaction, md5-guarded; run as the migration role):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DO $backout_materialize_gate$ BEGIN
--     IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request') <> 1
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request') <> '6e917b04fd943ca0db4ce7ea32f6c6f9' THEN
--       RAISE EXCEPTION 'backout: materialize_one_request is not the body of 20270117100900 (nothing changed)';
--     END IF;
--   END $backout_materialize_gate$;
--   -- then, verbatim from 20270106110000_dayoff_return_posting_provenance.sql lines 136-388: the function definition statement of materialize_one_request (through
--   -- its closing $function$;), then its REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role; GRANT EXECUTE ... TO service_role, authenticated; and COMMENT ON FUNCTION.
--   DO $backout_check$ BEGIN
--     IF (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request') <> '80b4d6f4dcb73d5a1de4d4160884e826'
--        OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request') <> 1
--        OR has_function_privilege('anon', 'public.materialize_one_request(uuid,text)', 'EXECUTE')
--        OR NOT has_function_privilege('authenticated', 'public.materialize_one_request(uuid,text)', 'EXECUTE')
--        OR NOT has_function_privilege('service_role', 'public.materialize_one_request(uuid,text)', 'EXECUTE') THEN
--       RAISE EXCEPTION 'backout check failed: roll back and look';
--     END IF;
--   END $backout_check$;
--   COMMIT;
-- (The md5 guard makes a wrong or half-pasted body abort; the old body's statements are not repeated here so they cannot drift from the file they come from.)
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless materialize_one_request is exactly the body this migration was
-- written against (or the body this file writes: a re-run) and licence_override_actor_ok (relied on, not replaced) is the body the gate was written against.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_materialize_gate$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('materialize_one_request',     '80b4d6f4dcb73d5a1de4d4160884e826', '6e917b04fd943ca0db4ce7ea32f6c6f9'),
    ('licence_override_actor_ok',   '8d7b546864d8376f6085e1e23a98bcd8', '8d7b546864d8376f6085e1e23a98bcd8')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'materialize_deployment_gate: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'materialize_deployment_gate: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_materialize_gate$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. materialize_one_request: the 20270106110000 body + the Deployment-edit gate and the start-date gate (#2647)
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
  v_actor_ok        boolean := false;
  -- R2-B1: the database role the session really runs as: the SET ROLE name, else the login (current_setting('role') is 'none' without a SET ROLE; current_user is the owner here)
  v_eff_role        text := coalesce(nullif(current_setting('role', true), 'none'), session_user::text);
  -- R2-B1 / R2-F1: the system is an allowlisted effective role with no user sub and claims that are absent or say service_role; never the claims alone
  v_is_system       boolean := auth.uid() IS NULL
                               AND v_eff_role IN ('service_role', 'postgres', 'supabase_admin')
                               AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role');
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_active_user() THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;

  -- 3b-1: the admin gate is the tier (was the literal roles @> ARRAY['admin'], AGENTS.md 'Admin tier and RLS'): every admin keeps access
  IF auth.uid() IS NOT NULL AND NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'Forbidden: admin role required to call materialize_one_request';
  END IF;

  -- #2647: posting is a Deployment edit (the materializeNow action: requireSectionEdit('deployment')). R4-1: a session that names a user (a user session, or a
  -- service key with a sub) is that user. The system (no claims at all, or a service key without a sub: the nightly cron, owner SQL, pg_cron, a migration) is
  -- allowed. R2-B2: claims without a sub that are not the service role are NOT the system. The admin tier alone (checked above) is not enough.
  -- R1-B2: the answer is taken ONCE, here, and reused at the posting row below: a second look after the guard-row wait could see a revoke committed meanwhile
  -- and skip the posting row of a call that already passed this gate.
  -- R1-B1 / R2-B1 / R2-F1: the system is v_is_system (declared above): an allowlisted effective database role (service_role, postgres, supabase_admin) with no user sub and
  -- claims that are absent or say service_role. Claims alone never make the system (SET ROLE authenticated plus a service_role claim is a user session), and a login that
  -- merely inherits authenticated's EXECUTE (role 'none', session_user not allowlisted) is not the system either.
  IF auth.uid() IS NOT NULL THEN
    v_actor_ok := public.licence_override_actor_ok(auth.uid());
    IF NOT v_actor_ok THEN
      RAISE EXCEPTION 'Forbidden: Deployment edit access required to post a guard request' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT v_is_system THEN
    RAISE EXCEPTION 'Forbidden: Deployment edit access required to post a guard request' USING ERRCODE = '42501';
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

  -- #2647: a request is posted on its start date or later (the app refuses an early post, and invariant 12: the cron materializes on start_date). Judged from the
  -- row locked above (its start date cannot move under us), against the Manila date of this transaction, for EVERY caller (the system included). The message is
  -- fixed and date-free; both dates travel in DETAIL as JSON text for the app's mapper. The nightly cron selects start_date <= the same Manila date, so it never meets this.
  IF r.start_date > v_today THEN
    RAISE EXCEPTION 'Cannot materialize this request before its start date' USING ERRCODE = 'EWT06',
      DETAIL = json_build_object('start_date', r.start_date, 'today', v_today)::text;
  END IF;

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
  -- (R1-B3) The proof is written only for the cron (R2-B1 / R2-F1: v_is_system, the allowlisted effective role; NOT merely a null auth.uid(), which an authenticated session
  -- with claims but no sub also has) or a caller who may EDIT Deployment (the section gate the materializeNow action applies;
  -- the admin tier alone, all this function checks above, is not enough to mint authority for a later borrow). Any other admin materializes exactly as before
  -- but leaves no row: a later return that would borrow from this request is held (fail closed). #2647: the materialization itself is gated above (Deployment edit),
  -- so this condition can no longer be false for a session caller; it stays as defence in depth.
  IF v_is_system OR v_actor_ok THEN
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
    ELSE format('materialized on-demand (start_date is %s)', r.start_date)   -- unreachable since #2647 (EWT06 refuses an early post); kept for the audit wording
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
COMMENT ON FUNCTION public.materialize_one_request(uuid,text) IS $cmt$Materialize one approved guard request: movement row + employees.status flip + linkage + audit. Does NOT notify — every caller (guard-requests-materialize cron route, materializeNow action) fires request_materialized via fanOutNotifications so the kind routes through the registry. #2647: two gates before anything is written. (1) Posting is a Deployment edit: a session caller (a user, or a service key naming a user through its sub) must pass licence_override_actor_ok, else 42501 'Forbidden: Deployment edit access required to post a guard request'; authenticated claims without a sub are refused the same way (R2-B2); the system (no claims, or a service key without a sub: the nightly cron, owner SQL, a migration) is allowed. (2) A request starting after today (Manila date, read from the row locked below) raises EWT06 for every caller, fixed message, DETAIL = json {start_date, today}. A transfer whose target store has closed raises EWT02 (nothing written; DETAIL is the helper's JSON reply); a permanently-out guard raises EWT01. The request is re-read under its row lock after the guard lock: one that was cancelled, un-approved or materialized while this call waited raises EWT03 (nothing written). A target store row still locked after the helper's 5 s bound raises EWT04 (busy, retry; nothing written). On success the request's guard_request_materialize_deferrals row (set by an earlier busy night) is deleted without ever waiting for it: a row another session (the nightly run) holds is skipped and left to the cron's stale-deferral pass. The ledger note for the posting is written only when the guard's status or store really changes. #2579: on success it also records the posting in guard_request_postings (request, movement, guard, type, start date and the ledger row live right after the status UPDATE; owner-only table), the proof the nightly day-off return needs to borrow the older request's ledger row; written only for the cron or a caller who may edit Deployment (licence_override_actor_ok), otherwise no row and a later borrow from it is held.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_materialize_gate$
DECLARE
  v_bad text := '';
  v_me  oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r     record;
  v_acl text;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'materialize_one_request') <> 1 THEN
    RAISE EXCEPTION 'materialize_deployment_gate postcondition failed: materialize_one_request is missing or overloaded';
  END IF;
  SELECT p.oid::regprocedure AS sig, p.prosrc, p.prosecdef, p.proconfig, p.proacl, p.proowner INTO r
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'materialize_one_request';
  IF NOT r.prosecdef THEN v_bad := v_bad || 'not SECURITY DEFINER; '; END IF;
  IF r.proowner <> v_me THEN v_bad := v_bad || 'not owned by the migration role; '; END IF;
  IF r.proconfig IS NULL OR NOT ('search_path=public, pg_catalog' = ANY (r.proconfig)) THEN v_bad := v_bad || 'search_path is not public, pg_catalog; '; END IF;
  SELECT coalesce(string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE (SELECT g.rolname FROM pg_roles g WHERE g.oid = a.grantee) END, ',' ORDER BY a.grantee), '')
    INTO v_acl FROM aclexplode(r.proacl) a WHERE a.grantee <> r.proowner;
  IF r.proacl IS NULL OR v_acl NOT IN ('authenticated,service_role', 'service_role,authenticated') THEN v_bad := v_bad || 'ACL is not exactly authenticated + service_role (found ' || coalesce(v_acl, 'none') || '); '; END IF;
  IF has_function_privilege('anon', r.sig, 'EXECUTE') THEN v_bad := v_bad || 'executable by anon; '; END IF;
  IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || 'not executable by authenticated and service_role; '; END IF;
  IF r.prosrc NOT LIKE '%#2647%' OR r.prosrc NOT LIKE '%EWT06%' OR r.prosrc NOT LIKE '%licence_override_actor_ok(auth.uid())%' OR r.prosrc NOT LIKE '%EWT03%'
     OR r.prosrc NOT LIKE '%INSERT INTO public.guard_request_postings%' THEN
    v_bad := v_bad || 'materialize_one_request is not the new body; ';
  END IF;
  IF position('r := v_current' IN r.prosrc) = 0 OR position('EWT06' IN r.prosrc) = 0 OR position('r := v_current' IN r.prosrc) > position('EWT06' IN r.prosrc) THEN
    v_bad := v_bad || 'the start-date gate does not sit after the locked re-read; ';
  END IF;
  IF r.prosrc !~ 'v_today\s+date := \(now\(\) AT TIME ZONE ''Asia/Manila''\)::date' THEN v_bad := v_bad || 'v_today is not the Manila date; '; END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'materialize_deployment_gate postcondition failed: %', v_bad;
  END IF;
END
$post_materialize_gate$;
