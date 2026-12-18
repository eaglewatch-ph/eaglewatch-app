-- #229: undoing a transfer while the guard is on a kept loan no longer leaves the licence ledger's chain pointing at the cancelled transfer's row.
--
-- BEFORE (20270223100000 #216, gated by 20270301100000 #241): transfer X->A (ledger row P: prior X, applied A), transfer A->B (row T: prior A, applied B; P.superseded_by = T), loan B->C (row L: prior B, applied C; T.superseded_by = L).
-- The undo of A->B while the guard is on the loan keeps the loan and repoints its return store, and the ledger row L, from B to A. P still says superseded_by = T, the row of the CANCELLED transfer. The loan's return to A is the exact inverse of L
-- (posting guard rule 2): it spends L and re-activates the row whose superseded_by = L.id and whose applied state equals the new state. Nothing names L, so nothing is re-activated, the guard has no live ledger row, and a later undo of
-- X->A with an expired licence in enforce mode is refused licence_unprovable (licence_grant_reversal_core proves an undo from the live row of that movement / request).
-- NOW: in the same branch, right after the #216 ledger repoint (so only when the #241 proof held: the transfer really moved the guard from the home store to its store), one statement takes the cancelled transfer's row T out of the chain:
-- the row P that T superseded (same guard, superseded, applied store = the home store, applied status = T's prior status, i.e. P ends exactly where T began) is now superseded_by the loan's row L, and T.superseded_by is cleared.
-- Then the loan's return to the home store re-activates P by rule 2, as if the transfer had never been there. "At most one row superseded_by L" still holds (the day-off release functions join pr.superseded_by = l.id and expect one predecessor).
-- No P (the transfer was the guard's first noted change, P was pruned after 90 days, P ends in another state: an unnoted rule-4 change came between, or P's own operation was undone since: its movement is gone, its request is no longer approved
-- and linked to that movement) changes nothing and raises nothing: the chain is left as it was.
-- One anchored replacement of the live gm_revert_request_bound body (pg_get_functiondef: every SET, SECURITY mode and ACL carried), not a restatement: nothing else moves. No grant changes.
SET LOCAL lock_timeout = '5s';

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_loan_predecessor$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$AND t.prior_detachment_id = v_rdet AND t.applied_detachment_id = v_tstore AND t.superseded_by = l.id);$anc$;
  v_ins    constant text := $ins$

          -- #229: the repoint above makes the cancelled transfer's row T (prior home, applied its store) disappear from the guard's real history, but the row P that T superseded still names T, so the loan's return to the home store
          -- (posting guard rule 2: spend the live row, re-activate the row whose superseded_by = it) re-activated nothing. Link P to the loan's row L instead and clear T's pointer, in ONE statement (a data-modifying CTE), so the chain
          -- is never half moved. Only this guard's live row L of this loan (already repointed to the home store), T proven by this request / movement / home -> store and superseded_by = L, and P superseded by T that ends in the home
          -- store with the status T began from AND whose own operation is still in force (the same test gm_revert_request_bound applies to a movement: applied, not cancelled / withdrawn; for a request row also the request is approved and
          -- still linked to that very movement). An undone P (movement deleted, request pending or re-approved with a new movement) keeps its stale superseded row, and relinking it would let the loan's return re-activate stale proof for
          -- licence_grant_reversal_core (it proves by request id alone). No such P: nothing changes, no raise.
          WITH lr AS (
            SELECT l.id FROM public.licence_applied_ops l
             WHERE l.employee_id = v_req.subject_guard_id AND l.superseded_at IS NULL AND l.movement_id = v_loan AND l.prior_detachment_id = v_rdet
          ), tr AS (
            SELECT t.id, t.prior_status, lr.id AS lid FROM public.licence_applied_ops t JOIN lr ON t.superseded_by = lr.id
             WHERE t.employee_id = v_req.subject_guard_id AND t.request_id = p_request_id AND t.movement_id = v_mid
               AND t.prior_detachment_id = v_rdet AND t.applied_detachment_id = v_tstore
          ), pr AS (
            SELECT p.id, tr.id AS tid, tr.lid FROM public.licence_applied_ops p JOIN tr ON p.superseded_by = tr.id
             WHERE p.employee_id = v_req.subject_guard_id AND p.superseded_at IS NOT NULL AND p.applied_detachment_id = v_rdet
               AND p.applied_status IS NOT DISTINCT FROM tr.prior_status
               AND (p.request_id IS NULL OR EXISTS (SELECT 1 FROM public.guard_requests pq
                     WHERE pq.id = p.request_id AND pq.status = 'approved' AND pq.materialized_movement_id = p.movement_id))
               AND (p.movement_id IS NULL OR EXISTS (SELECT 1 FROM public.guard_movement_reports pm
                     WHERE pm.id = p.movement_id AND pm.applied_to_status IS TRUE AND coalesce(pm.review_status, '') NOT IN ('cancelled', 'withdrawn')))
          ), up_p AS (
            UPDATE public.licence_applied_ops p SET superseded_by = pr.lid FROM pr WHERE p.id = pr.id RETURNING pr.tid
          )
          UPDATE public.licence_applied_ops t SET superseded_by = NULL FROM up_p WHERE t.id = up_p.tid;$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'loan_repoint_predecessor: gm_revert_request_bound already holds the new block, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'loan_repoint_predecessor: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_anchor || v_ins);
  IF length(v_new) - length(v_def) <> length(v_ins) THEN
    RAISE EXCEPTION 'loan_repoint_predecessor: the gm_revert_request_bound byte delta is not the new block';
  END IF;
  EXECUTE v_new;
END
$replace_loan_predecessor$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270203100000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $post_loan_repoint_predecessor$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig constant text := 'public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)';
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'loan_repoint_predecessor: % is missing', v_sig;
  END IF;
  IF position('UPDATE public.licence_applied_ops p SET superseded_by = pr.lid FROM pr WHERE p.id = pr.id RETURNING pr.tid' IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig))) = 0 THEN problems := problems || format('%s does not hold its new block', v_sig); END IF;
  IF position('UPDATE public.licence_applied_ops l SET prior_detachment_id = v_rdet' IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig))) = 0 THEN problems := problems || format('%s lost the #216 ledger repoint', v_sig); END IF;
  IF position('AND pt.prior_detachment_id = v_rdet AND pt.applied_detachment_id = v_tstore FOR SHARE)' IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig))) = 0 THEN problems := problems || format('%s lost the #241 gate', v_sig); END IF;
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
    RAISE EXCEPTION E'loan_repoint_predecessor: % postcondition(s) refused:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_loan_repoint_predecessor$;
