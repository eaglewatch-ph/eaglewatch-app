-- #317: the comment above the loan gate inside gm_revert_request_bound says what the gate does since #275. COMMENT LINES ONLY: no statement, condition, grant or SET changes.
--
-- BEFORE: 20270301100000 (#241) put a comment block above the gate that repoints a kept loan's return store. 20270303100000 (#275) then widened the condition (any real move INTO the transfer's store, not only one out of the home
-- store) but replaced only the condition line, so the live body still said that a transfer from another store leaves the loan alone. It also said the movement and ledger repoints happen "together or not at all", but the
-- ledger repoint has its own, stricter proof (20270223100000 #216; the licence trade-off settled in 20270303100000, point 4), so the loan's return store can move while the ledger row stays.
-- NOW: the block states both. Whoever next edits this body by an anchored replacement reads the live text, so the text has to match the rule.
-- One anchored replacement of the live body (pg_get_functiondef: every SET, SECURITY mode and ACL carried). It refuses unless the body without its comment lines is identical before and after.
SET LOCAL lock_timeout = '5s';

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_gate_comment$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$        -- #241: only when the transfer MOVED the guard from the home store to its store: its own licence ledger row (written by every real status/store change, any licence mode) shows home -> store,
        -- the same proof #225/#216 use. A no-op transfer (the guard already sat at its store) wrote no row; a transfer from another store, or one whose superseded row was pruned, proves nothing about the home store:
        -- the loan keeps returning where it did (no repoint, no raise).
        -- FOR SHARE: the daily licence_posting_prune deletes ledger rows under FOR UPDATE SKIP LOCKED, so holding the row keeps it until this undo ends and the #216 ledger repoint below still finds it (movement and ledger repoint together or not at all).
$anc$;
  v_ins    constant text := $ins$        -- #241 / #275: only when the transfer really MOVED the guard into its store: its own licence ledger row (written by every real status/store change, any licence mode) shows a prior store different from the
        -- transfer's store: the home store, any other store, or none. The loan then returns to the home store, wherever the guard came from. A no-op transfer (the guard already sat at its store) wrote no row, a status-only
        -- transfer's row names its store on both sides, and a transfer with no row left (made before the ledger, or its superseded row pruned) cannot be told from a no-op: for those the loan keeps returning where it did (no repoint, no raise).
        -- The #216 ledger repoint below has its own, stricter proof on purpose: a home -> store row superseded by the loan's live ledger row, which still names the transfer's store. Where that does not hold (the guard came from another
        -- store or had none, or the loan has no such live row) only the loan's return store moves, never the ledger row.
        -- FOR SHARE: the daily licence_posting_prune deletes ledger rows under FOR UPDATE SKIP LOCKED, so holding the row keeps it until this undo ends: the prune cannot take it between this check and the #216 ledger repoint below, which reads the same row.
$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'transfer_undo_gate_comment: gm_revert_request_bound already holds the corrected comment, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) IS DISTINCT FROM length(v_anchor) THEN
    RAISE EXCEPTION 'transfer_undo_gate_comment: the #241 comment block is absent or appears more than once in gm_revert_request_bound (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_ins);
  -- comment-only: with every whole-line comment removed (flag n: ^ matches at each line start, a dot never crosses a line end) both texts are byte-identical
  IF regexp_replace(v_new, '^ *--.*' || chr(10), '', 'gn') IS DISTINCT FROM regexp_replace(v_def, '^ *--.*' || chr(10), '', 'gn') THEN
    RAISE EXCEPTION 'transfer_undo_gate_comment: the replacement would change more than comment lines, nothing was touched';
  END IF;
  EXECUTE v_new;
END
$replace_gate_comment$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270203100000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $post_transfer_undo_gate_comment$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig constant text := 'public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)';
  v_src text;
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    RAISE EXCEPTION 'transfer_undo_gate_comment: % is missing', v_sig;
  END IF;
  v_src := (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(v_sig));
  IF position('-- #241 / #275: only when the transfer really MOVED the guard into its store' IN v_src) = 0 THEN problems := problems || format('%s does not hold the corrected comment', v_sig); END IF;
  IF position('a transfer from another store, or one whose superseded row was pruned, proves nothing about the home store' IN v_src) > 0 THEN problems := problems || format('%s still holds the outdated comment', v_sig); END IF;
  IF position('AND pt.applied_detachment_id = v_tstore AND pt.prior_detachment_id IS DISTINCT FROM v_tstore FOR SHARE)' IN v_src) = 0 THEN problems := problems || format('%s lost the #275 loan gate', v_sig); END IF;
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
    RAISE EXCEPTION E'transfer_undo_gate_comment: % postcondition(s) refused:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_transfer_undo_gate_comment$;
