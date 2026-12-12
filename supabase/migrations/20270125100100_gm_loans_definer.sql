-- #2900 PR 2, file A2 (compatible; applied BEFORE the merge with 20270125100000): gm_cancel_loan_safely(jsonb) and gm_return_borrowed(uuid, boolean, text) become SECURITY DEFINER with the Deployment gate,
-- same signatures, and REBUILT bodies. Replies for every honest call are unchanged, so the previous deploy keeps working (the app does not change how it calls them).
-- WHY. Both ran as the caller (INVOKER) and checked only the admin tier, so a read-only-Deployment admin could return or cancel a loan (gap G1), and gm_cancel_loan_safely forwarded the caller's whole payload to the core.
-- WHAT. 1. _gm_require('deployment_edit') is the FIRST statement of each (42501 for a read-only admin, a supervisor with a leftover classification, an inactive or no-sub caller).
--   2. gm_cancel_loan_safely keeps its safe / not_safe rule (a)-(e) on the locked rows, then BUILDS update / audit / employee from those rows and auth.uid() (reviewer, actor role, a fixed reason, the loan's own
--      snapshot as the patch); the caller's actor_id, actor_role, reason, extra update columns, employee status / store and linked are ignored, never trusted and never refused. From p.employee it reads the
--      licence override reason, and COMPARES (never writes) expected_status / expected_detachment_id (both required, else 22023 as before): a mismatch is not_safe. A closed-store confirm is NOT honored (the guard would be left borrowed at no store).
--   3. gm_return_borrowed is the 20261227100100 body with the gate in place of its actor check; returned_by is auth.uid() (it never read a caller value).
-- md5 PINS (md5(prosrc)). gm_cancel_loan_safely: before 2348db9deee786dabfaa89d73a00580c (20261118120100), after 911f1f237212c856362eb220b6584db6. gm_return_borrowed(uuid, boolean, text): before
--   8434548ed35daa9e98df7ff1cf6f070c (20261227100100), after 8dc76f0b60460ba5e9a8ba6a43ded2f8. gm_commit_transition (relied on): b928d52290f30c9d0079b2e43a1374af.
-- BACKOUT (owner script, ONE transaction, md5-guarded; revert the app first): BEGIN; SET LOCAL lock_timeout = '5s'; a DO block that raises unless both functions are the 'after' md5 above; then, verbatim, the statement
--   CREATE OR REPLACE FUNCTION public.gm_cancel_loan_safely from 20261118120100_gm_return_borrowed.sql lines 242-342 and CREATE OR REPLACE FUNCTION public.gm_return_borrowed from 20261227100100_licence_posting_wired_paths.sql
--   lines 1123-1259, each with its REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role and its GRANT (cancel: authenticated; return: service_role, authenticated); a DO block that checks the 'before' md5s; COMMIT.
SET LOCAL lock_timeout = '5s';

-- ---- 0. prelude: raises, changing nothing, unless the helpers exist and both functions are exactly the bodies this file was written against (or the ones it writes: a re-run) -----------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; names no production row and holds on a from-zero replay.
DO $pre_gm_loan_definer$
DECLARE
  r record;
  v_n int;
  v_md5 text;
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_actor_role(uuid)') IS NULL THEN
    RAISE EXCEPTION 'gm_loan_definer: _gm_require / _gm_actor_role are missing (20270122110000 not applied); nothing changed';
  END IF;
  FOR r IN SELECT * FROM (VALUES
    ('gm_cancel_loan_safely',  '2348db9deee786dabfaa89d73a00580c', '911f1f237212c856362eb220b6584db6'),
    ('gm_return_borrowed',     '8434548ed35daa9e98df7ff1cf6f070c', '8dc76f0b60460ba5e9a8ba6a43ded2f8'),
    ('gm_commit_transition',   'b928d52290f30c9d0079b2e43a1374af', 'b928d52290f30c9d0079b2e43a1374af')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 OR v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'gm_loan_definer: % is missing, overloaded or not the body this migration was written against (md5 %); nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$pre_gm_loan_definer$;

-- ---- 1. gm_cancel_loan_safely -------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: gm_cancel_loan_safely — calls _gm_actor_role only for the audit label ('admin'), not a role check; the tier gate is _gm_require.
CREATE OR REPLACE FUNCTION public.gm_cancel_loan_safely(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_uid uuid; v_id uuid; v_guard uuid; v_emp_in jsonb;
  v_cur_status text;
  v_cur_det    uuid;
  v_l record; v_x record; v_y record;
  v_open     integer := 0;
  v_have_x   boolean := false;
  v_x_dest   uuid;
  v_reason   constant text := 'Cancelled: the newer of two open loans (safe cancel)';
  v_emp      jsonb;
BEGIN
  -- ---- 1. the gate, first (#2900 PR 2); then the only input the plan needs: the loan's id ------------------------------------------------------
  PERFORM public._gm_require('deployment_edit');
  v_uid := auth.uid();
  IF p IS NULL OR jsonb_typeof(p) <> 'object' OR jsonb_typeof(p->'id') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the payload must be a JSON object naming one loan' USING ERRCODE = '22023';
  END IF;
  v_emp_in := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_id := (p->>'id')::uuid;   -- a malformed value raises 22P02 before any write
  IF v_emp_in IS NULL OR NOT (v_emp_in ? 'expected_status' AND v_emp_in ? 'expected_detachment_id') THEN RAISE EXCEPTION 'gm_cancel_loan_safely: the plan must carry the loan''s expected guard state' USING ERRCODE = '22023'; END IF;   -- both keys, as the previous body required

  -- ---- 2. the guard of the loan (plain read), then the locks: employee first, then the guard's open loans in id order ---------------------------
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = v_id;
  IF NOT FOUND OR v_guard IS NULL THEN RETURN jsonb_build_object('status', 'not_safe'); END IF;
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  FOR v_l IN
    SELECT m.id, m.applied_to_status, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
    IF v_l.id = v_id THEN
      v_x := v_l;
      v_have_x := true;
    ELSE
      v_y := v_l;
    END IF;
  END LOOP;

  -- ---- 3. the safe-cancel rule (a)-(e), on exactly the rows locked above (unchanged) ------------------------------------------------------------
  IF NOT v_have_x OR v_open <> 2 THEN
    RETURN jsonb_build_object('status', 'not_safe');   -- (a) the loan is not open, or the guard does not have exactly two open loans
  END IF;
  v_x_dest := COALESCE(v_x.borrowed_to_detachment_id, v_x.prior_detachment_id);
  IF NOT (
        COALESCE(v_x.applied_to_status, false) AND v_x.prior_status IS NOT DISTINCT FROM 'borrowed'                    -- (b)
    AND v_cur_status IS NOT DISTINCT FROM 'borrowed' AND v_cur_det IS NOT DISTINCT FROM v_x_dest                      -- (c)
    AND COALESCE(v_y.borrowed_to_detachment_id, v_y.prior_detachment_id) IS NOT DISTINCT FROM v_x.prior_detachment_id  -- (d)
    AND v_y.prior_status IS NOT NULL AND v_y.prior_status <> 'borrowed'                                               -- (e)
  ) THEN
    RETURN jsonb_build_object('status', 'not_safe');   -- nothing was written
  END IF;
  -- the caller's read of the world is COMPARED under the locks, never written (the previous body refused a mismatch): a posting or destination the page did not see is not_safe
  IF (v_emp_in ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp_in->>'expected_status'))
     OR (v_emp_in ? 'expected_detachment_id' AND v_x_dest IS DISTINCT FROM (v_emp_in->>'expected_detachment_id')::uuid) THEN
    RETURN jsonb_build_object('status', 'not_safe');   -- nothing was written
  END IF;

  -- ---- 4. the plan is REBUILT from the locked rows and auth.uid(): update, audit and employee never come from p (forged keys are ignored) --------
  v_emp := jsonb_build_object('id', v_guard, 'status', 'borrowed', 'detachment_id', v_x.prior_detachment_id,
                              'expected_status', 'borrowed', 'expected_detachment_id', v_x_dest)
           || CASE WHEN jsonb_typeof(v_emp_in->'licence_override_reason') = 'string' AND v_emp_in->>'licence_override_reason' ~ E'[^[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'   -- a tab / BOM-only or non-string reason is none (R1-B2, R2-B3)
                   THEN jsonb_build_object('licence_override_reason', btrim(v_emp_in->>'licence_override_reason')) ELSE '{}'::jsonb END;

  -- ---- 5. the cancel itself, in this transaction (its locks are re-entrant) -----------------------------------------------------------------------
  RETURN public.gm_commit_transition(jsonb_build_object(
    'id', v_id, 'from', 'borrowed',
    'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', v_uid, 'cancel_reason', v_reason),
    'employee', v_emp, 'linked', NULL,
    'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'cancelled', 'actor_id', v_uid, 'actor_role', public._gm_actor_role(), 'reason', v_reason)));
END
$function$;

COMMENT ON FUNCTION public.gm_cancel_loan_safely(jsonb) IS
  'Safe cancel of the NEWER loan of a two-loan chain, #2900 PR 2: DEFINER, _gm_require(deployment_edit) first; the safe-cancel rule (a)-(e) is checked on the locked rows; update, audit and the employee patch are REBUILT from them and auth.uid() (the caller''s actor, role, reason and extra columns are ignored); then gm_commit_transition. not_safe -> {"status":"not_safe"}, nothing written. lock_timeout 5s, EXECUTE for authenticated only.';
REVOKE ALL ON FUNCTION public.gm_cancel_loan_safely(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_cancel_loan_safely(jsonb) TO authenticated;

-- ---- 2. gm_return_borrowed (the 20261227100100 body; only the actor check became the gate) -------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_actor      uuid;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
  v_open       integer := 0;
  v_l          record;
  v_conf       jsonb;
  v_unassigned uuid;
  v_dest       uuid;
  v_rows       integer;
  v_hwm        bigint;
  v_n          integer;
  v_link       bigint;
  v_flip       boolean;
  v_lres       text;
  v_lstate     text; v_lr text;
  v_ldate      date;
BEGIN
  -- ---- a. authorization: the gate is the first statement (#2900 PR 2: admin tier + Deployment edit; the function now writes as its owner, so RLS no longer judges the writes) --
  PERFORM public._gm_require('deployment_edit');
  v_actor := auth.uid();   -- returned_by is always the caller; nothing the caller sends can name another account
  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: p_movement_id is required' USING ERRCODE = '22023';
  END IF;

  -- ---- b. plain read of the guard id (no lock yet): the guard row must be locked BEFORE any loan, the order every writer uses --
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_movement_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'not_borrowed');   -- no such loan (3a raised P0002): nothing was written
  END IF;

  -- ---- c. locks: the guard, then the guard's open loans in id order, then the target loan ----------------------------------
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): nothing was written.
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_l IN
    SELECT m.id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
  END LOOP;

  SELECT m.guard_id, m.movement_type, m.review_status, m.returned_at, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- d. re-verified under the locks --------------------------------------------------------------------------------------
  IF v_m.guard_id IS DISTINCT FROM v_guard OR v_m.movement_type IS DISTINCT FROM 'on_duty_borrowed'
     OR v_m.review_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');
  END IF;
  IF v_m.returned_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_returned', 'guard_id', v_guard);   -- the idempotent double click
  END IF;
  IF v_open >= 2 THEN
    RETURN jsonb_build_object('status', 'other_open_loan', 'open_loans', v_open);   -- nothing was written, no timestamp was read
  END IF;

  -- ---- e. the sole open loan, restorable (O20 (b) + (c)) -----------------------------------------------------------------------
  IF v_m.prior_status IS NOT NULL AND v_m.prior_status <> 'borrowed'
     AND v_cur_status = 'borrowed'
     AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_m.borrowed_to_detachment_id, v_m.prior_detachment_id) THEN
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_m.prior_detachment_id);
    IF v_conf IS NOT NULL THEN
      IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;
    END IF;
    v_dest := CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_m.prior_detachment_id END;

    -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked (c), so no other transaction can add an audit row of
    -- this guard: the high-water mark read now bounds exactly the rows the UPDATE below writes (earlier flips of this transaction are below it).
    -- expired-licence duty block: the return is a reversal, proven from the provenance ledger only (the loan row proves nothing: an admin can write it).
    -- The FINAL tuple (a confirmed closed-store unassign arrives as NULL store) is what the issuer authorizes.
    v_lr := CASE WHEN p_licence_override_reason ~ E'[^[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' THEN btrim(p_licence_override_reason) END;   -- a tab / BOM-only reason is none (R1-B2)
    v_lres := public.licence_grant_reversal(p_movement_id, NULL, v_guard, 'on_duty', v_dest, v_lr, 'gm_return_borrowed');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
    END IF;
    IF v_lres = 'override' THEN
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (p_movement_id, 'borrowed', 'returned', v_actor, 'deployment_editor', 'Licence override: ' || v_lr);
    END IF;

    SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = v_guard;
    UPDATE public.employees e SET status = 'on_duty', detachment_id = v_dest WHERE e.id = v_guard;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    SELECT count(*)::integer, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
      INTO v_n, v_link, v_flip
      FROM public.employees_status_audit a WHERE a.employee_id = v_guard AND a.id > v_hwm;
    IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
      -- fail closed: the restore is rolled back with everything else (no unlinked flip is ever left behind)
      RAISE EXCEPTION 'gm_return_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
    END IF;
    UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor, return_status_audit_id = v_link
     WHERE m.id = p_movement_id AND m.returned_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';   -- rolls the employee write back too
    END IF;

    RETURN jsonb_build_object('status', 'returned', 'guard_id', v_guard, 'restored_detachment_id', v_dest)
           || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
  END IF;

  -- ---- f. the sole open loan, NOT restorable: stamp only; the guard is left exactly as they are -----------------------------
  UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
   WHERE m.id = p_movement_id AND m.returned_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('status', 'stamped', 'guard_id', v_guard);
END
$function$;
COMMENT ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) IS
  'Atomic manual Return now (#1778 3a, PR 4b B), #2900 PR 2: DEFINER, _gm_require(deployment_edit) first, returned_by = auth.uid(). Locks the guard, the guard''s open loans ORDER BY id, then the loan; two or more open loans -> other_open_loan; the sole open loan is restored (returned) or only stamped (stamped); also already_returned / not_borrowed / conflict store_closed / licence. lock_timeout 5s.';
REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) TO service_role, authenticated;

-- ---- 3. postcondition: the effect, or everything rolls back --------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gm_loan_definer$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  FOR r IN SELECT p.proname, p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('gm_cancel_loan_safely', 'gm_return_borrowed') LOOP
    IF r.m <> (CASE r.proname WHEN 'gm_cancel_loan_safely' THEN '911f1f237212c856362eb220b6584db6' ELSE '8dc76f0b60460ba5e9a8ba6a43ded2f8' END) THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN v_bad := v_bad || r.sig || ' lost a SET clause; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its authenticated EXECUTE; '; END IF;
    IF has_function_privilege('service_role', r.sig, 'EXECUTE') IS DISTINCT FROM (r.proname = 'gm_return_borrowed') THEN v_bad := v_bad || r.sig || ' has the wrong service_role EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('gm_cancel_loan_safely', 'gm_return_borrowed')) <> 2 THEN v_bad := v_bad || 'a function is missing or overloaded; '; END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'gm_loan_definer postcondition failed: %', v_bad;
  END IF;
END
$post_gm_loan_definer$;
