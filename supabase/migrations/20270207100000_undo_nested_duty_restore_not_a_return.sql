-- An undo of a movement that was filed over an Assignment Order's on-duty state is no return to duty for that order (#3402; limit (t) of 20270129100000).
--
-- BEFORE: roster vacation V, Assignment Order X (its own on-duty write is exempt), sick leave M2 filed over X's state (stored prior_status on_duty), M2 cancelled (it writes on_duty: a revert, no APPLY of its own),
-- X cancelled: gm_leave_restore_decision counted M2's cancel as "a return to duty after X was applied" and answered on_duty, so the roster vacation V was lost. The same through a bulk undo, a request undo
-- (gm_revert_request_bound: a vacation request materialized over X) and an AWOL revert, and one level deeper (sick M over V, X over M, M2 over X: cancel M2, X, then M).
-- NOW (plan v2 + v3 / v4 amendments, owner decisions of 2026-12-10: D1 / D1b judge by APPLY order, applied_seq STRICTLY greater; D3 out of scope, #3481; D4 legacy movements keep the bug; D5 the service-only wrapper
-- gm_revert_request_restoring_guard is left out, a pinned limit): ONE new table and six edited bodies, nothing else.
--   1. public.gm_undo_duty_restore (status_audit_id PK, guard_id, movement_id, applied_seq, writer): one row per on-duty write that an undo made for the movement it undid, IF that write is a nested undo (see 3). Owner-written
--      only (no INSERT / UPDATE / DELETE grant or policy for any session role); SELECT for authenticated (RLS: active admin tier, the shape of employees_status_audit) and service_role (bypasses RLS, needs the privilege).
--   2. gm_leave_restore_decision (reader, anchored edits, INVOKER / STABLE as before): arm `a` also reads the applied_seq of A (the reverted movement's latest stamped APPLY); in `rt` an on-duty row that is NOT an apply's own
--      write is ALSO not a return when a mark names exactly that audit row and the mark's applied_seq is STRICTLY above A's (a sibling predicate beside the apply exemption). A NULL A.aseq or an equal one exempts nothing.
--   3. the four writers that put a guard back on duty from a stored prior_status = on_duty (gm_commit_transition, bulk_undo_guard_movement_rows, gm_revert_request_bound, revert_awol_unverified) read the guard's status and its
--      newest employees_status_audit id under the guard row lock right BEFORE their own UPDATE and, right AFTER it, insert a mark only when that UPDATE made EXACTLY ONE new audit row of the guard, on_duty, with
--      old_status = the status read; the undone movement must carry applied_seq and a STAMPED apply event with that applied_seq (a movement applied between 20270109100240 and 20270129100000, or before, is never marked: D4).
--      The request undo proves "stored prior on_duty" from the ledger (guard_request_postings -> licence_applied_ops.prior_status) because materialize_one_request stores no prior_status on the movement; the bound and AWOL
--      writers also require the status read to equal the status the undone movement applied. A decision-substitution write (a stored leave replaced by on_duty) is never marked. Roster imports, crons and real returns write no mark.
--   4. licence_posting_prune (R1-B1): the request undo's evidence is the request's licence_applied_ops row; a store-only change can supersede that row and the daily prune deleted it 90 days later while the guard was still on the
--      vacation / day-off request, so the undo wrote its on-duty row with no mark. The prune now skips a ledger row that a guard_request_postings row still names (that row exists only while the request is approved and its
--      movement link is intact: the invalidation trigger drops it otherwise). Everything else about the prune (bounded 200, locking CTE, SECURITY DEFINER, service_role only) is unchanged.
-- NOT replaced: gm_note_leave_restore, gm_leave_still_held, gm_revert_request_restoring_guard (md5 asserted). Cutover: a writer already running the old body finishes unmarked (today's behaviour, the safe direction); on_duty
-- rows already on disk stay unmarked. The fix is inert where A has no decided verdict: every order applied before 2026-12-10 and some newer orders over a leave stint that began before that day (D4).
-- ONE transaction; the preflight accepts only the complete predecessor state (table absent, or kept by the rollback script) or the complete post-state (NOTICE, every edit skipped) and rejects anything mixed.
-- Rollback: the owner script beside the plan (md5-guarded: restores the six predecessor bodies; the table may stay, the old bodies ignore it).
SET LOCAL lock_timeout = '5s';

-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $pre_undo_nested_duty$
DECLARE
  r record;
  v_md5 text;
  n_old integer := 0;
  n_new integer := 0;
  v_tbl boolean := to_regclass('public.gm_undo_duty_restore') IS NOT NULL;
  v_state text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('public.gm_leave_restore_decision(uuid,text,uuid)', '96fbaa40c6b36f0d138f8dc8cc0a4898', '8a0abae334a724fe3fa6e2ba8808c2a9'),
      ('public.gm_commit_transition(jsonb)', '684d4866deb96384d49fe99c6bc0da22', '35448e88dd7009f3256a03e376d94c30'),
      ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', 'a0ac0ccf3dd50f732bf3f724e985c148', '072c6b0e3aee764453ac43a77e40b8fd'),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', '5a2bf2bc33e190446f82596c0abc9ad1', '96249c47db6f10410314b8b25ff9d936'),
      ('public.revert_awol_unverified(uuid)', '56e92bb4555ff2aaccc61952ae6c437f', '0dfa3fd0dc3485821ea3de64c6ba7b9d'),
      ('public.licence_posting_prune()', '14d12d79a4c68bd2417053000244d3e0', '34d579cd813dd8ae80429bb98954bf22')) AS t(sig, old_md5, new_md5)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN RAISE EXCEPTION 'undo_nested_duty: % is missing (nothing changed)', r.sig; END IF;
    v_md5 := md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig)));
    IF v_md5 = r.old_md5 THEN n_old := n_old + 1;
    ELSIF v_md5 = r.new_md5 THEN n_new := n_new + 1;
    ELSE RAISE EXCEPTION 'undo_nested_duty: % is neither the predecessor body nor this change''s body (md5 %), nothing was touched', r.sig, v_md5; END IF;
  END LOOP;
  IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_note_leave_restore(uuid,text,text,uuid,text)'))) <> 'c6f802aceb2615bf87237e1f7a33f6ed'
     OR md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_leave_still_held(uuid,text,uuid)'))) <> 'c8861c59f4d6cd044579891ef92d54a5'
     OR md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'))) <> 'd1c0aead289cb0546dd2f32afe4f4c1f' THEN
    RAISE EXCEPTION 'undo_nested_duty: a function this change does not edit is not the expected body, nothing was touched';
  END IF;
  IF n_old = 6 AND NOT v_tbl THEN v_state := 'clean';
  ELSIF n_old = 6 AND v_tbl THEN v_state := 'retained';   -- the rollback script keeps the table; the postcondition re-verifies its shape, owner, ACL and policy
  ELSIF n_new = 6 AND v_tbl THEN v_state := 'post';
  ELSE RAISE EXCEPTION 'undo_nested_duty: mixed state (% old bodies, % new bodies, table %), nothing was touched', n_old, n_new, v_tbl; END IF;
  PERFORM set_config('undo_nested_duty.state', v_state, true);
  IF v_state = 'post' THEN RAISE NOTICE 'undo_nested_duty: already applied, every edit is skipped'; END IF;
END
$pre_undo_nested_duty$;

-- 1. the mark table (idempotent; the postcondition verifies the final shape, owner, ACL and policy in every state)
CREATE TABLE IF NOT EXISTS public.gm_undo_duty_restore (
  status_audit_id bigint PRIMARY KEY,
  guard_id        uuid NOT NULL,
  movement_id     uuid NOT NULL,
  applied_seq     bigint NOT NULL,
  writer          text NOT NULL CHECK (writer IN ('commit_transition', 'bulk_undo', 'request_undo', 'awol_revert')),
  noted_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.gm_undo_duty_restore ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gm_undo_duty_restore FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.gm_undo_duty_restore TO authenticated, service_role;
COMMENT ON TABLE public.gm_undo_duty_restore IS '#3402: one row per on-duty write an undo made for a movement that was filed over a guard on duty (stored prior_status on_duty): the employees_status_audit row it wrote (status_audit_id), the undone movement and the applied_seq of the application that was undone. gm_leave_restore_decision does not count that write as a return to duty for a movement applied EARLIER (applied_seq strictly lower). No foreign keys: the movement may be deleted by the undo itself. Written only by the four undo writers (owner); sessions read it (admin tier by RLS, service_role by privilege).';
-- replay-ok: creates a policy of the table made above; it names no production row and holds on a from-zero replay.
DO $policy_undo_nested_duty$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.gm_undo_duty_restore'::regclass AND polname = 'gm_undo_duty_restore: admin select') THEN
    CREATE POLICY "gm_undo_duty_restore: admin select" ON public.gm_undo_duty_restore FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
  END IF;
END
$policy_undo_nested_duty$;

-- 2 / 3. the reader and the four writers, by ANCHORED INSERTION on the body in the catalog: each anchor must appear exactly once, the byte delta must equal the insertions, the new body is passed to format() as an
-- ARGUMENT, every SET is restated (proconfig is replaced, not merged); grants, owner and comment survive CREATE OR REPLACE. A body that already holds its insertions is skipped; a body holding some of them raises.
-- replay-ok: edits the bodies of functions this repo's own migrations define by anchored insertion; it names no production row and holds on a from-zero replay.
DO $edit_undo_nested_duty$
DECLARE
  r record;
  e jsonb;
  v_oid oid;
  v_src text;
  v_new text;
  v_anchor text;
  v_ins text;
  v_total integer;
  v_present integer;
BEGIN
  IF current_setting('undo_nested_duty.state', true) = 'post' THEN RETURN; END IF;
  FOR r IN SELECT * FROM (VALUES
    ('public.gm_leave_restore_decision(uuid,text,uuid)', 'LANGUAGE sql STABLE SET search_path TO ''public'', ''pg_temp''', jsonb_build_array(
      jsonb_build_object('a', $a$SELECT au.leave_source AS src, au.status_seq AS sseq$a$, 'after', true,
        'i', $i$, (au.new_row->>'applied_seq')::bigint AS aseq$i$),
      jsonb_build_object('a', $a$WHEN 'request_back_to_duty' THEN NULL ELSE e.new_row->>'movement_type' END)$a$, 'after', true,
        'i', $i$
              -- #3402: an undo's on-duty write that a mark names, for a movement applied AFTER A (applied_seq strictly above A's), is no return to duty for A (a sibling of the apply exemption above)
              AND   NOT EXISTS (SELECT 1 FROM public.gm_undo_duty_restore u WHERE u.status_audit_id = sa.id AND u.guard_id = p_guard_id AND u.applied_seq > (SELECT a.aseq FROM a))$i$))),
    ('public.gm_commit_transition(jsonb)', 'LANGUAGE plpgsql SET search_path TO ''public'', ''pg_temp'' SET lock_timeout TO ''5s''', jsonb_build_array(
      jsonb_build_object('a', E'BEGIN\n  IF p IS NULL OR jsonb_typeof(p) <> ''object'' THEN', 'after', false,
        'i', $i$  v_um_pre_status text;   -- #3402: the guard's status just before this call's own status write
  v_um_pre_max    bigint;   -- #3402: the guard's newest employees_status_audit id just before it; NULL = this write is not a candidate for a nested-undo mark
  v_um_seq        bigint;   -- #3402: the applied_seq of the movement being undone
$i$),
      jsonb_build_object('a', E'    UPDATE public.employees e SET\n', 'after', false,
        'i', $i$    -- #3402: the evidence for the nested-undo mark below, read under the guard's row lock right BEFORE this call's own status write: an undo of a movement filed while the guard was on duty (stored prior on_duty)
    -- that writes on_duty again; gm_leave_restore_decision does not count that write as a return to duty for a movement applied EARLIER (gm_undo_duty_restore). Only a stamped apply with that applied_seq counts (D4).
    v_um_pre_max := NULL;
    IF v_reverting AND v_preprior = 'on_duty' AND v_emp ? 'status' AND v_emp->>'status' = 'on_duty' THEN
      SELECT r.applied_seq INTO v_um_seq FROM public.guard_movement_reports r WHERE r.id = v_id;
      IF v_um_seq IS NOT NULL AND EXISTS (SELECT 1 FROM public.guard_movement_audit a
                                           WHERE a.movement_id = v_id AND a.status_seq IS NOT NULL AND (a.new_row->>'applied_seq')::bigint = v_um_seq
                                           AND   COALESCE(a.new_row, a.old_row)->>'guard_id' = v_emp->>'id'
                                           AND   ((a.op = 'insert' AND a.new_row->>'applied_to_status' = 'true')
                                                  OR (a.op = 'update' AND a.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND a.new_row->>'applied_to_status' = 'true'))) THEN
        SELECT e2.status, (SELECT COALESCE(max(s.id), 0) FROM public.employees_status_audit s WHERE s.employee_id = e2.id) INTO v_um_pre_status, v_um_pre_max
          FROM public.employees e2 WHERE e2.id = (v_emp->>'id')::uuid;
        IF v_um_pre_status IS NOT DISTINCT FROM 'on_duty' THEN v_um_pre_max := NULL; END IF;
      END IF;
    END IF;
$i$),
      jsonb_build_object('a', E'      PERFORM public.gm_note_leave_restore((v_emp->>''id'')::uuid, v_emp->>''status'', v_wsrc, v_id, ''commit_transition'');\n    END IF;\n', 'after', true,
        'i', $i$    -- #3402: the mark: this UPDATE made exactly ONE new audit row of the guard, on_duty, from the status read before it
    IF v_um_pre_max IS NOT NULL THEN
      INSERT INTO public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer)
      SELECT s.id, s.employee_id, v_id, v_um_seq, 'commit_transition'
        FROM public.employees_status_audit s
       WHERE s.employee_id = (v_emp->>'id')::uuid AND s.id > v_um_pre_max AND s.new_status = 'on_duty' AND s.old_status IS NOT DISTINCT FROM v_um_pre_status
         AND (SELECT count(*) FROM public.employees_status_audit x WHERE x.employee_id = (v_emp->>'id')::uuid AND x.id > v_um_pre_max) = 1
      ON CONFLICT (status_audit_id) DO NOTHING;
    END IF;
$i$))),
    ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', 'LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''public'', ''pg_temp'' SET lock_timeout TO ''5s''', jsonb_build_array(
      jsonb_build_object('a', E'begin\n  perform public._gm_require(''deployment_edit'');', 'after', false,
        'i', $i$  v_um_pre_status text;   -- #3402: the guard's status just before the restore write
  v_um_pre_max bigint;      -- #3402: the guard's newest employees_status_audit id just before it; NULL = not a candidate for a nested-undo mark
$i$),
      jsonb_build_object('a', E'    if v_prior_status is not null then\n      if o_unassigned then\n', 'after', false,
        'i', $i$    -- #3402: the evidence for the nested-undo mark (see gm_commit_transition): the stored prior is on_duty (no decision substitution: v_wnote is false), the movement carries a stamped applied_seq, the guard is not on duty yet
    v_um_pre_max := null;
    if v_guard is not null and v_prior_status = 'on_duty' and not v_wnote and v_seq is not null
       and exists (select 1 from public.guard_movement_audit a
                    where a.movement_id = v_mid and a.status_seq is not null and (a.new_row->>'applied_seq')::bigint = v_seq and coalesce(a.new_row, a.old_row)->>'guard_id' = v_guard::text
                    and   ((a.op = 'insert' and a.new_row->>'applied_to_status' = 'true')
                           or (a.op = 'update' and a.old_row->>'applied_to_status' is distinct from 'true' and a.new_row->>'applied_to_status' = 'true'))) then
      select e2.status, (select coalesce(max(s.id), 0) from public.employees_status_audit s where s.employee_id = e2.id) into v_um_pre_status, v_um_pre_max from public.employees e2 where e2.id = v_guard;
      if v_um_pre_status is not distinct from 'on_duty' then v_um_pre_max := null; end if;
    end if;
$i$),
      jsonb_build_object('a', E'    -- R13: the leave written back carries its own reason, tied to the status row just written (before the movement delete below)\n', 'after', false,
        'i', $i$    -- #3402: the mark: the restore made exactly ONE new audit row of the guard, on_duty, from the status read before it
    if v_um_pre_max is not null then
      insert into public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer)
      select s.id, s.employee_id, v_mid, v_seq, 'bulk_undo'
        from public.employees_status_audit s
       where s.employee_id = v_guard and s.id > v_um_pre_max and s.new_status = 'on_duty' and s.old_status is not distinct from v_um_pre_status
         and (select count(*) from public.employees_status_audit x where x.employee_id = v_guard and x.id > v_um_pre_max) = 1
      on conflict (status_audit_id) do nothing;
    end if;

$i$))),
    ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', 'LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '''' SET lock_timeout TO ''5s''', jsonb_build_array(
      jsonb_build_object('a', E'BEGIN\n  PERFORM public._gm_require(''deployment_edit'');', 'after', false,
        'i', $i$  v_um_pre_status text; v_um_pre_max bigint; v_um_seq bigint; v_um_lprior text; v_um_lstat text;   -- #3402: see the evidence block before the restore
$i$),
      jsonb_build_object('a', E'    IF v_dst IS NOT NULL AND (v_req.request_type <> ''transfer'' OR v_keep) THEN\n', 'after', false,
        'i', $i$    -- #3402: the evidence for the nested-undo mark, read BEFORE the restore and before the guarded request UPDATE (which invalidates the posting row). The movement carries no prior_status (materialize_one_request),
    -- so the ledger proves the status it was posted over: the posting row of this request and movement joined to its licence_applied_ops row (prior_status = the real OLD status). Only the duty path (v_dst IS NULL) writes on_duty.
    v_um_pre_max := NULL;
    IF v_dst IS NULL THEN
      SELECT l.prior_status, l.applied_status INTO v_um_lprior, v_um_lstat
        FROM public.guard_request_postings p JOIN public.licence_applied_ops l ON l.id = p.ledger_op_id
       WHERE p.request_id = p_request_id AND p.movement_id = v_mid AND p.employee_id = v_req.subject_guard_id
         AND l.employee_id = v_req.subject_guard_id AND l.movement_id = v_mid AND l.request_id = p_request_id;
      SELECT m.applied_seq INTO v_um_seq FROM public.guard_movement_reports m WHERE m.id = v_mid;
      IF v_um_lprior = 'on_duty' AND v_um_seq IS NOT NULL AND EXISTS (SELECT 1 FROM public.guard_movement_audit a
                                                                       WHERE a.movement_id = v_mid AND a.status_seq IS NOT NULL AND (a.new_row->>'applied_seq')::bigint = v_um_seq
                                                                       AND   COALESCE(a.new_row, a.old_row)->>'guard_id' = v_req.subject_guard_id::text
                                                                       AND   ((a.op = 'insert' AND a.new_row->>'applied_to_status' = 'true')
                                                                              OR (a.op = 'update' AND a.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND a.new_row->>'applied_to_status' = 'true'))) THEN
        SELECT e2.status, (SELECT COALESCE(max(s.id), 0) FROM public.employees_status_audit s WHERE s.employee_id = e2.id) INTO v_um_pre_status, v_um_pre_max
          FROM public.employees e2 WHERE e2.id = v_req.subject_guard_id;
        -- the guard must still show the status the movement applied, and not be on duty already
        IF v_um_pre_status IS NOT DISTINCT FROM 'on_duty' OR v_um_pre_status IS DISTINCT FROM v_um_lstat THEN v_um_pre_max := NULL; END IF;
      END IF;
    END IF;
$i$),
      jsonb_build_object('a', E'    IF v_dst IS NULL AND v_reply->>''status'' = ''restored'' THEN v_reply := v_reply || jsonb_build_object(''restored_status'', ''on_duty''); END IF;\n', 'after', true,
        'i', $i$    -- #3402: the mark (inside the block the GM001 handler rolls back with the restore): the restore made exactly ONE new audit row of the guard, on_duty, from the status read before it
    IF v_um_pre_max IS NOT NULL AND v_reply->>'status' = 'restored' THEN
      INSERT INTO public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer)
      SELECT s.id, s.employee_id, v_mid, v_um_seq, 'request_undo'
        FROM public.employees_status_audit s
       WHERE s.employee_id = v_req.subject_guard_id AND s.id > v_um_pre_max AND s.new_status = 'on_duty' AND s.old_status IS NOT DISTINCT FROM v_um_pre_status
         AND (SELECT count(*) FROM public.employees_status_audit x WHERE x.employee_id = v_req.subject_guard_id AND x.id > v_um_pre_max) = 1
      ON CONFLICT (status_audit_id) DO NOTHING;
    END IF;
$i$))),
    ('public.revert_awol_unverified(uuid)', 'LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''public''', jsonb_build_array(
      jsonb_build_object('a', E'BEGIN\n  -- employee FIRST', 'after', false,
        'i', $i$  v_um_pre_status text;   -- #3402: see the evidence block before the restore
  v_um_pre_max    bigint;
  v_um_seq        bigint;
$i$),
      jsonb_build_object('a', '  PERFORM public.licence_grant_reversal_core(p_movement_id, NULL, v_mv.guard_id,', 'after', false,
        'i', $i$  -- #3402: the evidence for the nested-undo mark, read under the guard's row lock BEFORE the restore: an AWOL filed over a guard on duty (stored prior on_duty), applied with a stamped applied_seq, the guard still on AWOL
  v_um_pre_max := NULL;
  IF v_mv.prior_status = 'on_duty' THEN
    SELECT m.applied_seq INTO v_um_seq FROM guard_movement_reports m WHERE m.id = p_movement_id;
    IF v_um_seq IS NOT NULL AND EXISTS (SELECT 1 FROM public.guard_movement_audit a
                                         WHERE a.movement_id = p_movement_id AND a.status_seq IS NOT NULL AND (a.new_row->>'applied_seq')::bigint = v_um_seq
                                         AND   COALESCE(a.new_row, a.old_row)->>'guard_id' = v_mv.guard_id::text
                                         AND   ((a.op = 'insert' AND a.new_row->>'applied_to_status' = 'true')
                                                OR (a.op = 'update' AND a.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND a.new_row->>'applied_to_status' = 'true'))) THEN
      SELECT e2.status, (SELECT COALESCE(max(s.id), 0) FROM public.employees_status_audit s WHERE s.employee_id = e2.id) INTO v_um_pre_status, v_um_pre_max FROM public.employees e2 WHERE e2.id = v_mv.guard_id;
      IF v_um_pre_status IS DISTINCT FROM 'awol_unverified' THEN v_um_pre_max := NULL; END IF;   -- the status apply_awol_unverified writes; also excludes a guard already on duty
    END IF;
  END IF;
$i$),
      jsonb_build_object('a', E'  DELETE FROM guard_movement_reports WHERE id = p_movement_id;\n', 'after', false,
        'i', $i$  -- #3402: the mark: the restore made exactly ONE new audit row of the guard, on_duty, from the status read before it
  IF v_um_pre_max IS NOT NULL THEN
    INSERT INTO public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer)
    SELECT s.id, s.employee_id, p_movement_id, v_um_seq, 'awol_revert'
      FROM public.employees_status_audit s
     WHERE s.employee_id = v_mv.guard_id AND s.id > v_um_pre_max AND s.new_status = 'on_duty' AND s.old_status IS NOT DISTINCT FROM v_um_pre_status
       AND (SELECT count(*) FROM public.employees_status_audit x WHERE x.employee_id = v_mv.guard_id AND x.id > v_um_pre_max) = 1
    ON CONFLICT (status_audit_id) DO NOTHING;
  END IF;

$i$))),
    ('public.licence_posting_prune()', 'LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO ''public'', ''pg_temp''', jsonb_build_array(
      jsonb_build_object('a', $a$l.superseded_at < now() - interval '90 days'$a$, 'after', true,
        'i', $i$
       -- #3402: a row a live request posting still names is the undo's evidence (gm_revert_request_bound reads its prior_status): it stays until the posting goes
       AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings p WHERE p.ledger_op_id = l.id)
      $i$)))
  ) AS t(sig, attrs, edits)
  LOOP
    v_oid := to_regprocedure(r.sig);
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
    v_total := jsonb_array_length(r.edits);
    SELECT count(*) INTO v_present FROM jsonb_array_elements(r.edits) x WHERE position((x.value->>'i') IN v_src) > 0;
    IF v_present = v_total THEN RAISE NOTICE 'undo_nested_duty: % already holds its insertions, skipping', r.sig; CONTINUE; END IF;
    IF v_present <> 0 THEN RAISE EXCEPTION 'undo_nested_duty: % holds only some of the insertions, nothing was touched', r.sig; END IF;
    v_new := v_src;
    FOR e IN SELECT x.value FROM jsonb_array_elements(r.edits) x LOOP
      v_anchor := e->>'a';
      v_ins := e->>'i';
      IF (length(v_new) - length(replace(v_new, v_anchor, ''))) <> length(v_anchor) THEN
        RAISE EXCEPTION 'undo_nested_duty: an anchor of % is absent or appears more than once (the body was edited since this file was written), nothing was touched', r.sig;
      END IF;
      v_new := replace(v_new, v_anchor, CASE WHEN (e->>'after')::boolean THEN v_anchor || v_ins ELSE v_ins || v_anchor END);
    END LOOP;
    IF length(v_new) - length(v_src) <> (SELECT sum(length(x.value->>'i')) FROM jsonb_array_elements(r.edits) x) THEN
      RAISE EXCEPTION 'undo_nested_duty: the byte delta of % is not the inserted text', r.sig;
    END IF;
    EXECUTE format('CREATE OR REPLACE FUNCTION %s(%s) RETURNS %s %s AS %L',
                   regexp_replace(r.sig, '\(.*$', ''), pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), r.attrs, v_new);
  END LOOP;
END
$edit_undo_nested_duty$;

-- Postcondition: counts and catalog only, accumulated, raised once.
-- replay-ok: reads the catalog only.
DO $post_undo_nested_duty$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_owner oid;
  v_sp text;
  v_qual text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('public.gm_leave_restore_decision(uuid,text,uuid)', '8a0abae334a724fe3fa6e2ba8808c2a9', false, ARRAY['search_path=public, pg_temp'], true, true),
      ('public.gm_commit_transition(jsonb)', '35448e88dd7009f3256a03e376d94c30', false, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], false, false),
      ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', '072c6b0e3aee764453ac43a77e40b8fd', true, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], true, true),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', '96249c47db6f10410314b8b25ff9d936', true, ARRAY['search_path=""', 'lock_timeout=5s'], true, false),
      ('public.revert_awol_unverified(uuid)', '0dfa3fd0dc3485821ea3de64c6ba7b9d', true, ARRAY['search_path=public'], false, true),
      ('public.licence_posting_prune()', '34d579cd813dd8ae80429bb98954bf22', true, ARRAY['search_path=public, pg_temp'], false, true),
      ('public.gm_note_leave_restore(uuid,text,text,uuid,text)', 'c6f802aceb2615bf87237e1f7a33f6ed', true, ARRAY['search_path=public, pg_temp'], true, true),
      ('public.gm_leave_still_held(uuid,text,uuid)', 'c8861c59f4d6cd044579891ef92d54a5', false, ARRAY['search_path=public, pg_temp'], true, true),
      ('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)', 'd1c0aead289cb0546dd2f32afe4f4c1f', false, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], false, true))
      AS t(sig, want, definer, cfg, auth_ok, svc_ok)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN problems := problems || format('%s is missing', r.sig); CONTINUE; END IF;
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig))) IS DISTINCT FROM r.want THEN
      problems := problems || format('%s body is not the expected one (md5 %s)', r.sig, md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig))));
    END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM r.definer THEN problems := problems || format('%s has the wrong security mode', r.sig); END IF;
    IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS NULL OR NOT ((SELECT p.proconfig FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) @> r.cfg) THEN problems := problems || format('%s lost a SET clause', r.sig); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.sig), 'EXECUTE') THEN problems := problems || format('%s is executable by anon', r.sig); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.auth_ok THEN problems := problems || format('%s authenticated EXECUTE is not %s', r.sig, r.auth_ok); END IF;
    IF has_function_privilege('service_role', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.svc_ok THEN problems := problems || format('%s service_role EXECUTE is not %s', r.sig, r.svc_ok); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = to_regprocedure(r.sig) AND a.grantee = 0) THEN problems := problems || format('%s is executable by PUBLIC', r.sig); END IF;
  END LOOP;
  -- the mark table: shape, owner (= the owner of the writers), RLS without FORCE, one policy, SELECT for authenticated and service_role and nothing else for any role, anon nothing
  SELECT proowner INTO v_owner FROM pg_proc WHERE oid = to_regprocedure('public.gm_commit_transition(jsonb)');
  IF to_regclass('public.gm_undo_duty_restore') IS NULL THEN
    problems := problems || format('the mark table is missing');
  ELSE
    IF (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.gm_undo_duty_restore'::regclass) IS DISTINCT FROM v_owner THEN problems := problems || format('the mark table is not owned by the owner of the writers'); END IF;
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.gm_undo_duty_restore'::regclass) OR (SELECT c.relforcerowsecurity FROM pg_class c WHERE c.oid = 'public.gm_undo_duty_restore'::regclass) THEN problems := problems || format('the mark table needs RLS without FORCE'); END IF;
    -- the relation itself: an ordinary permanent table, not partitioned, no parent, no children, no rewrite rule (a DO INSTEAD rule would swallow the mark silently), no user trigger (a trigger can raise or rewrite the row)
    IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.gm_undo_duty_restore'::regclass AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT c.relispartition AND NOT c.relhassubclass)
       OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = 'public.gm_undo_duty_restore'::regclass OR inhparent = 'public.gm_undo_duty_restore'::regclass) THEN problems := problems || format('the mark table is not a plain permanent table'); END IF;
    IF EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class = 'public.gm_undo_duty_restore'::regclass) THEN problems := problems || format('the mark table has a rewrite rule'); END IF;
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.gm_undo_duty_restore'::regclass AND NOT tgisinternal) THEN problems := problems || format('the mark table has a user trigger'); END IF;
    -- the policy by name, command, roles, permissive flag and predicate. The predicate is read with an EMPTY search_path (restored right after) so pg_get_expr prints every function schema-qualified:
    -- a same-named is_admin_tier() in a schema ahead of public cannot print as the public one
    v_sp := current_setting('search_path');
    PERFORM set_config('search_path', '', true);
    SELECT pg_get_expr(polqual, polrelid) INTO v_qual FROM pg_policy WHERE polrelid = 'public.gm_undo_duty_restore'::regclass AND polname = 'gm_undo_duty_restore: admin select';
    PERFORM set_config('search_path', v_sp, true);
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.gm_undo_duty_restore'::regclass) <> 1
       OR NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.gm_undo_duty_restore'::regclass AND polname = 'gm_undo_duty_restore: admin select' AND polcmd = 'r' AND polpermissive
                        AND polroles = ARRAY['authenticated'::regrole::oid] AND polwithcheck IS NULL)
       OR v_qual IS DISTINCT FROM '(( SELECT public.is_active_user() AS is_active_user) AND ( SELECT public.is_admin_tier() AS is_admin_tier))' THEN problems := problems || format('the mark table needs exactly the admin-select policy (authenticated, active user and admin tier)'); END IF;
    -- columns in order: name, type, NOT NULL, no generated / identity, and the only default is now() on noted_at (a nullable key column or a missing default breaks the insert or the reader's join)
    IF (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.attgenerated::text || a.attidentity::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attnum)
          FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = 'public.gm_undo_duty_restore'::regclass AND a.attnum > 0 AND NOT a.attisdropped)
       IS DISTINCT FROM 'status_audit_id:bigint:true::,guard_id:uuid:true::,movement_id:uuid:true::,applied_seq:bigint:true::,writer:text:true::,noted_at:timestamp with time zone:true::now()' THEN problems := problems || format('the mark table columns differ'); END IF;
    -- constraints: the primary key, the one CHECK, nothing else (no foreign key, no unique / exclusion / constraint trigger: a second unique key makes the second qualifying undo raise 23505, a different CHECK refuses a writer)
    IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.gm_undo_duty_restore'::regclass AND contype = 'p') <> 1 OR (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.gm_undo_duty_restore'::regclass AND contype = 'c') <> 1
       OR (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.gm_undo_duty_restore'::regclass AND contype IN ('f', 'u', 'x', 't')) <> 0 THEN problems := problems || format('the mark table constraints differ'); END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = 'public.gm_undo_duty_restore'::regclass AND k.contype = 'c' AND k.convalidated
                    AND pg_get_constraintdef(k.oid) = 'CHECK ((writer = ANY (ARRAY[''commit_transition''::text, ''bulk_undo''::text, ''request_undo''::text, ''awol_revert''::text])))') THEN problems := problems || format('the mark table CHECK differs'); END IF;
    -- the four writers say ON CONFLICT (status_audit_id): the primary key must be on exactly that column and NOT deferrable (ON CONFLICT refuses a deferrable arbiter; any other key raises 42P10 and rolls the restore back)
    IF NOT EXISTS (SELECT 1 FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attname = 'status_audit_id' AND NOT a.attisdropped
                    WHERE k.conrelid = 'public.gm_undo_duty_restore'::regclass AND k.contype = 'p' AND k.conkey = ARRAY[a.attnum] AND NOT k.condeferrable AND k.convalidated) THEN problems := problems || format('the mark table primary key is not a plain status_audit_id key'); END IF;
    -- exactly ONE index, the primary key's: valid, ready, unique, whole-table, on the one column (a second unique index, even without a constraint, is a second arbiter for 23505)
    IF (SELECT count(*) FROM pg_index WHERE indrelid = 'public.gm_undo_duty_restore'::regclass) <> 1
       OR NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_constraint k ON k.conindid = i.indexrelid AND k.contype = 'p' AND k.conrelid = i.indrelid JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'status_audit_id'
                       WHERE i.indrelid = 'public.gm_undo_duty_restore'::regclass AND i.indisprimary AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnatts = 1 AND i.indkey[0] = a.attnum) THEN problems := problems || format('the mark table index differs'); END IF;
    FOR r IN SELECT x.role FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS x(role) LOOP
      IF has_table_privilege(r.role, 'public.gm_undo_duty_restore', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') OR has_any_column_privilege(r.role, 'public.gm_undo_duty_restore', 'INSERT, UPDATE, REFERENCES') THEN
        problems := problems || format('%s holds a write-class privilege on the mark table', r.role);
      END IF;
    END LOOP;
    IF has_table_privilege('anon', 'public.gm_undo_duty_restore', 'SELECT') OR has_any_column_privilege('anon', 'public.gm_undo_duty_restore', 'SELECT') THEN problems := problems || format('anon can read the mark table'); END IF;
    IF NOT has_table_privilege('authenticated', 'public.gm_undo_duty_restore', 'SELECT') OR NOT has_table_privilege('service_role', 'public.gm_undo_duty_restore', 'SELECT') THEN problems := problems || format('authenticated and service_role need SELECT on the mark table'); END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE c.oid = 'public.gm_undo_duty_restore'::regclass AND a.grantee = 0) THEN problems := problems || format('PUBLIC holds a privilege on the mark table'); END IF;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'undo_nested_duty: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_undo_nested_duty$;
