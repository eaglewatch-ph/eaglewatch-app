-- #2900 PR 2, file A (additive; applied BEFORE the merge, the new app calls it from its first request): gm_review_movement, the DEFINER entry point for every FORWARD (non-reverting) movement
-- transition. Nothing existing is restated; reverts, check_only and gm_cancel_loan_safely keep their own functions (PR 3 moves the reverts).
-- WHY. A session could write a movement's whole state change itself: gm_commit_transition (INVOKER) takes the caller's update, employee patch, audit actor and role as given, so a caller
-- could name any guard status or store, stamp any reviewer, or forge the audit trail. This function takes only the page's READ of the world and derives everything else under lock.
-- WHAT. gm_review_movement(p jsonb) RETURNS jsonb. SECURITY DEFINER, search_path = public, pg_temp, lock_timeout 5s, EXECUTE for authenticated only.
--   1. FIRST statement: _gm_require('deployment_edit') (admin tier + Deployment edit; a supervisor with a leftover classification, a read-only admin, an inactive or no-sub caller: 42501).
--   2. Positive key allowlist, 22023 naming the key: id, from, to_status, expected_status, expected_detachment_id, expected_movement_type, expected_movement_guard_id,
--      expected_movement_detachment_id, expected_movement_borrowed_to_detachment_id, expected_movement_effective_date, unassign_if_store_closed, licence_override_reason, reason,
--      reviewer_notes. Anything else (update, employee, audit, linked, an actor, a status, a store ...) is refused. `from` = the movement state the page read (a mismatch under lock:
--      reply conflict, as gm_commit_transition). expected_status / expected_detachment_id = the guard state the page read; expected_movement_* = the movement facts the page read (a retype, re-destination or re-dating
--      since: plain conflict; the date is the one the app's duplicate check ran on). For all of them an absent key = no check, JSON null = must be null.
--   3. Lock order (plan 3.7): the guard (from an unlocked read of the movement) FOR UPDATE, then the movement; the guard id is rechecked (55000). An applying order then takes the guard's tags FOR SHARE.
--   4. Routing by the LOCKED row (this owner-run body skips the table's snapshot guard, so it mirrors it): an APPLIED row moves here only along the lateral acknowledged <-> flagged edges; an
--      applying edge on it is 22023 'already_applied', any other edge (a revert, approve, cancel, withdraw ...) is 22023 'use_revert'. The same edges on an unapplied row are accepted.
--      back_to_duty -> approved_back_to_duty is always 'use_revert' (it walks back with the cancel of its order). A discipline approval and a withdrawal need a written reason (22023).
--   5. Everything derived: reviewer / cancelled_by / withdrawn_by, stamps, audit actor and role come from auth.uid(), _gm_actor_role() and now(); an applying edge snapshots prior_* from the LOCKED
--      guard and builds the employee patch from the movement type (_movement_target_status; AO -> detachment_id; loan -> borrowed_to_detachment_id): the planner of status-transitions.ts, line for line.
--   6. A duplicate park (pending -> needs_review) is refused 22023 before any lock: it stays on gm_commit_transition until #2900 PR 2b (plan rev 3.2), which brings the duplicate rules.
--      The RBTD close (approved_back_to_duty -> back_to_duty, its order link resulting_movement_id) is refused the same way: it stays on gm_commit_transition until #2900 PR 3 (owner 2026-12-09, R1-B3..R5-B1).
--   7. It then calls the existing core, gm_commit_transition, with the payload it built, so the closed-store, licence, conflict and reply logic is reused unchanged and the reply is the core's.
-- md5 PINS (md5(prosrc)). gm_commit_transition (relied on, not replaced): b928d52290f30c9d0079b2e43a1374af (20270120131500). gm_review_movement (this file): see the guard in section 0 and the postcondition.
--
-- BACKOUT (owner script, ONE transaction, md5-guarded; run as the migration role). The app must be reverted FIRST (it would call a missing function):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DO $backout_gm_review_movement$ BEGIN
--     IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_review_movement') <> 1
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_review_movement') <> '4e86bb1f6a420d283e58a6632da276af' THEN
--       RAISE EXCEPTION 'backout: gm_review_movement is not the body of 20270125100000 (nothing changed)';
--     END IF;
--   END $backout_gm_review_movement$;
--   DROP FUNCTION public.gm_review_movement(jsonb);
--   COMMIT;
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a prelude: it raises, changing nothing, unless every function this file relies on exists and the core is the body it was written against.
SET LOCAL lock_timeout = '5s';

-- ---- 0. prelude -----------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc); it names no production row and holds on a from-zero replay.
DO $pre_gm_review_movement$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_actor_role(uuid)') IS NULL
     OR to_regprocedure('public.gm_movement_edge_allowed(text, text, text)') IS NULL OR to_regprocedure('public._movement_target_status(text)') IS NULL
     OR to_regprocedure('public.gm_commit_transition(jsonb)') IS NULL OR to_regprocedure('public.has_blocking_tag(uuid)') IS NULL THEN
    RAISE EXCEPTION 'gm_review_movement: a function it builds on is missing (20270122110000 / 20270120131500 not applied); nothing changed';
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_commit_transition';
  IF v_n <> 1 OR v_md5 <> 'b928d52290f30c9d0079b2e43a1374af' THEN
    RAISE EXCEPTION 'gm_review_movement: gm_commit_transition is not the body this migration was written against (md5 %, % overloads); nothing changed', v_md5, v_n;
  END IF;
END
$pre_gm_review_movement$;

-- ---- 1. gm_review_movement ------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: gm_review_movement — calls _gm_actor_role only for the audit label ('admin'), not a role check; the tier gate is _gm_require.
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
                                     'unassign_if_store_closed', 'licence_override_reason', 'reason', 'reviewer_notes'];
  -- one visible (non-space, non-format-blank) character: what the app's trim() leaves; the same rule for every written reason here
  v_vis constant text := '[^[:space:]' || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']';
  v_key        text;
  v_uid        uuid;
  v_id         uuid;
  v_from       text;
  v_to         text;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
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
  v_from   := p->>'from';
  v_to     := p->>'to_status';
  v_reason := p->>'reason';
  v_notes  := p->>'reviewer_notes';
  v_lreason := CASE WHEN p->>'licence_override_reason' ~ v_vis THEN btrim(p->>'licence_override_reason') END;   -- a tab / BOM-only reason is none (R1-B2)
  v_applying := v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed');
  v_lateral  := COALESCE((v_from, v_to) IN (('acknowledged', 'flagged'), ('flagged', 'acknowledged')), false);

  -- the shape of the edge, before any lock
  IF v_from = 'pending' AND v_to = 'needs_review' THEN
    RAISE EXCEPTION 'gm_review_movement: pending -> needs_review (a duplicate park) is not taken by this entry point' USING ERRCODE = '22023';
  END IF;
  IF v_from = 'approved_back_to_duty' AND v_to = 'back_to_duty' THEN
    RAISE EXCEPTION 'gm_review_movement: approved_back_to_duty -> back_to_duty (closing a request with its order) is not taken by this entry point' USING ERRCODE = '22023';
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
  SELECT m.guard_id, m.movement_type, m.review_status, m.applied_to_status, m.detachment_id, m.borrowed_to_detachment_id, m.rbtd_leave_type, m.rbtd_is_discipline_case, m.effective_date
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

  -- an applying order is refused while the guard carries an unresolved blocking tag (the funnel's pre-read, now under the guard lock; fail closed on NULL)
  IF v_applying AND v_m.movement_type = 'assignment_order' THEN
    PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = v_guard FOR SHARE;   -- R2-B2: HR flips blocks_assignment_orders on a tag without the employee lock; this holds the flag steady to the commit
    IF COALESCE(public.has_blocking_tag(v_guard), true) THEN
      RAISE EXCEPTION 'blocking_tag' USING ERRCODE = '22023', HINT = 'The guard has an unresolved non-conforming tag that blocks Assignment Orders.';
    END IF;
  END IF;

  -- the RBTD close and its order link (resulting_movement_id) are not taken here: #2900 PR 3 (R1-B3..R5-B1, owner 2026-12-09)

  -- ---- the update, derived (lib/movements/status-transitions.ts transitionMovement, line for line) ------------------------------------------
  v_upd := jsonb_build_object('review_status', v_to);
  IF v_to IN ('acknowledged', 'flagged') THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', v_uid, 'reviewed_at', v_now);
  END IF;
  IF v_to = 'flagged' AND COALESCE(v_reason, '') <> '' THEN
    v_upd := v_upd || jsonb_build_object('reviewer_notes', v_reason);
  END IF;
  IF v_to = 'pending' AND v_from IN ('acknowledged', 'flagged') THEN
    v_upd := v_upd || jsonb_build_object('reviewer_id', NULL, 'reviewed_at', NULL, 'applied_to_status', false, 'prior_status', NULL, 'prior_detachment_id', NULL);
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

  RETURN public.gm_commit_transition(jsonb_build_object(
    'id', v_id, 'from', v_from, 'update', v_upd, 'employee', v_emp, 'linked', NULL,
    'audit', jsonb_build_object('from_status', v_from, 'to_status', v_to, 'actor_id', v_uid, 'actor_role', public._gm_actor_role(), 'reason', v_reason)));
END
$function$;

COMMENT ON FUNCTION public.gm_review_movement(jsonb) IS
  'Forward (non-reverting) movement transitions, #2900 PR 2 (a duplicate park stays on gm_commit_transition until PR 2b): _gm_require(deployment_edit) first; positive key allowlist (22023 names the key); guard then movement locked FOR UPDATE; routing by the locked row (use_revert / already_applied / bad_link / blocking_tag, 22023); reviewer, stamps, audit actor, employee patch and prior_* all derived; then gm_commit_transition with the payload it built (its reply is returned unchanged). DEFINER, lock_timeout 5s, EXECUTE for authenticated only.';
REVOKE ALL ON FUNCTION public.gm_review_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_review_movement(jsonb) TO authenticated;

-- ---- 2. postcondition: the effect, or everything rolls back ---------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gm_review_movement$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_review_movement') <> 1 THEN
    v_bad := v_bad || 'gm_review_movement is missing or overloaded; ';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_review_movement' LOOP
    IF r.m <> '4e86bb1f6a420d283e58a6632da276af' THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN v_bad := v_bad || r.sig || ' lost a SET clause; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'service_role'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or service_role; ';
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lacks its authenticated EXECUTE; '; END IF;
  END LOOP;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'gm_review_movement postcondition failed: %', v_bad;
  END IF;
END
$post_gm_review_movement$;
