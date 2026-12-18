-- #275: undoing a transfer while the guard stays on its one open loan now sends the loan's return store back to the home store whenever the transfer REALLY moved the guard into its store, not only when it moved the guard out of the home store.
--
-- BEFORE (20270301100000, #241 gate): the kept loan's return store (guard_movement_reports.prior_detachment_id) moves from the cancelled transfer's store B to the request's home store A only when the transfer's own licence ledger row
-- (licence_applied_ops: request, movement, prior store = A, applied store = B) proves the guard moved out of A. A guard who sat at another store X when the transfer A -> B applied (materialize_one_request has no drift check, so its
-- ledger row says prior X, applied B) did not pass that proof: the loan kept returning to B, the store of the transfer that was just cancelled, and no P0002 was raised.
-- That is the very outcome the #3358 raise exists to prevent (owner decision 2026-12-09: a kept loan's return store moves to the home store, the same store the undo uses without a loan).
-- NOW: the proof for the loan's return store is "a real store move INTO the transfer's store": the transfer's ledger row (same employee, request and movement) has applied store = the transfer's store AND a prior store different from it
-- (IS DISTINCT FROM, so a guard who had no store before and was placed at B also counts: that is a real move into B, and the undo without a loan puts such a guard at the home store too). The repoint target stays the home store A.
-- Unchanged on purpose: (1) a no-op transfer (it wrote no ledger row) and a status-only transfer (its row has prior store = applied store = B) still leave the loan alone with no repoint and no raise (#241); (2) the P0002 raise when
-- the repoint should happen but matches no loan stays; (3) a transfer with no ledger row at all (made before the ledger, or its superseded row pruned after 90 days) cannot be told from a no-op and stays as it was (the #274 trade-off);
-- (4) the loan's LICENCE LEDGER row (the #216 repoint in 20270223100000) keeps its stricter home -> store proof and is NOT widened: the owner-only ledger is what licence_grant_reversal_core reads to prove a return, and for a drifted
-- guard it never recorded home A. So the loan's later return to A is unprovable there and needs an override reason in enforce mode, exactly like the same undo without a loan (never a quiet pass).
-- One anchored replacement of the live gm_revert_request_bound body (pg_get_functiondef: every SET, SECURITY mode and ACL carried), swapping only the condition text and nothing after it. Nothing else moves. No grant changes.
SET LOCAL lock_timeout = '5s';

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_transfer_real_move$
DECLARE
  v_oid     oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_def     text;
  v_new     text;
  v_anchor1 constant text := $anc$AND pt.prior_detachment_id = v_rdet AND pt.applied_detachment_id = v_tstore FOR SHARE)$anc$;
  v_ins1    constant text := $ins$AND pt.applied_detachment_id = v_tstore AND pt.prior_detachment_id IS DISTINCT FROM v_tstore FOR SHARE)   -- #275: a real move into the transfer's store (prior store any other, or none), not only one out of the home store$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins1 IN v_def) > 0 THEN
    RAISE NOTICE 'transfer_undo_real_move: gm_revert_request_bound already holds the new condition, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor1, ''))) <> length(v_anchor1) THEN
    RAISE EXCEPTION 'transfer_undo_real_move: the #241 gate anchor is absent or appears more than once in gm_revert_request_bound (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor1, v_ins1);
  IF length(v_new) - length(v_def) <> length(v_ins1) - length(v_anchor1) THEN
    RAISE EXCEPTION 'transfer_undo_real_move: the gm_revert_request_bound byte delta is not the new condition';
  END IF;
  EXECUTE v_new;
END
$replace_transfer_real_move$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270203100000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $post_transfer_undo_real_move$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig constant text := 'public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)';
  v_src text;
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'transfer_undo_real_move: % is missing', v_sig;
  END IF;
  v_src := (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig));
  IF position('AND pt.applied_detachment_id = v_tstore AND pt.prior_detachment_id IS DISTINCT FROM v_tstore FOR SHARE)' IN v_src) = 0 THEN problems := problems || format('%s does not hold the new loan gate', v_sig); END IF;
  IF position('AND pt.prior_detachment_id = v_rdet AND pt.applied_detachment_id = v_tstore FOR SHARE)' IN v_src) > 0 THEN problems := problems || format('%s still holds the old loan gate', v_sig); END IF;
  IF position('AND t.prior_detachment_id = v_rdet AND t.applied_detachment_id = v_tstore AND t.superseded_by = l.id);' IN v_src) = 0 THEN problems := problems || format('%s lost the #216 home-to-store proof of the ledger repoint', v_sig); END IF;
  IF position('UPDATE public.licence_applied_ops l SET prior_detachment_id = v_rdet' IN v_src) = 0 THEN problems := problems || format('%s lost the #216 ledger repoint', v_sig); END IF;
  IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)) THEN problems := problems || format('%s lost SECURITY DEFINER', v_sig); END IF;
  IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)) IS NULL
     OR NOT ((SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)) @> ARRAY['search_path=""', 'lock_timeout=5s']) THEN
    problems := problems || format('%s lost a SET clause', v_sig);
  END IF;
  IF has_function_privilege('anon', to_regprocedure(v_sig), 'EXECUTE') THEN problems := problems || format('%s is executable by anon', v_sig); END IF;
  IF NOT has_function_privilege('authenticated', to_regprocedure(v_sig), 'EXECUTE') THEN problems := problems || format('%s authenticated EXECUTE is gone', v_sig); END IF;
  IF has_function_privilege('service_role', to_regprocedure(v_sig), 'EXECUTE') THEN problems := problems || format('%s is executable by service_role', v_sig); END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN problems := problems || format('%s is executable by PUBLIC', v_sig); END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'transfer_undo_real_move: % postcondition(s) refused:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_transfer_undo_real_move$;
