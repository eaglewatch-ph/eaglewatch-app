-- #2900 PR 4, file A (additive; applied BEFORE the merge, the new app calls it from its first request): gm_revert_request_bound, the cancel / undo-approval of a MATERIALIZED guard request,
-- bound to what the database stores. BEFORE: gm_revert_request_restoring_guard (SECURITY INVOKER, 20270126100000) trusted the guard, the restore store, the audit actor and the audit role from
-- the caller's JSON, ran under the caller's RLS, and deleted whichever movement the request linked. NOW (new function; the old one is untouched until file B, so the previous app keeps working):
--   * SECURITY DEFINER, search_path '', lock_timeout 5s; first statement _gm_require('deployment_edit') (admin tier + Deployment edit; no filer / non-editor leg: a filer cancels an unmaterialized request
--     through guard_request_transition).
--   * derived, never sent: guard = request.subject_guard_id; restore store = request.detachment_id for a transfer only (+ given flag), none otherwise (the app's restoreGuardArgs); movement =
--     request.materialized_movement_id (must equal p_expected_movement_id, belong to the same guard and pass the link evidence); audit actor = auth.uid(), role = _gm_actor_role(request);
--     cancelled_by / cancelled_actor_role / cancelled_at (now(); a sent cancelled_at is ignored) the same. p_expected_restore_det is a VETO only (R1-B3): the store the caller saw must equal the derived one, else request_state.
--   * key allowlist: p_update = status, approved_at, approved_by (JSON null only, and only on approved -> pending), cancelled_at; p_audit = reason. Any other key (guard, store, actor_id, actor_role, ...) is 22023.
--   * link evidence (plan 3.6), checked before anything is written: a guard_request_postings row for (request, movement), else the movement is the ONLY movement of the guard matching the request's
--     fingerprint (type, start date, store, applied, acknowledged) and no OTHER request's posting names it, else a gm_link_adjudications row; ANOTHER request's link naming the movement is link_ambiguous on every leg (R2-B1). Otherwise {"status":"conflict","reason":"link_unproven" | "link_ambiguous"}, nothing written.
--   * a DEAD linked movement of the same guard (cancelled / withdrawn, or not applied) is RELEASED (R1-F2): status change + link clear, no restore, the movement row stays; reply {"status":"restored","movement_released":id} (nothing left to delete by hand).
--   * lock order (3.7): unlocked read, guard FOR UPDATE, request FOR UPDATE (a stale status / link is {conflict, request_state}; subject / type / store drift else 55000), store FOR SHARE (transfer), movement FOR UPDATE, then the writes.
--   * main's checks stay: reverting edges only, gm_dayoff_restore_target / gm_transfer_undo_keeps_store, the licence issuer on the duty path, GM001 -> request_state, the P0002 zero-row checks, the
--     kept-movement link clear (R5-B3), the reserved 'materialization' reason refused, a movement of another guard refused (R3-B1).
--   * licence_dayoff_release_revoke (#3123) is restated from 20270124120100 with ONE change: its restore-frame test also accepts gm_revert_request_bound (schema-qualified frame, search_path ''), else every cancel / undo
--     through the new entry would revoke the released-lender evidence of the movement it deletes. md5(prosrc) before: 1522ea5fc1edd0b791aa74ff0116eac1, after: 0eb2277240699312d5ab543eda7384f4.
-- md5(prosrc) of the new body: 20aae300ff911c995d9e211ef539d381
-- BACKOUT (app commit reverted FIRST, then): DROP FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid); and re-run the licence_dayoff_release_revoke statement of 20270124120100 (restores md5 1522ea5f...).
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $pre_grb$
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_actor_role(uuid)') IS NULL
     OR to_regprocedure('public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean)') IS NULL OR to_regprocedure('public.gm_transfer_undo_keeps_store(uuid, uuid)') IS NULL
     OR to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)') IS NULL OR to_regprocedure('public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text)') IS NULL
     OR to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)') IS NULL
     OR to_regclass('public.gm_link_adjudications') IS NULL OR to_regclass('public.guard_request_postings') IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_bound: a helper it builds on is missing (nothing changed)';
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_release_revoke') NOT IN ('1522ea5fc1edd0b791aa74ff0116eac1', '0eb2277240699312d5ab543eda7384f4') THEN
    RAISE EXCEPTION 'gm_revert_request_bound: licence_dayoff_release_revoke is not the body this migration was written against (nothing changed)';
  END IF;
  IF has_function_privilege('authenticated', 'public._gm_require(text, uuid, uuid)', 'EXECUTE') OR has_function_privilege('authenticated', 'public._gm_actor_role(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean)', 'EXECUTE') OR has_function_privilege('anon', 'public.gm_transfer_undo_keeps_store(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'gm_revert_request_bound: a helper has the wrong ACL (nothing changed)';
  END IF;
END $pre_grb$;

-- admin-tier-ok: gm_revert_request_bound — calls _gm_actor_role only for the audit label ('admin' / 'supervisor' / 'cron'), not a role check; the tier gate is _gm_require('deployment_edit').
CREATE OR REPLACE FUNCTION public.gm_revert_request_bound(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL, p_expected_movement_id uuid DEFAULT NULL, p_expected_restore_det uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to text; v_key text; v_set text; v_rows integer; v_reply jsonb; v_mid uuid; v_kept boolean := false;
  v_lres text; v_lstate text; v_ldate date; v_dst text; v_cs text; v_cd uuid; v_keep boolean := false; v_conf jsonb; v_unas uuid;
  v_pre record; v_req record; v_mguard uuid; v_arole text; v_upd jsonb; v_type text; v_store uuid; v_n integer; v_hit boolean;
  v_given boolean; v_rdet uuid; v_uid uuid := auth.uid(); v_dead boolean;
BEGIN
  PERFORM public._gm_require('deployment_edit');
  IF p_request_id IS NULL OR p_from_status IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_bound: request and from status are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_bound: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at']) LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'gm_revert_request_bound: column "%" is not updatable', v_key USING ERRCODE = '22023'; END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_audit) AS k WHERE k <> 'reason' LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'gm_revert_request_bound: audit key "%" is derived, not sent', v_key USING ERRCODE = '22023'; END IF;
  IF (p_update ? 'approved_at' AND jsonb_typeof(p_update->'approved_at') <> 'null') OR (p_update ? 'approved_by' AND jsonb_typeof(p_update->'approved_by') <> 'null') THEN
    RAISE EXCEPTION 'gm_revert_request_bound: the approval stamps can only be cleared here' USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_bound: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  IF p_update ? 'cancelled_at' AND v_to <> 'cancelled' THEN
    RAISE EXCEPTION 'gm_revert_request_bound: cancelled_at belongs to a cancel only' USING ERRCODE = '22023';
  END IF;
  IF (p_update ? 'approved_at' OR p_update ? 'approved_by') AND NOT (p_from_status = 'approved' AND v_to = 'pending') THEN
    RAISE EXCEPTION 'gm_revert_request_bound: the approval stamps are cleared only by undoing an approval' USING ERRCODE = '22023';
  END IF;
  IF coalesce(p_audit->>'reason', '') ~* '^\s*materiali[sz]ation\M' THEN
    RAISE EXCEPTION 'gm_revert_request_bound: not allowed' USING ERRCODE = '42501';   -- the wording only the materializer writes
  END IF;

  -- 3.7: an unlocked read picks the ids, the locks follow guard -> request -> store -> movement, then the relationship is rechecked (a change in between is 55000)
  SELECT r.subject_guard_id, r.request_type, r.detachment_id, r.materialized_movement_id INTO v_pre FROM public.guard_requests r WHERE r.id = p_request_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state'); END IF;
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = v_pre.subject_guard_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'gm_revert_request_bound: the guard record was not found' USING ERRCODE = 'P0002'; END IF;
  SELECT r.subject_guard_id, r.request_type, r.detachment_id, r.admin_assigned_detachment_id, r.start_date, r.status, r.filing_supervisor_id, r.materialized_movement_id
    INTO v_req FROM public.guard_requests r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'gm_revert_request_bound: the request changed during the call, retry' USING ERRCODE = '55000'; END IF;
  -- R3-B1 / R1-F1: the status and the link must be what the caller read (a NULL link or a stale status matches nothing, e.g. a double cancel that lost the race); the UPDATE below holds the same condition
  IF v_req.status <> p_from_status OR v_req.materialized_movement_id IS NULL OR v_req.materialized_movement_id IS DISTINCT FROM p_expected_movement_id THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');
  END IF;
  IF (v_req.subject_guard_id, v_req.request_type, v_req.detachment_id) IS DISTINCT FROM (v_pre.subject_guard_id, v_pre.request_type, v_pre.detachment_id) THEN
    RAISE EXCEPTION 'gm_revert_request_bound: the request changed during the call, retry' USING ERRCODE = '55000';
  END IF;
  v_mid := v_req.materialized_movement_id;
  v_given := v_req.request_type = 'transfer';                       -- restoreGuardArgs: a transfer restores status AND the home store, any other request the status only
  v_rdet := CASE WHEN v_given THEN v_req.detachment_id END;
  -- R1-B3: a veto only (the write target stays the derived one): the store the caller confirmed must still be the request's
  IF v_rdet IS DISTINCT FROM p_expected_restore_det THEN RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state'); END IF;
  IF v_given AND v_rdet IS NOT NULL THEN PERFORM 1 FROM public.detachments d WHERE d.id = v_rdet FOR SHARE; END IF;
  SELECT m.guard_id, (m.applied_to_status IS NOT TRUE OR coalesce(m.review_status, '') IN ('cancelled', 'withdrawn')) INTO v_mguard, v_dead FROM public.guard_movement_reports m WHERE m.id = v_mid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'gm_revert_request_bound: the request''s movement could not be read, retry' USING ERRCODE = '55000'; END IF;
  IF v_mguard IS DISTINCT FROM v_req.subject_guard_id THEN
    RAISE EXCEPTION 'gm_revert_request_bound: the request''s materialized movement belongs to another guard' USING ERRCODE = '42501';
  END IF;
  -- R2-B1: another request's link naming this movement would be cleared by the delete (ON DELETE SET NULL): refuse, on every leg (posting / adjudication proof and the dead release included)
  IF EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = v_mid AND o.id <> p_request_id) THEN RETURN jsonb_build_object('status', 'conflict', 'reason', 'link_ambiguous'); END IF;
  -- 3.6: the link is evidence, not trust. posting row, else the unique fingerprint match, else a super-admin adjudication; otherwise nothing is written
  IF NOT v_dead AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings p WHERE p.request_id = p_request_id AND p.movement_id = v_mid)
     AND NOT EXISTS (SELECT 1 FROM public.gm_link_adjudications a WHERE a.request_id = p_request_id AND a.movement_id = v_mid) THEN
    -- R1-B1: a movement another request's posting row names is that request's, never this one's by fingerprint (another request's link: refused above, R2-B1)
    IF EXISTS (SELECT 1 FROM public.guard_request_postings p WHERE p.movement_id = v_mid AND p.request_id <> p_request_id) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'link_unproven');
    END IF;
    v_type := CASE v_req.request_type WHEN 'vacation_leave' THEN 'on_vacation_leave' WHEN 'swap_day_off' THEN 'swap_day_off' WHEN 'consecutive_day_off' THEN 'consecutive_day_off' WHEN 'transfer' THEN 'assignment_order' END;
    v_store := CASE WHEN v_given THEN v_req.admin_assigned_detachment_id ELSE v_req.detachment_id END;
    SELECT count(*), coalesce(bool_or(m.id = v_mid), false) INTO v_n, v_hit FROM public.guard_movement_reports m
     WHERE m.guard_id = v_req.subject_guard_id AND m.movement_type = v_type AND m.effective_date = v_req.start_date AND m.detachment_id IS NOT DISTINCT FROM v_store
       AND m.applied_to_status AND m.review_status = 'acknowledged';
    IF NOT v_hit THEN RETURN jsonb_build_object('status', 'conflict', 'reason', 'link_unproven'); END IF;
    IF v_n > 1 THEN RETURN jsonb_build_object('status', 'conflict', 'reason', 'link_ambiguous'); END IF;
  END IF;
  v_arole := public._gm_actor_role(p_request_id);                   -- supervisor only for the request's own filer, else admin
  v_upd := p_update || CASE WHEN v_to = 'cancelled' THEN jsonb_build_object('cancelled_by', v_uid, 'cancelled_actor_role', v_arole, 'cancelled_at', now()::text) ELSE '{}'::jsonb END;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(v_upd) AS k;

  BEGIN
    IF v_dead THEN v_reply := jsonb_build_object('status', 'restored'); v_kept := true; ELSE   -- R1-F2: nothing to restore, the dead movement row stays
    -- #3116: ONE decision under the guard lock (status a still-holding newer request keeps; whether a newer transfer keeps the store), never read again
    SELECT public.gm_dayoff_restore_target(v_req.subject_guard_id, p_request_id, v_rdet, v_given),
           (v_req.request_type = 'transfer' AND public.gm_transfer_undo_keeps_store(v_req.subject_guard_id, p_request_id))
      INTO v_dst, v_keep;
    -- expired-licence duty block: only the duty path is a posting; refused = nothing written, the request keeps its status
    IF v_dst IS NULL THEN
      v_lres := public.licence_grant_reversal_request(p_request_id, v_req.subject_guard_id, CASE WHEN v_keep THEN NULL ELSE v_rdet END, CASE WHEN v_keep THEN false ELSE v_given END, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_bound');
      IF v_lres = 'refused' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_req.subject_guard_id, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
      END IF;
    END IF;
    IF v_dst IS NOT NULL AND (v_req.request_type <> 'transfer' OR v_keep) THEN
      UPDATE public.employees e SET status = v_dst WHERE e.id = v_req.subject_guard_id;   -- (a) a leave status of a still-holding request: status only
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN RAISE EXCEPTION 'gm_revert_request_bound: the guard record was not updated' USING ERRCODE = 'P0002'; END IF;
      v_reply := jsonb_build_object('status', 'restored', 'restored_status', v_dst);
    ELSIF v_dst IS NOT NULL THEN
      -- (b) a transfer undone while a still-holding leave covers today: the guard keeps the leave and goes back to the request's home store (closed-store rule of the inner function)
      v_conf := public.gm_closed_store_conflict(v_cs, v_cd, v_dst, v_rdet);
      IF v_conf IS NOT NULL AND NOT COALESCE(p_unassign_if_store_closed, false) THEN
        v_reply := jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing written
      ELSE
        v_unas := CASE WHEN v_conf IS NOT NULL THEN (v_conf->>'detachment_id')::uuid END;
        UPDATE public.employees e SET status = v_dst, detachment_id = CASE WHEN v_unas IS NOT NULL THEN NULL ELSE v_rdet END WHERE e.id = v_req.subject_guard_id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN RAISE EXCEPTION 'gm_revert_request_bound: the guard record was not updated' USING ERRCODE = 'P0002'; END IF;
        v_reply := jsonb_build_object('status', 'restored', 'restored_status', v_dst)
                   || CASE WHEN v_unas IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unas) ELSE '{}'::jsonb END;
      END IF;
    ELSIF v_keep THEN
      v_reply := public.gm_restore_guard_after_request_revert(v_req.subject_guard_id, NULL, false, p_unassign_if_store_closed);   -- (c) duty, a newer transfer keeps the store
    ELSE
      v_reply := public.gm_restore_guard_after_request_revert(v_req.subject_guard_id, v_rdet, v_given, p_unassign_if_store_closed);   -- (d)
    END IF;
    IF v_dst IS NULL AND v_reply->>'status' = 'restored' THEN v_reply := v_reply || jsonb_build_object('restored_status', 'on_duty'); END IF;
    END IF;
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN RETURN v_reply; END IF;

    -- the guarded UPDATE also holds what was validated above (status, guard, store, link, filer); no row raises GM001, which rolls the restore back
    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3 AND r.subject_guard_id = $4 AND r.detachment_id = $5 AND r.materialized_movement_id = $6 AND r.filing_supervisor_id IS NOT DISTINCT FROM $7', v_set)
      USING v_upd, p_request_id, p_from_status, v_req.subject_guard_id, v_req.detachment_id, v_mid, v_req.filing_supervisor_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN RAISE EXCEPTION 'gm_revert_request_bound: the request is not in the expected state' USING ERRCODE = 'GM001'; END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, v_uid, v_arole,
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement goes too (a guard_out reply keeps both). R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation points at it) keeps the movement.
    IF v_reply->>'status' = 'restored' THEN
      v_rows := 0;
      BEGIN
        IF NOT v_dead THEN DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid; GET DIAGNOSTICS v_rows = ROW_COUNT; END IF;
      EXCEPTION WHEN foreign_key_violation THEN
        v_kept := true;
      END;
      IF v_rows = 0 AND NOT v_kept THEN RAISE EXCEPTION 'gm_revert_request_bound: the movement record was not deleted' USING ERRCODE = 'P0002'; END IF;
      IF NOT v_kept OR v_to = 'pending' OR v_dead THEN
        UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        -- R5-B3: a kept movement is only kept out of the materializer by the link, so its clear is mandatory (after a delete the FK's SET NULL has already cleared it)
        IF v_kept AND v_rows <> 1 THEN RAISE EXCEPTION 'gm_revert_request_bound: the request''s movement link could not be cleared' USING ERRCODE = 'P0002'; END IF;
      END IF;
      v_reply := v_reply || CASE WHEN v_dead THEN jsonb_build_object('movement_released', v_mid) WHEN v_kept THEN jsonb_build_object('movement_kept', v_mid) ELSE jsonb_build_object('movement_deleted', v_mid) END;
    END IF;
    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END$function$;

REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) IS 'Cancel / undo-approval of a materialized guard request (#2900 PR 4): Deployment editors only. Derives the guard, the restore store, the movement (link evidence: posting row, unique fingerprint or adjudication; else conflict link_unproven / link_ambiguous, nothing written), the audit actor and role. p_update keys: status, approved_at / approved_by (null, undo only), cancelled_at (ignored: now()); p_audit key: reason; anything else 22023. p_expected_restore_det vetoes a changed home store (request_state). A dead linked movement is released, not restored. Replies as gm_revert_request_restoring_guard. SECURITY DEFINER.';

-- the restore's movement DELETE must not revoke the released-lender evidence (#3123 E1 / E2): the frame test of the trigger function now names both restore entries
CREATE OR REPLACE FUNCTION public.licence_dayoff_release_revoke()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_ctx text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    GET DIAGNOSTICS v_ctx = PG_CONTEXT;
  END IF;
  -- the context lists the frames innermost first and repeats the TEXT of each SQL statement a PL/pgSQL block runs, which a caller can write (a comment in a DO block's DELETE): only the LAST line, the outermost frame,
  -- which no statement text can precede, is trusted; the wrapper is called top-level (as PostgREST runs it), so its own frame is that line
  IF TG_OP = 'DELETE' AND v_ctx ~ '\nPL/pgSQL function (public\.)?gm_revert_request_(restoring_guard|bound)\([^)\n]*\) line [0-9]+ at SQL statement$' THEN
    -- the restore's own DELETE, the old wrapper or gm_revert_request_bound (its frame carries the schema: search_path ''): this statement runs inside its frame; it deletes the movement it releases after its status UPDATE): rows captured by this very transaction stay
    DELETE FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id AND captured_txid <> txid_current();
    IF EXISTS (SELECT 1 FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id) THEN
      RETURN NULL;
    END IF;
  ELSE
    -- every other delete (a direct DELETE by any role, gm_delete_movement, owner SQL) and every update: by the OLD id (a re-key leaves nothing under the new one)
    DELETE FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id;
  END IF;
  -- the durable record (see the table): a movement that WAS live, of any type (a type edit keeps it live and keeps its posting), or whose id changes
  IF (TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id)
     OR (OLD.applied_to_status IS TRUE AND COALESCE(OLD.review_status, '') NOT IN ('cancelled', 'withdrawn')) THEN
    INSERT INTO public.licence_dayoff_revoked_movements (movement_id) VALUES (OLD.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$function$;

-- replay-ok: reads the catalog only.
DO $post_grb$
DECLARE r record;
BEGIN
  SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig INTO r FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_bound';
  IF NOT FOUND OR NOT r.prosecdef OR NOT ('search_path=""' = ANY (r.proconfig)) OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('service_role', r.sig, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_bound') <> 1
     OR (SELECT prosrc NOT LIKE '%gm_revert_request_(restoring_guard|bound)%' FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_release_revoke') THEN
    RAISE EXCEPTION 'gm_revert_request_bound postcondition failed';
  END IF;
END $post_grb$;
