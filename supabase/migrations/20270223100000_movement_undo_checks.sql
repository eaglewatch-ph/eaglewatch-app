-- #214 / #215 / #216: three movement-undo checks.
--
-- 1. #214 guard_movement_resignation_sweep_applied() (20270114100400, its only definition): the commit check refused EVERY acknowledged -> cancelled auto-filed Resignation while the guard's status is terminal, so a
--    record-only Cancel of an OLD resignation could not be saved after the guard was rehired and left again. Now it refuses only when the cancel would leave the guard resigned BECAUSE of this movement: the guard's
--    latest employment episode is not closed with exit_movement_id naming ANOTHER movement. A NULL link, an open or missing episode, or a link naming this movement cannot prove a newer exit: still refused (fail closed).
-- 2. #215 gm_revert_movement (20270128110000) and bulk_undo_guard_movement_rows (20270129100000): the "record edited after apply" test read audit changed_at order (the START of the writing transaction). Now the form of
--    _gm_order_applied_clean: an audit update of the movement whose old and new rows both carry the movement's CURRENT applied_seq and whose changed_fields touch the keys each function already treats as material (an
--    apply-time snapshot that differs from the row now still counts); a row with no applied_seq (applied before the column existed) keeps the old changed_at rule, as each function's newer-movement probe does. Every other rule is unchanged.
-- 3. #216 gm_revert_request_bound (20270203100000's loan block): the undo of an A->B transfer while a B->C loan is open repoints the loan's prior store to A but left the licence ledger row (licence_applied_ops, owner-only) at B,
--    so a licence-enforced return of the loan to A was refused. The same DEFINER body now repoints that guard's live ledger row of that loan.
-- Bodies 2 and 3 are anchored replacements of the live body (pg_get_functiondef: every SET, SECURITY mode and ACL carried), not restatements: nothing else in them moves. No grant changes.
SET LOCAL lock_timeout = '5s';

-- ---- 1. the commit-time check ------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_resignation_sweep_applied()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claims  text := nullif(current_setting('request.jwt.claims', true), '');
  v_status  text;
  v_applied boolean;
  v_gstatus text;
  v_newer   boolean;
BEGIN
  IF v_claims IS NULL THEN RETURN NULL; END IF;   -- migrations / owner SQL, as the guard above
  IF NOT EXISTS (SELECT 1 FROM public.resignation_overdue_movement_log l WHERE l.movement_id = NEW.id) THEN RETURN NULL; END IF;
  -- the state at COMMIT, not at the event: an acknowledge undone later in the same transaction is judged by its final state
  SELECT m.review_status, m.applied_to_status INTO v_status, v_applied FROM public.guard_movement_reports m WHERE m.id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT e.status INTO v_gstatus FROM public.employees e WHERE e.id = NEW.guard_id;
  -- #214: the guard's terminal status belongs to a NEWER movement when the latest episode is closed and its exit movement is another one (fail closed: no link / no episode / this movement = not proven).
  -- The episode order alone is not trusted (start_date is admin-editable): the linked exit must be a live, applied movement of THIS guard applied AFTER this one by the apply sequence; a missing sequence on
  -- either side cannot prove it (refused). The link itself is written only by the movement and status-change functions (employee_episodes_exit_link_guard).
  SELECT coalesce((SELECT x.end_date IS NOT NULL AND x.exit_reason IS NOT NULL AND o.id IS NOT NULL
                     FROM public.employee_employment_episodes x
                     LEFT JOIN public.guard_movement_reports o
                       ON o.id = x.exit_movement_id AND o.id <> NEW.id AND o.guard_id = NEW.guard_id AND o.applied_to_status = true
                      AND o.review_status NOT IN ('cancelled', 'withdrawn') AND o.applied_seq IS NOT NULL AND OLD.applied_seq IS NOT NULL AND o.applied_seq > OLD.applied_seq
                    WHERE x.employee_id = NEW.guard_id
                    ORDER BY x.start_date DESC NULLS LAST, x.created_at DESC, x.id DESC LIMIT 1), false) INTO v_newer;
  IF (v_status = 'acknowledged' AND (v_applied IS NOT TRUE OR v_gstatus IS DISTINCT FROM 'resigned'))
     OR (v_status = 'cancelled' AND OLD.review_status = 'acknowledged' AND public.resignation_status_is_terminal(v_gstatus) AND NOT v_newer) THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_not_applied: An auto-filed Resignation must change the guard''s status in the same step — use Acknowledge on Guard Movement.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_movement_resignation_sweep_applied() FROM PUBLIC, anon, authenticated, service_role;   -- as 20270114100400: trigger-only

-- ---- 2. record edited after apply, by applied_seq ------------------------------------------------------------------------------------------------------------------
-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_gm_revert_movement_edited$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_movement(jsonb)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$    WITH a AS (SELECT au.op, au.changed_fields, au.old_row->>'applied_to_status' AS old_applied, au.new_row->>'applied_to_status' AS new_applied, au.new_row->>'movement_type' AS n_type, au.new_row->>'detachment_id' AS n_det,
                      au.new_row->>'borrowed_to_detachment_id' AS n_bor, au.new_row->>'guard_id' AS n_guard,
                      row_number() OVER (ORDER BY au.changed_at, CASE au.op WHEN 'insert' THEN 0 WHEN 'update' THEN 1 ELSE 2 END, au.id) AS rn FROM public.guard_movement_audit au WHERE au.movement_id = v_id),
         k AS (SELECT max(a.rn) AS rn FROM a WHERE (a.op = 'insert' AND a.new_applied = 'true') OR (a.op = 'update' AND a.old_applied IS DISTINCT FROM 'true' AND a.new_applied = 'true'))
    SELECT EXISTS (SELECT 1 FROM a, k WHERE a.rn >= k.rn AND a.op = 'update' AND a.old_applied = 'true'
                      AND (a.changed_fields && ARRAY['movement_type', 'guard_id'] OR (v_hasdet AND a.changed_fields && ARRAY['detachment_id', 'borrowed_to_detachment_id'])))
        OR EXISTS (SELECT 1 FROM a, k WHERE a.rn = k.rn AND (a.n_type IS DISTINCT FROM v_m.movement_type OR a.n_guard IS DISTINCT FROM v_guard::text
                      OR (v_hasdet AND (a.n_det IS DISTINCT FROM v_m.detachment_id::text OR a.n_bor IS DISTINCT FROM v_m.borrowed_to_detachment_id::text)))) INTO v_edited;$anc$;
  v_ins    constant text := $ins$    -- #215: "edited after apply" is decided by the applied_seq the audit rows carry (the form of _gm_order_applied_clean), never by their changed_at (the START of the writing transaction): a post-apply edit is an audit update of
    -- THIS movement whose old and new rows both carry its CURRENT applied_seq and whose changed_fields touch the material keys; an apply-time snapshot that differs from the row now still counts. No applied_seq: cannot be proven unedited.
    IF v_m.applied_seq IS NULL THEN
    WITH a AS (SELECT au.op, au.changed_fields, au.old_row->>'applied_to_status' AS old_applied, au.new_row->>'applied_to_status' AS new_applied, au.new_row->>'movement_type' AS n_type, au.new_row->>'detachment_id' AS n_det,
                      au.new_row->>'borrowed_to_detachment_id' AS n_bor, au.new_row->>'guard_id' AS n_guard,
                      row_number() OVER (ORDER BY au.changed_at, CASE au.op WHEN 'insert' THEN 0 WHEN 'update' THEN 1 ELSE 2 END, au.id) AS rn FROM public.guard_movement_audit au WHERE au.movement_id = v_id),
         k AS (SELECT max(a.rn) AS rn FROM a WHERE (a.op = 'insert' AND a.new_applied = 'true') OR (a.op = 'update' AND a.old_applied IS DISTINCT FROM 'true' AND a.new_applied = 'true'))
    SELECT EXISTS (SELECT 1 FROM a, k WHERE a.rn >= k.rn AND a.op = 'update' AND a.old_applied = 'true'
                      AND (a.changed_fields && ARRAY['movement_type', 'guard_id'] OR (v_hasdet AND a.changed_fields && ARRAY['detachment_id', 'borrowed_to_detachment_id'])))
        OR EXISTS (SELECT 1 FROM a, k WHERE a.rn = k.rn AND (a.n_type IS DISTINCT FROM v_m.movement_type OR a.n_guard IS DISTINCT FROM v_guard::text
                      OR (v_hasdet AND (a.n_det IS DISTINCT FROM v_m.detachment_id::text OR a.n_bor IS DISTINCT FROM v_m.borrowed_to_detachment_id::text)))) INTO v_edited;
    ELSE
      SELECT EXISTS (SELECT 1 FROM public.guard_movement_audit au WHERE au.movement_id = v_id AND au.op = 'update'
                        AND au.old_row->>'applied_seq' = v_m.applied_seq::text AND au.new_row->>'applied_seq' = v_m.applied_seq::text
                        AND (au.changed_fields && ARRAY['movement_type', 'guard_id'] OR (v_hasdet AND au.changed_fields && ARRAY['detachment_id', 'borrowed_to_detachment_id'])))
          OR EXISTS (SELECT 1 FROM public.guard_movement_audit au WHERE au.movement_id = v_id AND au.new_row->>'applied_to_status' = 'true' AND au.new_row->>'applied_seq' = v_m.applied_seq::text
                        AND (au.op = 'insert' OR (au.op = 'update' AND au.old_row->>'applied_seq' IS DISTINCT FROM v_m.applied_seq::text))
                        AND (au.new_row->>'movement_type' IS DISTINCT FROM v_m.movement_type OR au.new_row->>'guard_id' IS DISTINCT FROM v_guard::text
                             OR (v_hasdet AND (au.new_row->>'detachment_id' IS DISTINCT FROM v_m.detachment_id::text OR au.new_row->>'borrowed_to_detachment_id' IS DISTINCT FROM v_m.borrowed_to_detachment_id::text)))) INTO v_edited;
    END IF;$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'movement_undo_checks: gm_revert_movement already holds the new block, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'movement_undo_checks: the gm_revert_movement anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_ins);
  IF length(v_new) - length(v_def) <> length(v_ins) - length(v_anchor) THEN
    RAISE EXCEPTION 'movement_undo_checks: the gm_revert_movement byte delta is not the new block';
  END IF;
  EXECUTE v_new;
END
$replace_gm_revert_movement_edited$;

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_bulk_undo_edited$
DECLARE
  v_oid    oid := to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$        with a as (
          select au.op, au.changed_fields,
                 au.old_row->>'applied_to_status' as old_applied, au.new_row->>'applied_to_status' as new_applied,
                 au.new_row->>'movement_type' as n_type, au.new_row->>'detachment_id' as n_det, au.new_row->>'borrowed_to_detachment_id' as n_bor, au.new_row->>'guard_id' as n_guard,
                 row_number() over (order by au.changed_at, case au.op when 'insert' then 0 when 'update' then 1 else 2 end, au.id) as rn
            from public.guard_movement_audit au where au.movement_id = v_mid),
        k as (
          select max(a.rn) as rn from a
           where (a.op = 'insert' and a.new_applied = 'true') or (a.op = 'update' and a.old_applied is distinct from 'true' and a.new_applied = 'true'))
        select exists (select 1 from a, k where a.rn >= k.rn and a.op = 'update' and a.old_applied = 'true'
                          and (a.changed_fields && array['movement_type', 'guard_id']
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and a.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text))
                               or a.n_guard is distinct from v_guard::text))
          into v_moved;$anc$;
  v_ins    constant text := $ins$        -- #215: "edited after apply" by the applied_seq the audit rows carry, never by changed_at (the START of the writing transaction): a post-apply edit is an audit update of this movement whose old and new rows both carry its CURRENT
        -- applied_seq and whose changed_fields touch the material keys; an apply-time snapshot that differs from the row now still counts. A row with no applied_seq (legacy) keeps the old changed_at rule, as the newer-movement probe does.
        if v_seq is null then
        with a as (
          select au.op, au.changed_fields,
                 au.old_row->>'applied_to_status' as old_applied, au.new_row->>'applied_to_status' as new_applied,
                 au.new_row->>'movement_type' as n_type, au.new_row->>'detachment_id' as n_det, au.new_row->>'borrowed_to_detachment_id' as n_bor, au.new_row->>'guard_id' as n_guard,
                 row_number() over (order by au.changed_at, case au.op when 'insert' then 0 when 'update' then 1 else 2 end, au.id) as rn
            from public.guard_movement_audit au where au.movement_id = v_mid),
        k as (
          select max(a.rn) as rn from a
           where (a.op = 'insert' and a.new_applied = 'true') or (a.op = 'update' and a.old_applied is distinct from 'true' and a.new_applied = 'true'))
        select exists (select 1 from a, k where a.rn >= k.rn and a.op = 'update' and a.old_applied = 'true'
                          and (a.changed_fields && array['movement_type', 'guard_id']
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and a.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text))
                               or a.n_guard is distinct from v_guard::text))
          into v_moved;
        else
          select exists (select 1 from public.guard_movement_audit au where au.movement_id = v_mid and au.op = 'update'
                            and au.old_row->>'applied_seq' = v_seq::text and au.new_row->>'applied_seq' = v_seq::text
                            and (au.changed_fields && array['movement_type', 'guard_id']
                                 or (v_mtype in ('assignment_order', 'on_duty_borrowed') and au.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
              or exists (select 1 from public.guard_movement_audit au where au.movement_id = v_mid and au.new_row->>'applied_to_status' = 'true' and au.new_row->>'applied_seq' = v_seq::text
                            and (au.op = 'insert' or (au.op = 'update' and au.old_row->>'applied_seq' is distinct from v_seq::text))
                            and (au.new_row->>'movement_type' is distinct from v_mtype
                                 or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (au.new_row->>'detachment_id' is distinct from v_adet::text or au.new_row->>'borrowed_to_detachment_id' is distinct from v_bdet::text))
                                 or au.new_row->>'guard_id' is distinct from v_guard::text))
            into v_moved;
        end if;$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'movement_undo_checks: bulk_undo_guard_movement_rows already holds the new block, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'movement_undo_checks: the bulk_undo_guard_movement_rows anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_ins);
  IF length(v_new) - length(v_def) <> length(v_ins) - length(v_anchor) THEN
    RAISE EXCEPTION 'movement_undo_checks: the bulk_undo_guard_movement_rows byte delta is not the new block';
  END IF;
  EXECUTE v_new;
END
$replace_bulk_undo_edited$;
REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon;   -- as 20270129100000: authenticated and service_role keep EXECUTE
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO authenticated;

-- ---- 3. the licence ledger follows the repointed loan ---------------------------------------------------------------------------------------------------------------
-- replay-ok: edits the body of a function this repo's own migrations define by an anchored replacement; it names no production row and holds on a from-zero replay.
DO $replace_loan_ledger$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_def    text;
  v_new    text;
  v_anchor constant text := $anc$          IF v_rows = 0 THEN RAISE EXCEPTION 'gm_revert_request_bound: the open loan to repoint was not updated' USING ERRCODE = 'P0002'; END IF;   -- R1-F1: the whole undo rolls back, never a kept loan still returning to the cancelled store$anc$;
  v_ins    constant text := $ins$
          -- #216: the licence ledger's live row for this loan remembers the cancelled transfer's store as its prior store too (licence_grant_reversal_core compares a return's store with it): repoint it with the loan, so a licence-enforced
          -- return to the home store is provable. Only this guard's live row of this loan that still names the transfer's store, and only when the transfer's OWN ledger row proves it moved the guard home -> its store and was superseded by
          -- this loan's row (a transfer that posted nothing, the guard already at its store, wrote no row: the ledger is left alone and the return stays unprovable). No row (mode off, no ledger) is fine. This DEFINER function is the owner-side writer of the ledger.
          UPDATE public.licence_applied_ops l SET prior_detachment_id = v_rdet
           WHERE l.employee_id = v_req.subject_guard_id AND l.superseded_at IS NULL AND l.movement_id = v_loan AND l.prior_detachment_id = v_tstore
             AND EXISTS (SELECT 1 FROM public.licence_applied_ops t WHERE t.employee_id = l.employee_id AND t.request_id = p_request_id AND t.movement_id = v_mid
                            AND t.prior_detachment_id = v_rdet AND t.applied_detachment_id = v_tstore AND t.superseded_by = l.id);$ins$;
BEGIN
  v_def := pg_get_functiondef(v_oid);   -- header, every SET and SECURITY mode exactly as live: CREATE OR REPLACE restates them, grants and comment survive
  IF position(v_ins IN v_def) > 0 THEN
    RAISE NOTICE 'movement_undo_checks: gm_revert_request_bound already holds the new block, skipping';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'movement_undo_checks: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_def, v_anchor, v_anchor || v_ins);
  IF length(v_new) - length(v_def) <> length(v_ins) THEN
    RAISE EXCEPTION 'movement_undo_checks: the gm_revert_request_bound byte delta is not the new block';
  END IF;
  EXECUTE v_new;
END
$replace_loan_ledger$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270203100000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $post_movement_undo_checks$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('public.guard_movement_resignation_sweep_applied()', 'v_newer', false, false),
      ('public.gm_revert_movement(jsonb)', 'au.old_row->>''applied_seq'' = v_m.applied_seq::text', true, true),
      ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', 'au.old_row->>''applied_seq'' = v_seq::text', true, true),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', 'UPDATE public.licence_applied_ops l SET prior_detachment_id = v_rdet', true, true),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', 'AND t.prior_detachment_id = v_rdet AND t.applied_detachment_id = v_tstore AND t.superseded_by = l.id', true, true)) AS v(sig, needle, auth_ok, _x)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN problems := problems || format('%s is missing', r.sig); CONTINUE; END IF;
    IF position(r.needle IN (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig))) = 0 THEN problems := problems || format('%s does not hold its new block', r.sig); END IF;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) THEN problems := problems || format('%s lost SECURITY DEFINER', r.sig); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.sig), 'EXECUTE') THEN problems := problems || format('%s is executable by anon', r.sig); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.auth_ok THEN problems := problems || format('%s authenticated EXECUTE is not %s', r.sig, r.auth_ok); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = to_regprocedure(r.sig) AND a.grantee = 0) THEN problems := problems || format('%s is executable by PUBLIC', r.sig); END IF;
  END LOOP;
  IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)')) IS NULL
     OR NOT ((SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)')) @> ARRAY['search_path=""', 'lock_timeout=5s']) THEN
    problems := problems || format('gm_revert_request_bound lost a SET clause');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'movement_undo_checks: % postcondition(s) refused:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_movement_undo_checks$;
