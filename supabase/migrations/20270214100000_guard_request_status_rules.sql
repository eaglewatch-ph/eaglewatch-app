-- Four small rule fixes on the guard-movement / guard-request write paths. Each function is edited IN PLACE on the body that is in the catalog (anchored replace(), anchor asserted once, byte delta asserted,
-- already-edited = NOTICE and skip), so nothing a sibling change put in between is reverted. The first three live bodies were read read-only from prod 2026-12-13 and match the repo's latest definitions:
--   revert_awol_unverified          0dfa3fd0dc3485821ea3de64c6ba7b9d  (= 20270207100000)
--   gm_review_movement              1d14cafc41335285a2a8339d586bc919  (= 20270128110200)
--   guard_requests_filer_write_guard 6cf37894485eb2afb97d1bab24a34a0e (= 20270122110300)
--   gm_revert_request_bound         (no md5 here: the body was not re-read from production; the repo's latest definition is 20270128140000 plus the in-place edits of 20270129100000 and 20270203100000)
-- (no body is pinned by md5 here: the edits assert "my edit is present", so a from-zero replay and a drifted body both stay safe.)
--
-- A. revert_awol_unverified: it wrote the AWOL movement's stored prior_status back unconditionally. An AWOL applied over an approved vacation, then the request cancelled (the undo keeps the AWOL), then a manual revert
--    put the guard back on a vacation nothing holds, and the note said 'backed'. Now a prior status that names a vacation / swap / consecutive day-off goes through gm_leave_restore_decision (the one rule bulk_undo_guard_movement_rows
--    uses): a holder today wins, else the verdict recorded when the AWOL was applied, else on duty. It is decided BEFORE the closed-store and licence steps (on_duty is a posting) and the note carries the decision's source.
-- B. gm_review_movement: cancelling an UNAPPLIED assignment order that a completed back-to-duty request still points at (the order was un-applied after the close) always sent 'linked' = NULL to the commit, so the request stayed
--    back_to_duty pointing at a cancelled order. Chosen: the cancel walks the request back in the same commit, exactly as gm_revert_movement does for an applied order (same lookup, same super-admin hold refusal, same prior_status rule,
--    same one-open-request retry answering linked = 'skipped'). A refusal was the other option; it would strand a cancel the reviewer is entitled to make and the page already plans this walk-back.
-- C. guard_requests_filer_write_guard: the restricted-admin cancel arm checked cancelled_at / cancelled_by but not cancelled_actor_role. Owner decision 2026-12-13: a restricted admin's cancel is ALWAYS stamped 'admin', whether
--    or not they filed the request. The filer / supervisor branch and the Deployment editor's early return are unchanged; the app (lib/guard-requests/actions.ts cancelRequest) now sends 'admin' for every admin.
-- D. gm_revert_request_bound: the materialized-request cancel stamped cancelled_actor_role and its audit row from _gm_actor_role(request), which answers 'supervisor' for the request's own filer, so a Deployment editor cancelling a
--    request they filed disagreed with the app (which now sends 'admin' for every admin). The function is admin-only (_gm_require('deployment_edit')), so the role is 'admin' for the stamp and the audit row alike. The old trailing comment on that line is replaced with the owner decision.
-- BACKOUT (owner script, one transaction): in each body remove the inserted text and restore the replaced anchor (the four DO blocks below hold both strings); CREATE OR REPLACE keeps the grants.
SET LOCAL lock_timeout = '5s';

-- replay-ok: edits the body of a function this repo's own migrations define by anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_awol_status_rules$
DECLARE
  v_oid   oid := to_regprocedure('public.revert_awol_unverified(uuid)');
  v_src   text;
  v_new   text;
  v_delta int := 0;
  v_e     text[];
  v_edits text[][] := ARRAY[
    -- 1 declarations
    ARRAY[E'  v_um_seq        bigint;\nBEGIN\n',
          E'  v_um_seq        bigint;\n  v_restore       text;   -- the status actually written back: the stored prior_status, or what gm_leave_restore_decision answers for a leave\n  v_rsrc          text;   -- that decision''s source, kept for the note\nBEGIN\n'],
    -- 2 the decision, before the closed-store and licence steps
    ARRAY[E'  IF v_mv.prior_status IS NULL THEN RETURN false; END IF;\n',
          E'  IF v_mv.prior_status IS NULL THEN RETURN false; END IF;\n\n  -- a stored prior status that names a vacation / swap / consecutive day-off is written back only while a request or a Movements-page entry still holds it (or the verdict recorded when the AWOL was applied over it says it was backed and still stands), else the guard goes on duty: the same rule as bulk_undo_guard_movement_rows. Decided before the closed-store and licence steps: on_duty is a posting.\n  v_restore := v_mv.prior_status;\n  v_rsrc := NULL;\n  IF v_mv.prior_status IN (''on_vacation_leave'', ''swap_day_off'', ''consecutive_day_off'') THEN\n    SELECT d.status, d.source INTO v_restore, v_rsrc FROM public.gm_leave_restore_decision(v_guard, v_mv.prior_status, p_movement_id) d;\n    v_restore := COALESCE(v_restore, ''on_duty'');\n  END IF;\n'],
    -- 3 closed-store check on the status that will be written
    ARRAY[E'gm_closed_store_conflict(v_cur_status, v_cur_det, v_mv.prior_status,',
          E'gm_closed_store_conflict(v_cur_status, v_cur_det, v_restore,'],
    -- 4 licence reversal on the status that will be written
    ARRAY[E'licence_grant_reversal_core(p_movement_id, NULL, v_mv.guard_id, v_mv.prior_status,',
          E'licence_grant_reversal_core(p_movement_id, NULL, v_mv.guard_id, v_restore,'],
    -- 5 the write
    ARRAY[E'     SET status = v_mv.prior_status,',
          E'     SET status = v_restore,'],
    -- 6 the note: on the status written, with the decision''s source
    ARRAY[E'  IF v_mv.prior_status IN (''on_vacation_leave'', ''swap_day_off'', ''consecutive_day_off'') THEN\n    PERFORM public.gm_note_leave_restore(v_mv.guard_id, v_mv.prior_status, CASE WHEN public.gm_leave_holder_status(v_mv.guard_id, p_movement_id) = v_mv.prior_status THEN ''backed'' ELSE (public.gm_movement_leave_verdict(p_movement_id)).leave_source END, p_movement_id, ''awol_revert'');\n  END IF;\n',
          E'  IF v_restore IN (''on_vacation_leave'', ''swap_day_off'', ''consecutive_day_off'') THEN\n    PERFORM public.gm_note_leave_restore(v_mv.guard_id, v_restore, v_rsrc, p_movement_id, ''awol_revert'');   -- the source is the decision''s own (backed = a holder today; unbacked / NULL as recorded)\n  END IF;\n']
  ];
  i int;
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'guard_request_status_rules: revert_awol_unverified is missing (nothing changed)'; END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position('v_restore       text;' IN v_src) > 0 THEN
    RAISE NOTICE 'guard_request_status_rules: revert_awol_unverified already decides the restored status, skipping';
    RETURN;
  END IF;
  v_new := v_src;
  FOR i IN 1 .. array_length(v_edits, 1) LOOP
    IF (length(v_new) - length(replace(v_new, v_edits[i][1], ''))) <> length(v_edits[i][1]) THEN
      RAISE EXCEPTION 'guard_request_status_rules: revert_awol_unverified anchor % is absent or appears more than once (the body was edited since this file was written), nothing was touched', i;
    END IF;
    v_new := replace(v_new, v_edits[i][1], v_edits[i][2]);
    v_delta := v_delta + length(v_edits[i][2]) - length(v_edits[i][1]);
  END LOOP;
  IF length(v_new) - length(v_src) <> v_delta THEN
    RAISE EXCEPTION 'guard_request_status_rules: revert_awol_unverified byte delta is not the edits'' delta';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.revert_awol_unverified(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''public'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_awol_status_rules$;
REVOKE ALL ON FUNCTION public.revert_awol_unverified(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid) TO service_role;

-- replay-ok: edits the body of a function this repo's own migrations define by anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_review_status_rules$
DECLARE
  v_oid   oid := to_regprocedure('public.gm_review_movement(jsonb)');
  v_src   text;
  v_new   text;
  v_delta int := 0;
  v_edits text[][] := ARRAY[
    -- 1 declarations
    ARRAY[E'  v_emp        jsonb := NULL;\nBEGIN\n',
          E'  v_emp        jsonb := NULL;\n  v_rb         record;\n  v_hold       boolean;\n  v_linked     jsonb := NULL;\n  v_payload    jsonb;\nBEGIN\n'],
    -- 2 the walk-back of the request an unapplied order closed, and the commit with its one-open-request retry
    ARRAY[E'  v_ret := public.gm_commit_transition(jsonb_build_object(\n    ''id'', v_id, ''from'', v_from, ''update'', v_upd, ''employee'', v_emp, ''linked'', NULL,\n    ''audit'', jsonb_build_object(''from_status'', v_from, ''to_status'', v_to, ''actor_id'', v_uid, ''actor_role'', public._gm_actor_role(), ''reason'', v_reason)));\n',
          E'  -- the cancel of an UNAPPLIED order a completed request still points at (the order was un-applied after the close) walks that request back in the SAME commit, as gm_revert_movement does for an applied order: the request\n  -- reopens with the link cleared; the guard is not touched (an order that is not applied moved nobody). A request held for a super-admin check is never reopened.\n  IF v_to = ''cancelled'' AND v_m.movement_type = ''assignment_order'' THEN\n    SELECT r.id, r.rbtd_leave_type INTO v_rb FROM public.guard_movement_reports r\n     WHERE r.resulting_movement_id = v_id AND r.review_status = ''back_to_duty'' AND r.movement_type = ''request_back_to_duty'' AND r.guard_id = v_guard FOR UPDATE;\n    IF FOUND THEN\n      SELECT EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = v_rb.id AND u.cleared_at IS NULL) INTO v_hold;\n      IF v_hold THEN\n        RAISE EXCEPTION ''provenance_unverified'' USING ERRCODE = ''22023'', HINT = ''The request this order closed is held for a super-admin check; cancel the order after it is cleared.'';\n      END IF;\n      v_linked := jsonb_build_object(''id'', v_rb.id,\n        ''update'', jsonb_build_object(''review_status'', ''approved_back_to_duty'', ''reviewer_id'', v_uid, ''reviewed_at'', v_now, ''resulting_movement_id'', NULL,\n                                     ''prior_status'', COALESCE(NULLIF(btrim(v_rb.rbtd_leave_type, E'' \\t\\n\\r\\f\\x0B''), ''''), NULLIF(v_cur_status, ''''))),\n        ''audit'', jsonb_build_object(''from_status'', ''back_to_duty'', ''to_status'', ''approved_back_to_duty'', ''actor_id'', v_uid, ''actor_role'', public._gm_actor_role(), ''reason'', NULL));\n    END IF;\n  END IF;\n  v_payload := jsonb_build_object(\n    ''id'', v_id, ''from'', v_from, ''update'', v_upd, ''employee'', v_emp, ''linked'', v_linked,\n    ''audit'', jsonb_build_object(''from_status'', v_from, ''to_status'', v_to, ''actor_id'', v_uid, ''actor_role'', public._gm_actor_role(), ''reason'', v_reason));\n  BEGIN\n    v_ret := public.gm_commit_transition(v_payload);\n  EXCEPTION WHEN unique_violation THEN\n    IF v_linked IS NULL THEN RAISE; END IF;   -- a request was filed for the guard meanwhile: the one-open-request index refused the walk-back, retry without it\n    v_ret := public.gm_commit_transition(jsonb_set(v_payload, ''{linked}'', ''null''::jsonb)) || jsonb_build_object(''linked'', ''skipped'');\n  END;\n']
  ];
  i int;
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'guard_request_status_rules: gm_review_movement is missing (nothing changed)'; END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position('v_payload    jsonb;' IN v_src) > 0 THEN
    RAISE NOTICE 'guard_request_status_rules: gm_review_movement already walks the linked request back, skipping';
    RETURN;
  END IF;
  v_new := v_src;
  FOR i IN 1 .. array_length(v_edits, 1) LOOP
    IF (length(v_new) - length(replace(v_new, v_edits[i][1], ''))) <> length(v_edits[i][1]) THEN
      RAISE EXCEPTION 'guard_request_status_rules: gm_review_movement anchor % is absent or appears more than once (the body was edited since this file was written), nothing was touched', i;
    END IF;
    v_new := replace(v_new, v_edits[i][1], v_edits[i][2]);
    v_delta := v_delta + length(v_edits[i][2]) - length(v_edits[i][1]);
  END LOOP;
  IF length(v_new) - length(v_src) <> v_delta THEN
    RAISE EXCEPTION 'guard_request_status_rules: gm_review_movement byte delta is not the edits'' delta';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.gm_review_movement(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''public'', ''pg_temp'' SET lock_timeout TO ''5s'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_review_status_rules$;
REVOKE ALL ON FUNCTION public.gm_review_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_review_movement(jsonb) TO authenticated;

-- replay-ok: edits the body of a function this repo's own migrations define by anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_filer_guard_status_rules$
DECLARE
  v_oid    oid := to_regprocedure('public.guard_requests_filer_write_guard()');
  v_src    text;
  v_new    text;
  v_anchor constant text := 'AND NEW.cancelled_at IS NOT NULL AND NEW.cancelled_by IS NOT DISTINCT FROM v_uid';
  v_ins    constant text := E'AND NEW.cancelled_at IS NOT NULL AND NEW.cancelled_by IS NOT DISTINCT FROM v_uid\n                AND NEW.cancelled_actor_role IS NOT DISTINCT FROM ''admin''';
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'guard_request_status_rules: guard_requests_filer_write_guard is missing (nothing changed)'; END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'guard_request_status_rules: guard_requests_filer_write_guard already judges the cancel stamp, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'guard_request_status_rules: the guard_requests_filer_write_guard anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins);
  IF length(v_new) - length(v_src) <> length(v_ins) - length(v_anchor) THEN
    RAISE EXCEPTION 'guard_request_status_rules: the guard_requests_filer_write_guard byte delta is not the edit';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard() RETURNS %s LANGUAGE plpgsql SET search_path TO '''' AS %L',
                 pg_get_function_result(v_oid), v_new);
END
$replace_filer_guard_status_rules$;
REVOKE ALL ON FUNCTION public.guard_requests_filer_write_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_filer_write_guard() TO service_role;

-- replay-ok: edits the body of a function this repo's own migrations define by anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_revert_bound_status_rules$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_src    text;
  v_new    text;
  v_anchor constant text := 'v_arole := public._gm_actor_role(p_request_id);                   -- supervisor only for the request''s own filer, else admin';
  v_ins    constant text := 'v_arole := ''admin'';   -- owner decision 2026-12-13: an admin''s cancel is always stamped admin, whether or not they filed the request';
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'guard_request_status_rules: gm_revert_request_bound is missing (nothing changed)'; END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'guard_request_status_rules: gm_revert_request_bound already stamps the admin role, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'guard_request_status_rules: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins);
  IF length(v_new) - length(v_src) <> length(v_ins) - length(v_anchor) THEN
    RAISE EXCEPTION 'guard_request_status_rules: the gm_revert_request_bound byte delta is not the edit';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.gm_revert_request_bound(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '''' SET lock_timeout TO ''5s'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_revert_bound_status_rules$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- Postconditions: accumulate (typed appends), raise ONCE with the whole worklist.
DO $post_guard_request_status_rules$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
  r record;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.revert_awol_unverified(uuid)');
  IF position('gm_leave_restore_decision(v_guard, v_mv.prior_status, p_movement_id)' IN v_src) = 0 OR position('SET status = v_restore,' IN v_src) = 0 THEN problems := problems || format('revert_awol_unverified does not decide the restored status'); END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.gm_review_movement(jsonb)');
  IF position('''linked'', v_linked' IN v_src) = 0 OR position('v_to = ''cancelled'' AND v_m.movement_type = ''assignment_order''' IN v_src) = 0 THEN problems := problems || format('gm_review_movement does not walk the linked request back'); END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.guard_requests_filer_write_guard()');
  IF position('NEW.cancelled_actor_role IS NOT DISTINCT FROM ''admin''' IN v_src) = 0 THEN problems := problems || format('guard_requests_filer_write_guard does not judge the cancel stamp'); END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  IF position('v_arole := ''admin'';' IN v_src) = 0 THEN problems := problems || format('gm_revert_request_bound does not stamp the admin role'); END IF;
  FOR r IN SELECT * FROM (VALUES
      ('public.revert_awol_unverified(uuid)', true, ARRAY['search_path=public'], false, true),
      ('public.gm_review_movement(jsonb)', true, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], true, false),
      ('public.guard_requests_filer_write_guard()', false, ARRAY['search_path=""'], false, true),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', true, ARRAY['search_path=""', 'lock_timeout=5s'], true, false)) AS t(fn, definer, cfg, authed, svc) LOOP
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.fn)) IS DISTINCT FROM r.definer THEN problems := problems || format('%s: wrong security mode', r.fn); END IF;
    IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(r.fn)) IS DISTINCT FROM r.cfg THEN problems := problems || format('%s: SET list changed', r.fn); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.fn), 'EXECUTE') OR has_function_privilege('public', to_regprocedure(r.fn), 'EXECUTE') THEN problems := problems || format('%s: anon / PUBLIC can execute', r.fn); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.fn), 'EXECUTE') IS DISTINCT FROM r.authed THEN problems := problems || format('%s: authenticated EXECUTE is not as before', r.fn); END IF;
    IF has_function_privilege('service_role', to_regprocedure(r.fn), 'EXECUTE') IS DISTINCT FROM r.svc THEN problems := problems || format('%s: service_role EXECUTE is not as before', r.fn); END IF;
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'guard_request_status_rules: % postcondition(s) did not hold:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_guard_request_status_rules$;
