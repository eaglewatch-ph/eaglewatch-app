-- #3358 (owner decision 2026-12-09, plan 2026-12-10 part B; #3315's PR): a TRANSFER undone while the guard is on its one open LOAN keeps the loan, and the loan's return store follows.
--
-- BEFORE (20270129100000, limits (k) and (m)): transfer A->B, loan B->C, transfer cancelled / undone while the loan is open: the undo put the guard on duty at the home store A and dropped the loan from the guard's row
-- (the loan record stayed open with return store B; its next return was stamp-only). Keeping the loan alone would have been wrong too: the loan remembers B (the cancelled transfer's store) as its return store, so a later
-- manual or nightly gm_return_borrowed would have put the guard at B. The snapshot trigger (guard_movement_reports_snapshot_guard, 20270117100800 sec. 5b) refuses a session role that edit, hence the DEFINER undo.
-- NOW (two statements, same signatures, same grants, compatible with the live app: it already calls both functions, an extra answer = keep is handled by its existing "the store is kept" branches):
--   1. gm_transfer_undo_keeps_store: a THIRD arm (read-only, INVOKER as before): true when the guard's row is status borrowed at the loan's store, the guard has exactly ONE open loan (on_duty_borrowed, review_status borrowed,
--      applied, not returned), it was applied after the transfer's movement, it carries a prior state (status not borrowed) and its return store (prior_detachment_id) is the transfer's movement store (B), and the request names its
--      home store. Any other shape (two open loans, a loan returning elsewhere, a hand-written borrowed status with no loan) is not matched: today's answer. The status helper (gm_dayoff_restore_target, W2) then keeps
--      'borrowed' (the guard's status write is a no-op, branch (a) of the undo: employees stays status borrowed at C) because the newest recorded status write is the loan's own.
--   2. gm_revert_request_bound (SECURITY DEFINER, search_path ''): ONE anchored insertion, before the guarded request UPDATE (so the request-state race GM001 rolls it back with the rest). When the undo is a transfer, kept the
--      loan ('borrowed' kept AND the store helper's answer) and exactly ONE open loan of the guard exists whose return store is the transfer movement's store (and no later Assignment Order of the guard owns that store), the loan's prior_detachment_id is set to the request's home store A
--      (guard + loan rows locked, one row updated or P0002). No session-callable function can repoint a loan: no new function, no new EXECUTE. #3309's movement-UPDATE triggers do not fire on it (an open, applied loan; the
--      snapshot trigger passes a DEFINER owner). The later return lands at A: gm_return_borrowed restores status on_duty at prior_detachment_id once status is borrowed at the loan's store (what the undo leaves).
-- Employees row after the undo: status 'borrowed', detachment_id = the loan's store C (unchanged: only the no-op status write of branch (a)); the loan row: open, prior_detachment_id = A, everything else untouched.
-- Limit still true: the wrapper gm_revert_request_restoring_guard (INVOKER; owner / service_role only since 20270128140200, no app path) reads the same store helper but has no repoint: a call through it keeps the loan with the
-- return store B. The app never calls it.
-- md5(prosrc) before: gm_transfer_undo_keeps_store f3cbdb4c06eb5908a8b59499fa6c2cb6 (20270129100000), gm_revert_request_bound 505283a604b120d6e7d3d09796f0bcb9 (20270128140000 + 20270129100000's note block);
-- after: see the postcondition. Preconditions refuse (nothing changed) over any other body.
-- ROLLBACK (owner script, apply-after-merge file: no rollback file is shipped): CREATE OR REPLACE gm_transfer_undo_keeps_store with the 20270129100000 statement (restores f3cbdb4c...) and CREATE OR REPLACE
-- gm_revert_request_bound from its live body with the one block between the "#3358" comment and "-- the guarded UPDATE also holds" removed (restores 505283a6...); no data to restore (a repointed loan returns to A,
-- which is only wrong after a rollback: repoint it to the transfer's store by hand if the transfer is still approved).
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $pre_transfer_undo_keeps_loan$
DECLARE
  v_md5 text;
BEGIN
  IF to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)') IS NULL OR to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)') IS NULL
     OR to_regprocedure('public.gm_movement_applied_after(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION 'transfer_undo_keeps_loan: a function it builds on is missing (nothing changed)';
  END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)');
  IF v_md5 <> 'f3cbdb4c06eb5908a8b59499fa6c2cb6' THEN RAISE EXCEPTION 'transfer_undo_keeps_loan: gm_transfer_undo_keeps_store is not the 20270129100000 body (md5 %), nothing was touched', v_md5; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  IF v_md5 <> '505283a604b120d6e7d3d09796f0bcb9' THEN RAISE EXCEPTION 'transfer_undo_keeps_loan: gm_revert_request_bound is not the 20270129100000 body (md5 %), nothing was touched', v_md5; END IF;
  IF has_function_privilege('anon', 'public.gm_transfer_undo_keeps_store(uuid,uuid)', 'EXECUTE') OR has_function_privilege('anon', 'public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'transfer_undo_keeps_loan: a function has the wrong ACL (nothing changed)';
  END IF;
END
$pre_transfer_undo_keeps_loan$;

CREATE OR REPLACE FUNCTION public.gm_transfer_undo_keeps_store(p_guard_id uuid, p_request_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_requests n ON n.subject_guard_id = s.subject_guard_id AND n.id <> s.id AND n.request_type = 'transfer' AND n.status = 'approved'
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    nm.guard_id = p_guard_id AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    nm.id IS DISTINCT FROM s.materialized_movement_id
    AND    public.gm_movement_applied_after(nm.id, s.materialized_movement_id)
  ) OR EXISTS (
    -- #3291: a later standalone Movements-page Assignment Order set the guard's store after this transfer (a loan is the third arm below, #3358)
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_movement_reports x ON x.guard_id = s.subject_guard_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
    AND    x.id IS DISTINCT FROM s.materialized_movement_id
    AND    COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au                                  -- R1-B3: the entry's type at its apply event (a report retyped later, with no re-apply, set no store);
                     WHERE  au.movement_id = x.id                                                                       --        the CURRENT type only when no apply audit row exists (a row older than the audit)
                     AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                             OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                     ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) = 'assignment_order'
    AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
    AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
        OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
    AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
    AND    public.gm_movement_applied_after(x.id, s.materialized_movement_id)
  ) OR EXISTS (
    -- #3358 (owner decision 2026-12-09): the guard is on its ONE open loan (borrowed, unreturned, applied), taken after this transfer, whose return store is this transfer's store: the undo keeps the loan (and C), and
    -- gm_revert_request_bound repoints that loan's return store to the request's home store in the same transaction (this helper only reads; the repoint is the DEFINER undo's alone). Two open loans, a loan with another
    -- return store, a loan without a prior state or a guard row that does not match the loan (status borrowed at the loan's store) never match: today's answer.
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_movement_reports tm ON tm.id = s.materialized_movement_id AND tm.guard_id = s.subject_guard_id
    JOIN   public.employees e ON e.id = s.subject_guard_id
    JOIN   public.guard_movement_reports x ON x.guard_id = s.subject_guard_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    s.detachment_id IS NOT NULL AND tm.detachment_id IS NOT NULL
    AND    e.status = 'borrowed'
    AND    x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.applied_to_status AND x.returned_at IS NULL
    AND    x.prior_status IS NOT NULL AND x.prior_status <> 'borrowed'
    AND    x.prior_detachment_id IS NOT DISTINCT FROM tm.detachment_id
    AND    e.detachment_id = x.borrowed_to_detachment_id                                                                                 -- R1-B5: both sides non-null (two NULLs are no match)
    AND    public.gm_movement_applied_after(x.id, s.materialized_movement_id)
    AND    (SELECT count(*) FROM public.guard_movement_reports o
            WHERE  o.guard_id = p_guard_id AND o.movement_type = 'on_duty_borrowed' AND o.review_status = 'borrowed' AND o.applied_to_status AND o.returned_at IS NULL) = 1);
$function$;

REVOKE ALL ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) IS 'True when the request is a transfer of the guard and a later placement superseded it (#3116, #3291, #3358): another transfer of the guard is approved, its movement live and applied after this one, a later standalone Movements-page Assignment Order was applied after it, or the guard is on its ONE open loan (taken after this transfer, returning to the transfer''s store; gm_revert_request_bound repoints its return store to the home store in the same undo); the undo then keeps the guard store. SECURITY INVOKER, STABLE.';

-- the DEFINER undo repoints the one kept loan: one anchored insertion on the live body (the anchor must appear once, the byte delta is asserted, the new body goes to EXECUTE as an argument). SECURITY DEFINER and both SETs are
-- restated (proconfig is replaced, not merged); grants and the comment survive a CREATE OR REPLACE and are restated below.
-- replay-ok: edits the body of a function this repo's own migrations define by an anchored insertion; it names no production row and holds on a from-zero replay.
DO $replace_bound_transfer_undo_keeps_loan$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_src    text;
  v_new    text;
  v_anchor constant text := $anc$    -- the guarded UPDATE also holds what was validated above (status, guard, store, link, filer); no row raises GM001, which rolls the restore back$anc$;
  v_ins    constant text := $ins$    -- #3358 (owner decision 2026-12-09): a transfer undone while the guard stays on its ONE open loan ('borrowed' kept, and the store helper's loan arm holds): the loan's return store moves from the cancelled
    -- transfer's store to the home store in this same transaction, so the later manual or nightly return lands at home. The guard row is locked (above) and so are the guard's open loans; a guard with 0 or 2+ open loans, a loan
    -- returning elsewhere or one without a prior state is left alone (today's undo). This function is the only writer: the snapshot trigger passes its owner and refuses a session role.
    IF v_given AND v_keep AND v_dst = 'borrowed' AND v_rdet IS NOT NULL AND v_cs = 'borrowed' AND v_reply->>'status' = 'restored' THEN
      DECLARE
        v_loan uuid; v_tstore uuid;
      BEGIN
        SELECT t.detachment_id INTO v_tstore FROM public.guard_movement_reports t WHERE t.id = v_mid;
        PERFORM 1 FROM public.guard_movement_reports x
         WHERE x.guard_id = v_req.subject_guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.applied_to_status AND x.returned_at IS NULL
         ORDER BY x.id FOR UPDATE;
        SELECT count(*)::integer, (array_agg(x.id))[1] INTO v_n, v_loan FROM public.guard_movement_reports x
         WHERE x.guard_id = v_req.subject_guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.applied_to_status AND x.returned_at IS NULL;
        -- R1-B1: only when the loan arm is why the store is kept. Another placement (an Assignment Order: a standalone entry or a later transfer's movement) applied after the cancelled transfer owns the guard's store: the loan
        -- keeps returning there and is left alone. R2-B1: an entry is an Assignment Order by its type at its apply event (the same expression as the store helper's second arm: a report retyped later, with no re-apply, set no store).
        IF v_n = 1 AND v_tstore IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports y
                            WHERE y.guard_id = v_req.subject_guard_id AND y.id <> v_mid AND y.id <> v_loan
                            AND   COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au
                                            WHERE  au.movement_id = y.id
                                            AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                                    OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                                            ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = y.guard_id)) DESC NULLS LAST, au.id LIMIT 1), y.movement_type) = 'assignment_order'
                            AND   y.applied_to_status AND y.review_status NOT IN ('cancelled', 'withdrawn') AND public.gm_movement_applied_after(y.id, v_mid)) THEN
          UPDATE public.guard_movement_reports x SET prior_detachment_id = v_rdet
           WHERE x.id = v_loan AND x.prior_detachment_id = v_tstore AND x.prior_status IS NOT NULL AND x.prior_status <> 'borrowed'
             AND x.borrowed_to_detachment_id = v_cd AND public.gm_movement_applied_after(x.id, v_mid);   -- R1-B5: a loan with no destination never matches
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN RAISE EXCEPTION 'gm_revert_request_bound: the open loan to repoint was not updated' USING ERRCODE = 'P0002'; END IF;   -- R1-F1: the whole undo rolls back, never a kept loan still returning to the cancelled store
        END IF;
      END;
    END IF;

$ins$;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'transfer_undo_keeps_loan: gm_revert_request_bound already holds the loan block, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'transfer_undo_keeps_loan: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins || v_anchor);
  IF length(v_new) - length(v_src) <> length(v_ins) THEN
    RAISE EXCEPTION 'transfer_undo_keeps_loan: the gm_revert_request_bound byte delta is not the inserted block';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.gm_revert_request_bound(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '''' SET lock_timeout TO ''5s'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_bound_transfer_undo_keeps_loan$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270128140000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only.
DO $post_transfer_undo_keeps_loan$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('public.gm_transfer_undo_keeps_store(uuid,uuid)', 'ab8762093221b60521ccde7054416b11', false, ARRAY['search_path=public, pg_temp'], true, true),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', '5a2bf2bc33e190446f82596c0abc9ad1', true, ARRAY['search_path=""', 'lock_timeout=5s'], true, false)) AS v(sig, want, definer, cfg, auth_ok, svc_ok)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN problems := problems || format('%s is missing', r.sig); CONTINUE; END IF;
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig))) IS DISTINCT FROM r.want THEN problems := problems || format('%s body is not the expected one', r.sig); END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM r.definer THEN problems := problems || format('%s has the wrong security mode', r.sig); END IF;
    IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS NULL OR NOT ((SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) @> r.cfg) THEN problems := problems || format('%s lost a SET clause', r.sig); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.sig), 'EXECUTE') THEN problems := problems || format('%s is executable by anon', r.sig); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.auth_ok THEN problems := problems || format('%s authenticated EXECUTE is not %s', r.sig, r.auth_ok); END IF;
    IF has_function_privilege('service_role', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.svc_ok THEN problems := problems || format('%s service_role EXECUTE is not %s', r.sig, r.svc_ok); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = to_regprocedure(r.sig) AND a.grantee = 0) THEN problems := problems || format('%s is executable by PUBLIC', r.sig); END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('gm_transfer_undo_keeps_store', 'gm_revert_request_bound')) <> 2 THEN problems := problems || format('a function is overloaded or missing'); END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'transfer_undo_keeps_loan: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_transfer_undo_keeps_loan$;
