-- #2900 PR 3, file A3 (#3336): gm_review_movement takes the back-to-duty CLOSE (approved_back_to_duty -> back_to_duty) with its order link, decided and written under the guard lock in ONE transaction.
-- BEFORE: the app closed the request through gm_commit_transition in a transaction of its own, after the order's filing committed. A leave applied in between left the order stale, yet the close still linked it.
-- NOW: resulting_movement_id (required on, and only on, that edge). Under guard -> order -> request locks it is bad_link (22023) unless the order is an applied, live assignment order of the same guard, filed after the request,
-- applied AFTER the request's approval stamp (rbtd_approved_seq, taken under the guard lock at the approval; NULL = approved before the stamp: filing-time rule only), with no later live applied movement of the guard, and
-- no other request already pointing at it. An approval stamps it, an undo of the approval clears it, the walk-back keeps it (plan rev 3.3 / 3.4). Everything else in the body is the live one (20270126120100, md5
-- ac7b9b3a917685455a97a66c77b2444e). Needs 20270128110000 (the column). Not changed here: the table's link trigger (20270121150000) still accepts an unlinked earlier order for a direct writer; PR 8 revokes direct writes. Round 1 (R1-B4): the locked guard must also be on_duty at the order's store (a leave retyped to an order never returned anyone). Round 2 (R2-B4): _gm_order_applied_clean (20270128110300) must hold: the apply-time audit shows an assignment order, never edited since.
-- BACKOUT (owner script, one transaction; revert the app FIRST): re-run the gm_review_movement statement of 20270126120100, guarded by md5(prosrc) = '1d14cafc41335285a2a8339d586bc919'.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, information_schema); it names no production row and holds on a from-zero replay.
DO $pre_gm_review_close$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'rbtd_approved_seq') THEN
    RAISE EXCEPTION 'gm_review_movement: rbtd_approved_seq is missing (20270128110000 not applied); nothing changed';
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_review_movement';
  IF v_n <> 1 OR v_md5 NOT IN ('ac7b9b3a917685455a97a66c77b2444e', '1d14cafc41335285a2a8339d586bc919') THEN
    RAISE EXCEPTION 'gm_review_movement: not the body this migration was written against (md5 %, % overloads); nothing changed', v_md5, v_n;
  END IF;
END
$pre_gm_review_close$;

-- admin-tier-ok: gm_review_movement — calls _gm_actor_role only for the audit label, not a role check; the tier gate is _gm_require.
CREATE OR REPLACE FUNCTION public.gm_review_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed constant text[] := ARRAY['id', 'from', 'to_status', 'expected_status', 'expected_detachment_id', 'expected_movement_type', 'expected_movement_guard_id',
                                     'expected_movement_detachment_id', 'expected_movement_borrowed_to_detachment_id', 'expected_movement_effective_date',
                                     'unassign_if_store_closed', 'licence_override_reason', 'reason', 'reviewer_notes', 'duplicate_of', 'resulting_movement_id'];
  -- one visible (non-space, non-format-blank) character: what the app's trim() leaves; the same rule for every written reason here
  v_vis constant text := '[^[:space:]' || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']';
  v_key        text;
  v_uid        uuid;
  v_dup        uuid;
  v_oldest     uuid;
  v_oldest_at  timestamptz;
  v_park       boolean;
  v_id         uuid;
  v_from       text;
  v_to         text;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
  v_ao         record;
  v_res        uuid;
  v_ret        jsonb;
  v_applying   boolean;
  v_lateral    boolean;
  v_now        timestamptz := now();
  v_reason     text;
  v_notes      text;
  v_lreason    text;
  v_next       text;
  v_upd        jsonb;
  v_emp        jsonb := NULL;
BEGIN
  PERFORM public._gm_require('deployment_edit');   -- the gate: first, before any lock
  -- R1-B2: every "wait on a lock, then re-read" step below needs a fresh snapshot per statement; a repeatable-read caller would decide the duplicate on a stale one
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gm_review_movement: run the review on its own, not inside a repeatable-read or serializable transaction' USING ERRCODE = 'P0001';
  END IF;

  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_review_movement: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_review_movement: key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p->'id') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'from') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'to_status') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_review_movement: id, from and to_status are required strings' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(p) e WHERE jsonb_typeof(e.value) NOT IN ('string', 'null') AND e.key <> 'unassign_if_store_closed')
     OR jsonb_typeof(p->'unassign_if_store_closed') NOT IN ('boolean', 'null') THEN
    RAISE EXCEPTION 'gm_review_movement: values must be strings (unassign_if_store_closed a boolean)' USING ERRCODE = '22023';
  END IF;

  v_uid    := auth.uid();
  v_id     := (p->>'id')::uuid;
  v_dup    := (p->>'duplicate_of')::uuid;
  v_res    := (p->>'resulting_movement_id')::uuid;
  v_from   := p->>'from';
  v_to     := p->>'to_status';
  v_reason := p->>'reason';
  v_notes  := p->>'reviewer_notes';
  v_lreason := CASE WHEN p->>'licence_override_reason' ~ v_vis THEN btrim(p->>'licence_override_reason') END;   -- a tab / BOM-only reason is none (R1-B2)
  v_park     := v_from = 'pending' AND v_to = 'needs_review';
  v_applying := v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed');
  v_lateral  := COALESCE((v_from, v_to) IN (('acknowledged', 'flagged'), ('flagged', 'acknowledged')), false);

  -- the shape of the edge, before any lock
  IF v_park AND v_dup IS NULL THEN
    RAISE EXCEPTION 'gm_review_movement: parking a movement in needs_review needs duplicate_of' USING ERRCODE = '22023';
  END IF;
  IF v_dup IS NOT NULL AND NOT v_park THEN
    RAISE EXCEPTION 'gm_review_movement: duplicate_of is only for pending -> needs_review' USING ERRCODE = '22023';
  END IF;
  IF v_res IS NOT NULL AND NOT (v_from = 'approved_back_to_duty' AND v_to = 'back_to_duty') THEN
    RAISE EXCEPTION 'gm_review_movement: resulting_movement_id is only for approved_back_to_duty -> back_to_duty' USING ERRCODE = '22023';
  END IF;
  IF v_res IS NULL AND v_from = 'approved_back_to_duty' AND v_to = 'back_to_duty' THEN
    RAISE EXCEPTION 'bad_link' USING ERRCODE = '22023', HINT = 'Closing a back-to-duty request needs the assignment order that returned the guard.';
  END IF;

  -- ---- locks (plan 3.7): guard, then the movement; the guard id comes from a plain read and is rechecked ------------------------
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = v_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'conflict');   -- no such movement: nothing was written
  END IF;
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_review_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_res IS NOT NULL THEN   -- the order, locked after the guard and before the request (gm_revert_movement's walk-back takes them in the same order)
    SELECT r.guard_id, r.movement_type, r.applied_to_status, r.review_status, r.created_at, r.applied_seq, r.detachment_id INTO v_ao FROM public.guard_movement_reports r WHERE r.id = v_res FOR UPDATE;
  END IF;
  SELECT m.guard_id, m.movement_type, m.review_status, m.applied_to_status, m.detachment_id, m.borrowed_to_detachment_id, m.rbtd_leave_type, m.rbtd_is_discipline_case, m.effective_date, m.created_at, m.resulting_movement_id, m.rbtd_approved_seq
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = v_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'conflict');
  END IF;
  IF v_m.guard_id IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_review_movement: the movement changed during the call, retry' USING ERRCODE = '55000';
  END IF;

  -- ---- the page's read of the world, compared under the locks (the core's own conflict replies) --------------------------------------------
  IF (p ? 'expected_status' AND v_cur_status IS DISTINCT FROM (p->>'expected_status'))
     OR (p ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (p->>'expected_detachment_id')::uuid) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
  END IF;
  IF v_m.review_status IS DISTINCT FROM v_from
     OR (p ? 'expected_movement_type' AND v_m.movement_type IS DISTINCT FROM (p->>'expected_movement_type'))
     OR (p ? 'expected_movement_guard_id' AND v_guard::text IS DISTINCT FROM (p->>'expected_movement_guard_id'))
     OR (p ? 'expected_movement_detachment_id' AND v_m.detachment_id::text IS DISTINCT FROM (p->>'expected_movement_detachment_id'))
     OR (p ? 'expected_movement_borrowed_to_detachment_id' AND v_m.borrowed_to_detachment_id::text IS DISTINCT FROM (p->>'expected_movement_borrowed_to_detachment_id'))
     OR (p ? 'expected_movement_effective_date' AND v_m.effective_date IS DISTINCT FROM (p->>'expected_movement_effective_date')::date) THEN
    RETURN jsonb_build_object('status', 'conflict');   -- the movement moved or was edited since the page read it: nothing was written
  END IF;

  -- ---- the edge, and the routing by the LOCKED row -------------------------------------------------------------------------------------------
  IF NOT public.gm_movement_edge_allowed(v_m.movement_type, v_from, v_to) THEN
    RAISE EXCEPTION 'gm_review_movement: % -> % is not an allowed transition for this movement', v_from, v_to USING ERRCODE = '22023';
  END IF;
  -- an applied row moves here only laterally (the table's snapshot guard does not run in an owner-run body): a re-apply is already_applied, every other edge is an undo, or would erase the snapshot
  IF COALESCE(v_m.applied_to_status, false) AND NOT v_lateral THEN
    RAISE EXCEPTION '%', CASE WHEN v_applying THEN 'already_applied' ELSE 'use_revert' END USING ERRCODE = '22023', HINT = 'An applied movement is undone through the revert entry point.';
  END IF;
  IF v_from = 'back_to_duty' THEN
    RAISE EXCEPTION 'use_revert' USING ERRCODE = '22023', HINT = 'A closed request walks back only with the cancel of its assignment order.';
  END IF;
  IF (v_to = 'withdrawn' OR (v_to = 'approved_back_to_duty' AND COALESCE(v_m.rbtd_is_discipline_case, false))) AND (v_reason IS NULL OR v_reason !~ v_vis) THEN
    RAISE EXCEPTION 'gm_review_movement: a written reason is required for this decision' USING ERRCODE = '22023';
  END IF;

  -- the app's duplicate rule (duplicate.ts, gm_file_movement step 5): same guard, type, date, store; canonical; live; not a system-filed order / loan. v_oldest = the oldest such row by created_at, id (this row counts)
  SELECT d.id, d.created_at INTO v_oldest, v_oldest_at FROM public.guard_movement_reports d
   WHERE d.guard_id = v_guard AND d.movement_type = v_m.movement_type AND d.effective_date = v_m.effective_date AND d.detachment_id = v_m.detachment_id
     AND d.duplicate_of IS NULL AND d.review_status NOT IN ('cancelled', 'withdrawn')
     AND (d.submitted_by IS DISTINCT FROM '00000000-0000-0000-0000-0000000005a5'::uuid OR d.movement_type NOT IN ('assignment_order', 'on_duty_borrowed'))
   ORDER BY d.created_at, d.id LIMIT 1
   FOR SHARE OF d;   -- R1-B1: a concurrent direct UPDATE of the selected original (its date, store, status) waits for this call, and the row is re-checked after the wait
  -- a park must name exactly v_oldest, and it must be OLDER than this row (never an intermediate twin, which would itself be parked next); a row live duplicates already point at is never parked (an edited date can make it a twin of an older row; that chains duplicates)
  IF v_dup IS NOT NULL AND (v_dup IS DISTINCT FROM v_oldest OR NOT EXISTS (SELECT 1 FROM public.guard_movement_reports d WHERE d.id = v_dup AND (d.created_at, d.id) < (v_m.created_at, v_id))) THEN
    RAISE EXCEPTION 'gm_review_movement: duplicate_of must be another live movement of the same guard' USING ERRCODE = '22023';
  END IF;
  IF v_dup IS NOT NULL AND EXISTS (SELECT 1 FROM public.guard_movement_reports d WHERE d.duplicate_of = v_id AND d.review_status NOT IN ('cancelled', 'withdrawn')) THEN
    RAISE EXCEPTION 'has_duplicates' USING ERRCODE = '22023';
  END IF;
  -- an apply that skips the park: the funnel parks when an OLDER match exists; the database refuses the skip (R1-B5: flagged and borrowed too). A row outside the canonical set with only a newer twin is no duplicate (R1-B4)
  IF v_from = 'pending' AND v_applying AND v_dup IS NULL AND v_oldest IS NOT NULL AND v_oldest <> v_id AND (v_oldest_at, v_oldest) < (v_m.created_at, v_id) THEN
    RAISE EXCEPTION 'duplicate_exists' USING ERRCODE = '22023', HINT = 'An older identical movement exists; park this one as its duplicate instead.';
  END IF;
  -- R3-B1: whatever the review order, an apply is refused while another live identical row is already applied (the older-twin rule above cannot see a newer applied twin, or an older one whose original was cancelled); parking cannot help, so a new refusal
  IF v_applying AND EXISTS (SELECT 1 FROM public.guard_movement_reports d WHERE d.id <> v_id AND d.guard_id = v_guard AND d.movement_type = v_m.movement_type AND d.effective_date = v_m.effective_date AND d.detachment_id = v_m.detachment_id
       AND d.review_status NOT IN ('cancelled', 'withdrawn') AND COALESCE(d.applied_to_status, false)
       AND (d.submitted_by IS DISTINCT FROM '00000000-0000-0000-0000-0000000005a5'::uuid OR d.movement_type NOT IN ('assignment_order', 'on_duty_borrowed'))) THEN
    RAISE EXCEPTION 'twin_applied' USING ERRCODE = '22023', HINT = 'An identical movement for this guard has already been applied; cancel this one instead.';
  END IF;

  -- an applying order is refused while the guard carries an unresolved blocking tag (the funnel's pre-read, now under the guard lock; fail closed on NULL)
  IF v_applying AND v_m.movement_type = 'assignment_order' THEN
    PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = v_guard FOR SHARE;   -- R2-B2: HR flips blocks_assignment_orders on a tag without the employee lock; this holds the flag steady to the commit
    IF COALESCE(public.has_blocking_tag(v_guard), true) THEN
      RAISE EXCEPTION 'blocking_tag' USING ERRCODE = '22023', HINT = 'The guard has an unresolved non-conforming tag that blocks Assignment Orders.';
    END IF;
  END IF;

  -- the RBTD close and its order link (#3336, plan rev 3.3), decided under the guard lock in the SAME transaction as the write: the order is an applied, live assignment order of this guard filed after the request, applied AFTER the
  -- request's approval stamp (rbtd_approved_seq; NULL = approved before the stamp existed: the filing-time rule only) and no other live applied movement of the guard was applied after it (a leave applied meanwhile makes the order stale)
  IF v_res IS NOT NULL THEN
    IF NOT COALESCE(v_m.movement_type = 'request_back_to_duty' AND v_m.resulting_movement_id IS NULL
                    AND v_ao.movement_type = 'assignment_order' AND COALESCE(v_ao.applied_to_status, false) AND v_ao.review_status IN ('acknowledged', 'deployed')
                    AND v_ao.guard_id = v_m.guard_id AND v_ao.created_at >= v_m.created_at
                    AND v_cur_status = 'on_duty' AND (v_ao.detachment_id IS NULL OR v_cur_det IS NOT DISTINCT FROM v_ao.detachment_id)   -- R1-B4: the locked guard is where the order put them (a retyped leave never returned anyone)
                    AND v_ao.applied_seq IS NOT NULL AND (v_m.rbtd_approved_seq IS NULL OR v_ao.applied_seq > v_m.rbtd_approved_seq)
                    AND public._gm_order_applied_clean(v_res)   -- R2-B4: it applied as an order and was not retyped / moved since (a retyped leave plus an HR posting back on duty must not close it)
                    AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports n WHERE n.guard_id = v_guard AND n.id <> v_res AND n.applied_to_status AND n.review_status NOT IN ('cancelled', 'withdrawn') AND n.applied_seq > v_ao.applied_seq)
                    AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports o WHERE o.resulting_movement_id = v_res AND o.id <> v_id), false) THEN
      RAISE EXCEPTION 'bad_link' USING ERRCODE = '22023', HINT = 'The order must be an applied assignment order of the same guard, applied after the approval and not made stale by a later movement.';
    END IF;
  END IF;

  -- ---- the update, derived (lib/movements/status-transitions.ts transitionMovement, line for line) ------------------------------------------
  v_upd := jsonb_build_object('review_status', v_to);
  IF v_park THEN   -- the duplicate park applies nothing: reviewer stamp, applied false, the original it names
    v_upd := v_upd || jsonb_build_object('reviewer_id', v_uid, 'reviewed_at', v_now, 'applied_to_status', false, 'duplicate_of', v_dup);
  END IF;
  IF v_to IN ('acknowledged', 'flagged') THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', v_uid, 'reviewed_at', v_now);
  END IF;
  IF v_to = 'flagged' AND COALESCE(v_reason, '') <> '' THEN
    v_upd := v_upd || jsonb_build_object('reviewer_notes', v_reason);
  END IF;
  IF v_to = 'pending' AND v_from IN ('acknowledged', 'flagged') THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', NULL, 'reviewed_at', NULL, 'applied_to_status', false, 'prior_status', NULL, 'prior_detachment_id', NULL);
  END IF;
  IF (v_to = 'pending' AND v_from = 'needs_review') OR v_applying THEN
    v_upd := v_upd || jsonb_build_object('duplicate_of', NULL);   -- R1-B4 / R2-F1 / R4-B1: Reset to Pending, or any apply (a pending row that still names an original, or the accept of a parked one), leaves the duplicate set: an applied row is canonical, so a newer twin is refused
  END IF;
  IF v_to = 'cancelled' THEN
    v_upd := v_upd || jsonb_build_object('cancelled_at', v_now, 'cancelled_by', v_uid, 'cancel_reason', v_reason);
  END IF;
  IF v_to = 'withdrawn' THEN
    v_upd := v_upd || jsonb_build_object('withdrawn_at', v_now, 'withdrawn_by', v_uid, 'withdrawn_reason', v_reason);
  END IF;
  IF v_to = 'approved_back_to_duty' THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', v_uid, 'reviewed_at', v_now,
                                         'prior_status', COALESCE(NULLIF(v_m.rbtd_leave_type, ''), NULLIF(v_cur_status, '')));
    IF COALESCE(v_reason, '') <> '' THEN
      v_upd := v_upd || jsonb_build_object('reviewer_notes', v_reason);
    END IF;
  END IF;
  IF v_from = 'approved_back_to_duty' AND v_to = 'pending' THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', NULL, 'reviewed_at', NULL, 'prior_status', NULL);
  END IF;
  IF v_to = 'back_to_duty' THEN
    v_upd := v_upd || jsonb_build_object('resulting_movement_id', v_res);
  END IF;
  IF v_notes IS NOT NULL THEN
    v_upd := v_upd || jsonb_build_object('reviewer_notes', v_notes);   -- an explicit reviewer note wins over the reason-derived one
  END IF;

  -- an applying edge snapshots the LOCKED guard and plans the employee patch (planEmployeePatch); a type that sets no status (the request) applies nothing
  IF v_applying THEN
    v_next := public._movement_target_status(v_m.movement_type);
    IF v_next IS NOT NULL THEN
      v_upd := v_upd || jsonb_build_object('prior_status', v_cur_status, 'prior_detachment_id', v_cur_det, 'applied_to_status', true);
      v_emp := jsonb_build_object('id', v_guard, 'status', v_next)
               || CASE WHEN v_m.movement_type = 'assignment_order' AND v_m.detachment_id IS NOT NULL THEN jsonb_build_object('detachment_id', v_m.detachment_id)
                       WHEN v_m.movement_type = 'on_duty_borrowed' AND v_m.borrowed_to_detachment_id IS NOT NULL THEN jsonb_build_object('detachment_id', v_m.borrowed_to_detachment_id)
                       ELSE '{}'::jsonb END
               || CASE WHEN v_lreason IS NOT NULL THEN jsonb_build_object('licence_override_reason', v_lreason) ELSE '{}'::jsonb END;
    END IF;
  END IF;

  v_ret := public.gm_commit_transition(jsonb_build_object(
    'id', v_id, 'from', v_from, 'update', v_upd, 'employee', v_emp, 'linked', NULL,
    'audit', jsonb_build_object('from_status', v_from, 'to_status', v_to, 'actor_id', v_uid, 'actor_role', public._gm_actor_role(), 'reason', v_reason)));
  IF v_ret->>'status' = 'committed' THEN   -- the approval stamp is taken under the guard lock: the close later needs an order applied after it; an undo of the approval clears it
    IF v_to = 'approved_back_to_duty' AND v_from IN ('pending', 'flagged') THEN
      UPDATE public.guard_movement_reports SET rbtd_approved_seq = nextval('public.guard_movement_apply_seq') WHERE id = v_id;
    ELSIF v_to = 'pending' AND v_from = 'approved_back_to_duty' THEN
      UPDATE public.guard_movement_reports SET rbtd_approved_seq = NULL WHERE id = v_id;
    END IF;
  END IF;
  RETURN v_ret;
END
$function$
;
COMMENT ON FUNCTION public.gm_review_movement(jsonb) IS
  'Forward movement transitions, #2900 PR 2 / 2b / 3: _gm_require(deployment_edit) first; key allowlist; guard then order then movement locked; routing by the locked row; the duplicate park; the back-to-duty close with its order link (applied after the approval stamp, not made stale); derived update, audit and employee patch; then the owner-run core.';
REVOKE ALL ON FUNCTION public.gm_review_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_review_movement(jsonb) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gm_review_close$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_review_movement' LOOP
    IF r.m <> '1d14cafc41335285a2a8339d586bc919' THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN v_bad := v_bad || r.sig || ' lost a SET clause; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'service_role'))) THEN v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or service_role; '; END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lacks its authenticated EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_review_movement') <> 1 THEN v_bad := v_bad || 'overloaded; '; END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION 'gm_review_movement postcondition failed: %', v_bad; END IF;
END
$post_gm_review_close$;
