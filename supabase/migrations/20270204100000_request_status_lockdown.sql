-- #3315: a request whose movement is in force can leave 'approved' (and then be deleted) only through the checked undo / cancel, not through a raw write.
--
-- BEFORE (live, checked 2026-12-10): authenticated holds UPDATE + DELETE on guard_requests (RLS scoped_update, admin_delete). guard_requests_filer_write_guard returns early for a Deployment editor and lets a restricted admin
-- take approved -> pending status-only, so a raw `UPDATE status = 'pending' | 'cancelled'` on an approved request whose movement is still applied committed with NO restore (the swap / leave stays applied and the guard is never put
-- back). guard_requests_named_delete_guard judged "movement in force" only when OLD.status = 'approved', so the now-unapproved, still linked request was then deleted by an editor and its posting proof and audit rows cascaded away.
-- The other half of the original attack (clearing the link) is already refused for every session (trg_guard_requests_guard_movement_link, #3413 file B; guard_requests_live_link_guard). Live data: one linked request, approved, movement in
-- force; no linked non-approved row, so no data repair.
-- NOW (two statements, database objects only; the app never writes these shapes, it undoes / cancels through gm_revert_request_bound, a SECURITY DEFINER function that runs as the owner):
--   1. guard_requests_unapprove_live_guard (new, BEFORE UPDATE OF status, detachment_id, subject_guard_id, request_type, SECURITY INVOKER, search_path ''): for every caller outside the system allowlist the sibling guards use (owner roles; service_role with no sub and absent or
--      service_role claims), refuses (42501) a change of status FROM 'approved' while the request links a movement that is not visibly dead (applied and not cancelled / withdrawn, the delete guard's test). The movement is read
--      only through _gm_link_movement_state (20270201110000, #3459: it answers nothing to a caller who cannot edit Deployment, so no answer = in force = refuse). The message points to "Cancel / Undo approval". An UNLINKED request, a
--      request whose movement is not in force, and any change that does not move status off 'approved' are not judged (R1-B2: the same guard, same callers and same read, also refuses with another message a change of detachment_id, subject_guard_id or request_type of a linked request whose movement is in force, any status: the undo's restore target and a kept loan's repointed return store come from those columns; admin_assigned_detachment_id stays free): a restricted admin's and an editor's status-only undo of an unlinked request keep working.
--   2. guard_requests_named_delete_guard: the in-force refusal now applies to a request of ANY status that links a movement (the `OLD.status = 'approved' AND` condition is dropped from the one `IF`; everything else is the live body, edited
--      in place: anchor asserted once, byte delta asserted). The R1-B4 refusal before it (a linked request is deleted only by a Deployment editor) is unchanged. Its refusal message no longer says "approved" (it now names any status) and points to Cancel / Undo approval; same 42501.
--   guard_requests_filer_write_guard is NOT redefined (its restricted-admin approved -> pending branch is now caught by 1 when the request is linked and in force).
-- md5(prosrc) before: guard_requests_named_delete_guard f897482ec1872b52cc3176cbce29b8f7 (20270201110000, live); after: see the postcondition. A body that differs is refused with nothing changed.
-- ROLLBACK (owner script, apply-after-merge file: no rollback file is shipped): DROP TRIGGER guard_requests_unapprove_live_guard ON public.guard_requests; DROP FUNCTION public.guard_requests_unapprove_live_guard(); CREATE OR REPLACE
-- guard_requests_named_delete_guard from its live body with `IF OLD.materialized_movement_id IS NOT NULL THEN` (the in-force block) restored to `IF OLD.status = 'approved' AND OLD.materialized_movement_id IS NOT NULL THEN`
-- (restores f897482e...). No data to restore.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $pre_request_status_lockdown$
DECLARE
  v_md5 text;
  v_n int;
BEGIN
  IF to_regprocedure('public._gm_link_movement_state(uuid)') IS NULL THEN
    RAISE EXCEPTION 'request_status_lockdown: _gm_link_movement_state (20270201110000) is missing, nothing was touched';
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'guard_requests_named_delete_guard';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'request_status_lockdown: guard_requests_named_delete_guard is missing or overloaded, nothing was touched';
  END IF;
  IF v_md5 <> 'f897482ec1872b52cc3176cbce29b8f7' AND v_md5 <> '987aada3a490af9fa7da33bff965790f' THEN
    RAISE EXCEPTION 'request_status_lockdown: guard_requests_named_delete_guard is not the 20270201110000 body (md5 %), nothing was touched', v_md5;
  END IF;
  IF to_regprocedure('public.guard_requests_unapprove_live_guard()') IS NOT NULL
     AND (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.guard_requests_unapprove_live_guard()')) <> '0fd8bfee15a0527ed4021c39ad8a7276' THEN
    RAISE EXCEPTION 'request_status_lockdown: guard_requests_unapprove_live_guard already exists with another body, nothing was touched';
  END IF;
END
$pre_request_status_lockdown$;

-- ---- 1. the new status guard -----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_requests_unapprove_live_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_m      record;
  v_off    boolean;
BEGIN
  -- only a request that links a movement is judged, and only for (a) a change of status FROM approved or (b) a change of the home store, guard or type (any status): the undo restores from exactly these columns
  -- (gm_revert_request_bound reads the restore target from the request row), so a session's raw edit of them steered where the guard, and a kept loan's return store (#3358), landed
  v_off := OLD.status IS NOT DISTINCT FROM 'approved' AND NEW.status IS DISTINCT FROM OLD.status;
  IF OLD.materialized_movement_id IS NULL
     OR NOT (v_off OR (NEW.detachment_id, NEW.subject_guard_id, NEW.request_type) IS DISTINCT FROM (OLD.detachment_id, OLD.subject_guard_id, OLD.request_type)) THEN
    RETURN NEW;
  END IF;
  -- the same system allowlist as the sibling guards (owner roles: gm_revert_request_bound and the other DEFINER writers, the FK clears; service_role with no sub)
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN NEW;
  END IF;
  -- the same read and the same "visibly dead" test as the delete guard; no answer (the caller cannot edit Deployment, or no such row) is not visibly dead, so it refuses
  SELECT m.applied_to_status, m.review_status INTO v_m
    FROM public._gm_link_movement_state(OLD.materialized_movement_id) m;
  IF NOT FOUND OR NOT coalesce(NOT v_m.applied_to_status OR v_m.review_status IN ('cancelled', 'withdrawn'), false) THEN
    IF v_off THEN
      RAISE EXCEPTION 'guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'guard request: undo the approval before changing the store, guard or type of a request whose movement is in force' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_unapprove_live_guard() IS
  'BEFORE UPDATE OF status, detachment_id, subject_guard_id, request_type row guard on guard_requests (#3315). Also refuses (42501) a change of the home store, guard or type of a request that links a movement in force, for any status: the undo restores from them. A caller outside the system (owner roles; service_role with no sub and absent or service_role claims) cannot change status FROM approved while the request links a movement that is in force (applied and not cancelled / withdrawn, or not visible to the caller): the movement would stay applied with no restore. The checked undo / cancel (gm_revert_request_bound, owner role) is the way out. Unlinked requests and requests whose movement is not in force are not judged (42501 otherwise). SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_requests_unapprove_live_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_unapprove_live_guard() TO service_role;

-- replay-ok: DDL on the table this repo's own migrations define; no rows are read.
DO $mk_trg_unapprove$
BEGIN
  DROP TRIGGER IF EXISTS guard_requests_unapprove_live_guard ON public.guard_requests;
  CREATE TRIGGER guard_requests_unapprove_live_guard
    BEFORE UPDATE OF status, detachment_id, subject_guard_id, request_type ON public.guard_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_requests_unapprove_live_guard();
END
$mk_trg_unapprove$;

-- ---- 2. the delete guard: the in-force refusal for a request of any status --------------------------------------------------------------------------------
-- replay-ok: edits one function body read from the catalog; no table rows are read or counted.
DO $delete_guard_request_status_lockdown$
DECLARE
  v_oid oid;
  v_src text;
  v_new text;
  c_old constant text := 'IF OLD.status = ''approved'' AND OLD.materialized_movement_id IS NOT NULL THEN';
  c_new constant text := 'IF OLD.materialized_movement_id IS NOT NULL THEN';
  c_msg_old constant text := 'guard request: an approved request whose movement is in force cannot be deleted; cancel or undo it first';
  c_msg_new constant text := 'guard request: a request whose movement is in force cannot be deleted; use Cancel / Undo approval in the app';
BEGIN
  v_oid := to_regprocedure('public.guard_requests_named_delete_guard()');
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF md5(v_src) = '987aada3a490af9fa7da33bff965790f' THEN
    RAISE NOTICE 'request_status_lockdown: the delete guard is already restated, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, c_old, ''))) <> length(c_old) THEN
    RAISE EXCEPTION 'request_status_lockdown: the delete guard no longer carries the approved-only in-force check exactly once (edited since this file was written); nothing was changed';
  END IF;
  IF (length(v_src) - length(replace(v_src, c_msg_old, ''))) <> length(c_msg_old) THEN
    RAISE EXCEPTION 'request_status_lockdown: the delete guard no longer carries its refusal message exactly once (edited since this file was written); nothing was changed';
  END IF;
  v_new := replace(replace(pg_get_functiondef(v_oid), c_old, c_new), c_msg_old, c_msg_new);
  IF length(v_new) <> length(pg_get_functiondef(v_oid)) - length(c_old) + length(c_new) - length(c_msg_old) + length(c_msg_new) THEN
    RAISE EXCEPTION 'request_status_lockdown: the delete guard byte delta is not the one edit; nothing was changed';
  END IF;
  EXECUTE v_new;   -- CREATE OR REPLACE with the live header, SET clauses and body; the ACL is kept
END
$delete_guard_request_status_lockdown$;

-- ---- 3. postcondition: the effect, every defect accumulated and raised once ----------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, pg_trigger, privileges).
DO $post_request_status_lockdown$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('guard_requests_unapprove_live_guard', '0fd8bfee15a0527ed4021c39ad8a7276'),
      ('guard_requests_named_delete_guard', '987aada3a490af9fa7da33bff965790f')) AS v(fname, want)
  LOOP
    IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) <> 1 THEN
      problems := problems || format('%s is missing or overloaded', r.fname);
      CONTINUE;
    END IF;
    IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) IS DISTINCT FROM r.want THEN
      problems := problems || format('%s body is not the expected one', r.fname);
    END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname)
       OR (SELECT p.proconfig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) IS DISTINCT FROM ARRAY['search_path=""']::text[] THEN
      problems := problems || format('%s is not SECURITY INVOKER with search_path ""', r.fname);
    END IF;
    IF has_function_privilege('anon', ('public.' || r.fname || '()')::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', ('public.' || r.fname || '()')::regprocedure, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = ('public.' || r.fname || '()')::regprocedure AND a.grantee = 0) THEN
      problems := problems || format('%s is executable by a session role or PUBLIC', r.fname);
    END IF;
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) ~* 'guard_movement_reports'
       OR (SELECT p.prosrc FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) NOT LIKE '%_gm_link_movement_state(OLD.materialized_movement_id)%' THEN
      problems := problems || format('%s locks guard_movement_reports as the session (or lost the _gm_link_movement_state read)', r.fname);
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname IN ('guard_requests_unapprove_live_guard', 'guard_requests_named_delete_guard') AND t.tgenabled = 'O' AND NOT t.tgisinternal) <> 2 THEN
    problems := problems || 'a request row guard trigger is missing or not enabled (O)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_unapprove_live_guard' AND t.tgtype = 19 AND (SELECT array_agg(k ORDER BY k) FROM unnest(t.tgattr::int2[]) k) = (SELECT array_agg(a.attnum ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = 'public.guard_requests'::regclass AND a.attname IN ('status', 'detachment_id', 'subject_guard_id', 'request_type'))) THEN
    problems := problems || 'guard_requests_unapprove_live_guard is not BEFORE UPDATE OF status, detachment_id, subject_guard_id, request_type (row level)'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'request_status_lockdown: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_request_status_lockdown$;
