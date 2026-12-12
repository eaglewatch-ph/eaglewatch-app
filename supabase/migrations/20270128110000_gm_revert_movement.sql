-- #2900 PR 3, file A1: gm_revert_movement, the DEFINER entry point for every REVERTING movement transition (undo, cancel, withdraw of an applied row, the record-only answer, the closed request's walk-back).
-- BEFORE: the app built the update, the employee patch, the audit row and the AO-cancel walk-back itself and called gm_commit_transition / gm_commit_revert_checked as the session (INVOKER), so a caller could
-- write any audit row and any guard state its RLS allowed. NOW: the caller names the movement and the intent; every fact is derived from the locked rows and auth.uid() (plan 3.1), then the owner-run core runs it.
--  1. _gm_require('deployment_edit') FIRST. Positive key allowlist (22023 names the key): id, from, to_status, expected_movement (the five facts the page read), record_only, expected_status, expected_detachment_id
--     (record_only only), unassign_if_store_closed, licence_override_reason, reason. An update / employee / audit / linked / actor key is refused.
--  2. Lock order: the guard (id from an unlocked read, rechecked 55000), then the movement, then the linked request (guard -> order -> request, as gm_review_movement's close).
--  3. Routing by the LOCKED row: an UNAPPLIED row is 22023 use_review (gm_review_movement owns it); the edge must be allowed by gm_movement_edge_allowed and end in pending / cancelled / withdrawn, or be the walk-back
--     back_to_duty -> approved_back_to_duty. Plain conflict (nothing written): the row is no longer in `from`. record_edited conflict: its type / stores / guard / applied_seq differ from expected_movement.
--  4. A held row (gm_untrusted_movements, not cleared) is 22023 provenance_unverified. The newer-live-movement probe is the checked revert's, now under the locks (reply newer_movement). A NULL prior store on an
--     assignment order / loan is restored only when the movement's own audit proves it was NULL at apply time (_gm_prior_store_ok), else 22023 prior_store_missing.
--  5. record_only (cancel / withdraw only): accepted only when the real revert would be refused (a newer live movement, or the guard is not where this movement put them) and the guard still shows what the dialog showed.
--     Round 1: READ COMMITTED required (B11); an applied row on an edge with no revert plan is 22023 not_revertable (B6); a post-apply edit (the audit, as bulk undo reads it) is record_edited for a real revert and
--     lets record-only through (B1); a held linked request is never walked back: 22023 provenance_unverified (B10).
--  6. The employee patch is the STORED prior state, compared with the state this movement applied (the core answers conflict guard_status); an AO cancel walks its closed request back in the same call, and a one-open-request
--     race (23505) retries without the walk-back and answers linked = 'skipped'. The reply is the core's.
-- Also: guard_movement_reports.rbtd_approved_seq (nullable): the sequence number gm_review_movement takes at an RBTD approval, under the guard lock (file A3); the close needs the order applied after it (#3336).
-- md5 PIN (md5(prosrc)): gm_commit_transition (relied on, not replaced) b928d52290f30c9d0079b2e43a1374af (20270120131500).
-- BACKOUT (owner script, one transaction; revert the app FIRST): BEGIN; SET LOCAL lock_timeout = '5s'; DROP FUNCTION public.gm_revert_movement(jsonb); DROP FUNCTION public._gm_prior_store_ok(uuid);
--   ALTER TABLE public.guard_movement_reports DROP COLUMN rbtd_approved_seq (only after file A3 is backed out); COMMIT;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); it names no production row and holds on a from-zero replay.
DO $pre_gm_revert_movement$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_actor_role(uuid)') IS NULL OR to_regprocedure('public.gm_movement_edge_allowed(text, text, text)') IS NULL
     OR to_regclass('public.gm_untrusted_movements') IS NULL THEN
    RAISE EXCEPTION 'gm_revert_movement: a function or table it builds on is missing (20270122110000 not applied); nothing changed';
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_commit_transition';
  IF v_n <> 1 OR v_md5 <> 'b928d52290f30c9d0079b2e43a1374af' THEN
    RAISE EXCEPTION 'gm_revert_movement: gm_commit_transition is not the body this migration was written against (md5 %, % overloads); nothing changed', v_md5, v_n;
  END IF;
END
$pre_gm_revert_movement$;

ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS rbtd_approved_seq bigint;
COMMENT ON COLUMN public.guard_movement_reports.rbtd_approved_seq IS 'RBTD only: guard_movement_apply_seq value taken at its approval under the guard lock by gm_review_movement; the close needs an order applied after it. NULL = approved before this column (filing-time rule only).';

-- ---- 1. _gm_prior_store_ok: is a NULL prior store the ORIGINAL snapshot? (plan 3.5) ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._gm_prior_store_ok(p_mid uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH a AS (
    SELECT au.op, au.old_row, au.new_row,
           row_number() OVER (ORDER BY au.changed_at, CASE au.op WHEN 'insert' THEN 0 WHEN 'update' THEN 1 ELSE 2 END, au.id) AS rn
      FROM public.guard_movement_audit au WHERE au.movement_id = p_mid),
  k AS (SELECT max(a.rn) AS rn FROM a
         WHERE (a.op = 'insert' AND a.new_row->>'applied_to_status' = 'true')
            OR (a.op = 'update' AND a.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND a.new_row->>'applied_to_status' = 'true'))
  SELECT EXISTS (SELECT 1 FROM a, k WHERE a.rn = k.rn AND a.new_row->>'prior_detachment_id' IS NULL)
     AND NOT EXISTS (SELECT 1 FROM a, k WHERE a.rn > k.rn AND a.op = 'update' AND a.old_row->>'prior_detachment_id' IS NOT NULL AND a.new_row->>'prior_detachment_id' IS NULL)
$function$;
REVOKE ALL ON FUNCTION public._gm_prior_store_ok(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 2. gm_revert_movement --------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: gm_revert_movement — _gm_actor_role is only the audit label; the tier gate is _gm_require.
CREATE OR REPLACE FUNCTION public.gm_revert_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed constant text[] := ARRAY['id', 'from', 'to_status', 'expected_movement', 'record_only', 'expected_status', 'expected_detachment_id', 'unassign_if_store_closed', 'licence_override_reason', 'reason'];
  v_expkeys constant text[] := ARRAY['movement_type', 'detachment_id', 'borrowed_to_detachment_id', 'guard_id', 'applied_seq'];
  v_vis constant text := '[^[:space:]' || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']';
  v_key text; v_uid uuid := auth.uid(); v_now timestamptz := now(); v_id uuid; v_from text; v_to text; v_guard uuid; v_exp jsonb; v_reason text; v_lreason text; v_walk boolean; v_rec boolean;
  v_cur_status text; v_cur_det uuid; v_m record; v_rb record; v_reverting boolean; v_astatus text; v_adet uuid; v_hasdet boolean; v_at timestamptz; v_ntype text; v_ndate date; v_newer boolean := false; v_edited boolean := false; v_hold boolean;
  v_upd jsonb; v_emp jsonb := NULL; v_linked jsonb := NULL; v_payload jsonb; v_res jsonb; v_role text;
BEGIN
  PERFORM public._gm_require('deployment_edit');   -- the gate: first, before any lock
  -- R1-B11: the hold / newer-movement reads below follow a lock wait and need a fresh snapshot per statement (a hold takes only a key-share lock, so a repeatable-read caller would miss it)
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gm_revert_movement: run the revert on its own, not inside a repeatable-read or serializable transaction' USING ERRCODE = 'P0001';
  END IF;
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_movement: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_movement: key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p->'id') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'from') IS DISTINCT FROM 'string' OR jsonb_typeof(p->'to_status') IS DISTINCT FROM 'string'
     OR EXISTS (SELECT 1 FROM jsonb_each(p) e WHERE e.key NOT IN ('expected_movement', 'record_only', 'unassign_if_store_closed') AND jsonb_typeof(e.value) NOT IN ('string', 'null'))
     OR jsonb_typeof(p->'record_only') NOT IN ('boolean', 'null') OR jsonb_typeof(p->'unassign_if_store_closed') NOT IN ('boolean', 'null')
     OR jsonb_typeof(p->'expected_movement') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_revert_movement: id, from, to_status (strings) and expected_movement (an object) are required; the other values are strings, record_only / unassign_if_store_closed booleans' USING ERRCODE = '22023';
  END IF;
  v_exp := p->'expected_movement';
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_exp) k WHERE k <> ALL (v_expkeys)) OR EXISTS (SELECT 1 FROM unnest(v_expkeys) k WHERE NOT v_exp ? k) THEN
    RAISE EXCEPTION 'gm_revert_movement: expected_movement carries exactly movement_type, detachment_id, borrowed_to_detachment_id, guard_id, applied_seq' USING ERRCODE = '22023';
  END IF;
  v_id := (p->>'id')::uuid; v_from := p->>'from'; v_to := p->>'to_status'; v_reason := p->>'reason';
  v_lreason := CASE WHEN p->>'licence_override_reason' ~ v_vis THEN btrim(p->>'licence_override_reason') END;
  v_rec := COALESCE((p->>'record_only')::boolean, false);
  v_walk := v_from = 'back_to_duty' AND v_to = 'approved_back_to_duty';
  v_reverting := COALESCE((v_from, v_to) IN (('acknowledged', 'cancelled'), ('acknowledged', 'pending'), ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'), ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
  IF v_from IN ('pending', 'needs_review') OR NOT (v_walk OR v_to IN ('pending', 'cancelled', 'withdrawn')) THEN
    RAISE EXCEPTION 'use_review' USING ERRCODE = '22023', HINT = 'This edge is taken by gm_review_movement.';
  END IF;
  IF v_rec AND (v_to NOT IN ('cancelled', 'withdrawn') OR NOT (p ? 'expected_status' AND p ? 'expected_detachment_id') OR NOT v_reverting) THEN
    RAISE EXCEPTION 'record_only_refused' USING ERRCODE = '22023', HINT = 'Record-only is for cancelling or withdrawing an applied report, with the guard state the page showed.';
  END IF;
  IF v_to = 'withdrawn' AND (v_reason IS NULL OR v_reason !~ v_vis) THEN
    RAISE EXCEPTION 'gm_revert_movement: a written reason is required for a withdrawal' USING ERRCODE = '22023';
  END IF;

  -- ---- locks (plan 3.7): guard, then the movement, then the linked request ---------------------------------------------------------------------
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = v_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'conflict');   -- no such movement: nothing was written
  END IF;
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_revert_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT m.guard_id, m.movement_type, m.review_status, m.applied_to_status, m.detachment_id, m.borrowed_to_detachment_id, m.prior_status, m.prior_detachment_id, m.applied_seq, m.created_at, m.reviewed_at, m.rbtd_leave_type
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = v_id FOR UPDATE;
  IF NOT FOUND OR v_m.review_status IS DISTINCT FROM v_from THEN
    RETURN jsonb_build_object('status', 'conflict');   -- the report moved on since the page read it: nothing was written
  END IF;
  IF v_m.guard_id IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_revert_movement: the movement changed during the call, retry' USING ERRCODE = '55000';
  END IF;
  IF v_m.movement_type IS DISTINCT FROM (v_exp->>'movement_type') OR v_m.detachment_id::text IS DISTINCT FROM (v_exp->>'detachment_id') OR v_m.borrowed_to_detachment_id::text IS DISTINCT FROM (v_exp->>'borrowed_to_detachment_id')
     OR v_guard::text IS DISTINCT FROM (v_exp->>'guard_id') OR v_m.applied_seq::text IS DISTINCT FROM (v_exp->>'applied_seq') THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'record_edited', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- edited since the plan was built: nothing was written
  END IF;
  IF NOT public.gm_movement_edge_allowed(v_m.movement_type, v_from, v_to) THEN
    RAISE EXCEPTION 'gm_revert_movement: % -> % is not an allowed transition for this movement', v_from, v_to USING ERRCODE = '22023';
  END IF;
  IF NOT v_walk AND NOT COALESCE(v_m.applied_to_status, false) THEN
    RAISE EXCEPTION 'use_review' USING ERRCODE = '22023', HINT = 'An unapplied movement has nothing to revert; gm_review_movement takes it.';
  END IF;
  IF NOT v_walk AND NOT v_reverting THEN   -- R1-B6: an applied row on an edge with no revert plan (an applied approved request): fail closed, never reset it half-way (the review entry point answers use_revert for it)
    RAISE EXCEPTION 'not_revertable' USING ERRCODE = '22023', HINT = 'An applied report on this edge has no revert; nothing was changed.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = v_id AND u.cleared_at IS NULL) THEN
    RAISE EXCEPTION 'provenance_unverified' USING ERRCODE = '22023', HINT = 'This report is held for a super-admin check.';
  END IF;

  v_role := public._gm_actor_role();
  IF v_walk THEN   -- the closed request walks back on its own: re-stamp the reviewer, re-snapshot the leave, clear the link
    v_upd := jsonb_build_object('review_status', v_to, 'reviewer_id', v_uid, 'reviewed_at', v_now, 'resulting_movement_id', NULL,
                                'prior_status', COALESCE(NULLIF(v_m.rbtd_leave_type, ''), NULLIF(v_cur_status, '')));
  ELSE
    v_upd := jsonb_build_object('review_status', v_to);
    IF v_to = 'pending' THEN
      v_upd := v_upd || jsonb_build_object('reviewer_id', NULL, 'reviewed_at', NULL, 'prior_status', NULL)
                     || CASE WHEN v_from IN ('acknowledged', 'flagged') THEN jsonb_build_object('applied_to_status', false, 'prior_detachment_id', NULL) ELSE '{}'::jsonb END;
    ELSIF v_to = 'cancelled' THEN
      v_upd := v_upd || jsonb_build_object('cancelled_at', v_now, 'cancelled_by', v_uid, 'cancel_reason', v_reason);
    ELSE
      v_upd := v_upd || jsonb_build_object('withdrawn_at', v_now, 'withdrawn_by', v_uid, 'withdrawn_reason', v_reason);
    END IF;
  END IF;

  IF v_reverting THEN
    v_astatus := CASE v_m.movement_type WHEN 'request_back_to_duty' THEN NULL WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE v_m.movement_type END;
    v_hasdet := v_m.movement_type IN ('assignment_order', 'on_duty_borrowed');
    v_adet := CASE v_m.movement_type WHEN 'assignment_order' THEN v_m.detachment_id WHEN 'on_duty_borrowed' THEN COALESCE(v_m.borrowed_to_detachment_id, v_m.prior_detachment_id) END;
    IF v_m.prior_status IS NOT NULL AND v_astatus IS NULL THEN   -- an applied row whose type cannot say what it applied: never drives a revert
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'record_edited', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);
    END IF;
    -- the newer-live-movement probe (the checked revert's), now under the locks: a movement of the guard applied after this one, not cancelled / withdrawn
    SELECT coalesce(max(au.changed_at), v_m.reviewed_at, v_m.created_at) INTO v_at FROM public.guard_movement_audit au
     WHERE au.movement_id = v_id AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true') OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'));
    SELECT o.movement_type, o.effective_date INTO v_ntype, v_ndate FROM public.guard_movement_reports o
      CROSS JOIN LATERAL (SELECT coalesce((SELECT max(au.changed_at) FROM public.guard_movement_audit au WHERE au.movement_id = o.id
                            AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true') OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                          o.reviewed_at, o.created_at) AS t) a
     WHERE o.guard_id = v_guard AND o.id <> v_id AND o.applied_to_status = true AND o.review_status NOT IN ('cancelled', 'withdrawn')
       AND (CASE WHEN o.applied_seq IS NOT NULL AND v_m.applied_seq IS NOT NULL THEN o.applied_seq > v_m.applied_seq
                 WHEN o.applied_seq IS NOT NULL OR v_m.applied_seq IS NOT NULL THEN o.applied_seq IS NOT NULL
                 ELSE a.t > v_at OR (a.t = v_at AND (o.created_at > v_m.created_at OR (o.created_at = v_m.created_at AND o.id > v_id))) END)
     ORDER BY o.applied_seq DESC NULLS LAST, a.t DESC, o.created_at DESC, o.id DESC LIMIT 1;
    v_newer := FOUND;
    -- R1-B1: was the record edited after it was applied (bulk undo's rule): a post-apply update of its type / guard (/ stores for an order or loan), or an apply-time snapshot that differs from the row now
    WITH a AS (SELECT au.op, au.changed_fields, au.old_row->>'applied_to_status' AS old_applied, au.new_row->>'applied_to_status' AS new_applied, au.new_row->>'movement_type' AS n_type, au.new_row->>'detachment_id' AS n_det,
                      au.new_row->>'borrowed_to_detachment_id' AS n_bor, au.new_row->>'guard_id' AS n_guard,
                      row_number() OVER (ORDER BY au.changed_at, CASE au.op WHEN 'insert' THEN 0 WHEN 'update' THEN 1 ELSE 2 END, au.id) AS rn FROM public.guard_movement_audit au WHERE au.movement_id = v_id),
         k AS (SELECT max(a.rn) AS rn FROM a WHERE (a.op = 'insert' AND a.new_applied = 'true') OR (a.op = 'update' AND a.old_applied IS DISTINCT FROM 'true' AND a.new_applied = 'true'))
    SELECT EXISTS (SELECT 1 FROM a, k WHERE a.rn >= k.rn AND a.op = 'update' AND a.old_applied = 'true'
                      AND (a.changed_fields && ARRAY['movement_type', 'guard_id'] OR (v_hasdet AND a.changed_fields && ARRAY['detachment_id', 'borrowed_to_detachment_id'])))
        OR EXISTS (SELECT 1 FROM a, k WHERE a.rn = k.rn AND (a.n_type IS DISTINCT FROM v_m.movement_type OR a.n_guard IS DISTINCT FROM v_guard::text
                      OR (v_hasdet AND (a.n_det IS DISTINCT FROM v_m.detachment_id::text OR a.n_bor IS DISTINCT FROM v_m.borrowed_to_detachment_id::text)))) INTO v_edited;
    IF v_edited AND NOT v_rec AND v_m.prior_status IS NOT NULL THEN   -- the record no longer says what was applied: only the record-only answer is offered (the page routes it so)
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'record_edited', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);
    END IF;
    IF v_rec THEN
      IF v_m.prior_status IS NULL OR v_astatus IS NULL THEN
        RAISE EXCEPTION 'record_only_refused' USING ERRCODE = '22023', HINT = 'This report stored no prior state to compare with.';
      END IF;
      IF v_cur_status IS DISTINCT FROM (p->>'expected_status') OR v_cur_det::text IS DISTINCT FROM (p->>'expected_detachment_id') THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- the dialog's state is gone: nothing was written
      END IF;
      IF NOT (v_newer OR v_edited OR v_cur_status IS DISTINCT FROM v_astatus OR (v_hasdet AND v_cur_det IS DISTINCT FROM v_adet)) THEN
        RAISE EXCEPTION 'record_only_refused' USING ERRCODE = '22023', HINT = 'The real revert is possible; record-only is only for a guard who moved on, a newer movement or an edited record.';
      END IF;
      v_emp := jsonb_build_object('id', v_guard, 'expected_status', p->>'expected_status', 'expected_detachment_id', p->>'expected_detachment_id');
    ELSE
      IF v_newer THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'newer_movement', 'newer_type', v_ntype, 'newer_date', v_ndate, 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
      END IF;
      IF v_m.prior_status IS NOT NULL THEN
        IF v_hasdet AND v_m.prior_detachment_id IS NULL AND NOT public._gm_prior_store_ok(v_id) THEN
          RAISE EXCEPTION 'prior_store_missing' USING ERRCODE = '22023', HINT = 'The store this guard came from is gone; reassign them instead.';
        END IF;
        v_emp := jsonb_build_object('id', v_guard, 'status', v_m.prior_status, 'expected_status', v_astatus)
                 || CASE WHEN v_hasdet THEN jsonb_build_object('detachment_id', v_m.prior_detachment_id, 'expected_detachment_id', v_adet) ELSE '{}'::jsonb END
                 || CASE WHEN COALESCE((p->>'unassign_if_store_closed')::boolean, false) THEN jsonb_build_object('unassign_if_store_closed', true) ELSE '{}'::jsonb END
                 || CASE WHEN v_lreason IS NOT NULL THEN jsonb_build_object('licence_override_reason', v_lreason) ELSE '{}'::jsonb END;
      END IF;   -- a legacy applied row with no stored prior state: the record is cancelled and the guard is left (the app says so)
      IF v_to = 'cancelled' AND v_m.movement_type = 'assignment_order' THEN   -- the AO-cancel walk-back of the request it closed, same call
        SELECT r.id, r.rbtd_leave_type INTO v_rb FROM public.guard_movement_reports r
         WHERE r.resulting_movement_id = v_id AND r.review_status = 'back_to_duty' AND r.movement_type = 'request_back_to_duty' AND r.guard_id = v_guard FOR UPDATE;
        IF FOUND THEN
          SELECT EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = v_rb.id AND u.cleared_at IS NULL) INTO v_hold;   -- R1-B10: a held request is never reopened (its prior_status and link stay as filed)
          IF v_hold THEN
            RAISE EXCEPTION 'provenance_unverified' USING ERRCODE = '22023', HINT = 'The request this order closed is held for a super-admin check; cancel the order after it is cleared.';
          END IF;
          v_linked := jsonb_build_object('id', v_rb.id,
            'update', jsonb_build_object('review_status', 'approved_back_to_duty', 'reviewer_id', v_uid, 'reviewed_at', v_now, 'resulting_movement_id', NULL,
                                         'prior_status', COALESCE(NULLIF(v_rb.rbtd_leave_type, ''), NULLIF(COALESCE(v_m.prior_status, v_cur_status), ''))),
            'audit', jsonb_build_object('from_status', 'back_to_duty', 'to_status', 'approved_back_to_duty', 'actor_id', v_uid, 'actor_role', v_role, 'reason', NULL));
        END IF;
      END IF;
    END IF;
  END IF;

  v_payload := jsonb_build_object('id', v_id, 'from', v_from, 'update', v_upd, 'employee', v_emp, 'linked', v_linked,
    'audit', jsonb_build_object('from_status', v_from, 'to_status', v_to, 'actor_id', v_uid, 'actor_role', v_role, 'reason', v_reason));
  BEGIN
    v_res := public.gm_commit_transition(v_payload);
  EXCEPTION WHEN unique_violation THEN
    IF v_linked IS NULL THEN RAISE; END IF;   -- a request was filed for the guard meanwhile: the one-open-request index refused the walk-back, retry without it
    v_res := public.gm_commit_transition(jsonb_set(v_payload, '{linked}', 'null'::jsonb)) || jsonb_build_object('linked', 'skipped');
  END;
  RETURN v_res;
END
$function$;
COMMENT ON FUNCTION public.gm_revert_movement(jsonb) IS
  '#2900 PR 3: every reverting movement transition. _gm_require(deployment_edit) first; key allowlist; guard then movement then linked request locked; routing by the locked row (use_review); held rows refused; newer-movement probe, prior-store proof, record-only rule; the update, employee patch, audit and AO-cancel walk-back are derived from the locked rows and auth.uid(); then the owner-run core.';
REVOKE ALL ON FUNCTION public.gm_revert_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_movement(jsonb) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gm_revert_movement$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'rbtd_approved_seq') THEN
    v_bad := v_bad || 'rbtd_approved_seq is missing; ';
  END IF;
  FOR r IN SELECT p.proname, p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('gm_revert_movement', '_gm_prior_store_ok') LOOP
    IF r.m <> (CASE r.proname WHEN 'gm_revert_movement' THEN '43a5e3025b5d0fd3fc60a9b5fa936f7c' ELSE '224df4cc1a8631c002d52a236155f130' END) THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp']) THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'service_role'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or service_role; ';
    END IF;
    IF (r.proname = 'gm_revert_movement') <> has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' has the wrong authenticated EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('gm_revert_movement', '_gm_prior_store_ok')) <> 2 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'gm_revert_movement postcondition failed: %', v_bad;
  END IF;
END
$post_gm_revert_movement$;
