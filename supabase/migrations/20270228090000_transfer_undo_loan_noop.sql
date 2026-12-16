-- #241: undoing a transfer that never moved the guard no longer sends the kept loan's return store to the request's home store.
--
-- BEFORE (20270203100000, #3358): transfer A->B undone while the guard is on its ONE open loan B->C keeps the loan and repoints the loan's return store (guard_movement_reports.prior_detachment_id) from B (the transfer
-- movement's store) to A (the request's home store), then 20270223100000 (#216) repoints the licence ledger row to follow. That is right when the transfer really moved the guard A->B. It is wrong when the transfer
-- changed nothing: the guard already sat at B when it applied (a no-op transfer), so the guard never was at A and the loan's later return put the guard at a store it never worked at.
-- NOW: the repoint (and with it the ledger repoint that follows inside the same branch) happens only on positive proof that the transfer's movement moved the guard away from the home store: the movement row's own apply
-- snapshot shows prior_detachment_id = the request's home store AND prior_detachment_id differs from the movement's store. No proof (a no-op transfer, a legacy row with no snapshot, a guard that came from some other
-- store) leaves the loan alone: no repoint and no P0002 raise (that raise still fires only when the repoint should have happened). The undo otherwise proceeds exactly as before. This mirrors #225's licence-ledger proof (home -> store).
-- gm_transfer_undo_keeps_store (read-only, INVOKER) is unchanged: it only decides whether the guard's store is kept, which is still true here (the guard stays on the loan at C).
-- One anchored replacement of the live gm_revert_request_bound body (pg_get_functiondef: every SET, SECURITY mode and ACL carried), not a restatement: nothing else moves. No grant changes.
SET LOCAL lock_timeout = '5s';

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_loan_noop$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$        IF v_n = 1 AND v_tstore IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports y
$anc$;
  v_ins    constant text := $ins$        -- #241: only when the transfer's movement MOVED the guard from the home store (its own apply snapshot: prior store = the home store, and not its own store). A no-op transfer (the guard already sat at its store),
        -- a row with no snapshot or one that came from another store proves nothing about the home store: the loan keeps returning where it did (no repoint, no raise).
        IF v_n = 1 AND v_tstore IS NOT NULL
           AND EXISTS (SELECT 1 FROM public.guard_movement_reports pt
                        WHERE pt.id = v_mid AND pt.prior_detachment_id = v_rdet AND pt.prior_detachment_id IS DISTINCT FROM pt.detachment_id)
           AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports y
$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'transfer_undo_loan_noop: gm_revert_request_bound already holds the new gate, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'transfer_undo_loan_noop: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_ins);
  IF length(v_new) - length(v_def) <> length(v_ins) - length(v_anchor) THEN
    RAISE EXCEPTION 'transfer_undo_loan_noop: the gm_revert_request_bound byte delta is not the new gate';
  END IF;
  EXECUTE v_new;
END
$replace_loan_noop$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270203100000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $post_transfer_undo_loan_noop$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig constant text := 'public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)';
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'transfer_undo_loan_noop: % is missing', v_sig;
  END IF;
  IF position('AND pt.prior_detachment_id = v_rdet AND pt.prior_detachment_id IS DISTINCT FROM pt.detachment_id' IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig))) = 0 THEN problems := problems || format('%s does not hold its new gate', v_sig); END IF;
  IF position('UPDATE public.licence_applied_ops l SET prior_detachment_id = v_rdet' IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig))) = 0 THEN problems := problems || format('%s lost the #216 ledger repoint', v_sig); END IF;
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
    RAISE EXCEPTION E'transfer_undo_loan_noop: % postcondition(s) refused:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_transfer_undo_loan_noop$;
