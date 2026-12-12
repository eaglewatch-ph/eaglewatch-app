-- pipeline: apply-after-deploy
-- #2900 PR 4, file B (tightening; applies only after the PR 4 app is the live Production deploy). Two changes, both needing the app to use gm_revert_request_bound (20270128140000) first:
--   1. gm_revert_request_restoring_guard (SECURITY INVOKER, md5 2c09e788867b93c5eea8afd563ac5c3d: it trusts the guard, store, actor and role the caller sends, deletes the linked movement
--      under the caller's rights and clears the link as the session) loses EXECUTE for authenticated. service_role / the owner keep it (no app code calls it with a service key).
--   2. trigger trg_guard_requests_guard_movement_link on guard_requests (the #3050 idea, re-pointed at today's schema): any role outside the system allowlist (postgres / supabase_admin, or service_role with no user subject) can never SET or CHANGE
--      materialized_movement_id, on INSERT or UPDATE. The legitimate writers all run as the owner (materialize_one_request, gm_revert_request_bound and the other SECURITY DEFINER functions,
--      the movement FK's ON DELETE SET NULL) or as service_role with no user subject / a migration, and pass: the guard is a current_user test (invariant 17), so a DEFINER writer is admitted on purpose.
--      Without it a Deployment editor could point the link at any movement of the same guard (guard_requests write rules let an editor through) and have a restore delete it (G5).
-- BACKOUT (DATABASE FIRST, then revert the app commit; reversing the order restores a caller without its grant):
--   GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) TO authenticated;
--   DROP TRIGGER trg_guard_requests_guard_movement_link ON public.guard_requests; DROP FUNCTION public.guard_requests_guard_movement_link();
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, privileges); no table rows are counted.
DO $pre_grl$
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> 1
     OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> '2c09e788867b93c5eea8afd563ac5c3d' THEN
    RAISE EXCEPTION 'guard_request_restore_lockdown: gm_revert_request_restoring_guard is not the body this migration was written against (nothing changed)';
  END IF;
  IF to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)') IS NULL
     OR NOT has_function_privilege('authenticated', 'public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'guard_request_restore_lockdown: gm_revert_request_bound (file A) is not applied: revoking the old entry point would leave the app without a restore (nothing changed)';
  END IF;
END $pre_grl$;

REVOKE EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_requests_guard_movement_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
BEGIN
  -- invariant 17: INVOKER, branching on current_user. The system allowlist of the sibling guards on this table (20270124120000: the owner roles (SECURITY DEFINER writers, the FK's ON DELETE SET NULL, migrations),
  -- or service_role with NO user subject) passes; every other role, and a service_role session that names a user, is judged like a session (R1-B2).
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.materialized_movement_id IS NOT NULL THEN
      RAISE EXCEPTION 'materialized_movement_id is set only by materializing the request' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.materialized_movement_id IS DISTINCT FROM OLD.materialized_movement_id THEN
    RAISE EXCEPTION 'materialized_movement_id is set by materializing the request and cleared by cancelling or undoing its approval' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION public.guard_requests_guard_movement_link() IS 'BEFORE INSERT OR UPDATE OF materialized_movement_id row guard on guard_requests (#2900 PR 4, G5): a role outside the system allowlist (postgres / supabase_admin, or service_role with no user subject) can never set or change the link; the owner (materialize_one_request, gm_revert_request_bound, the movement FK SET NULL) and migrations pass. SECURITY INVOKER, branches on current_user.';
REVOKE ALL ON FUNCTION public.guard_requests_guard_movement_link() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_guard_movement_link() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_requests_guard_movement_link ON public.guard_requests;
CREATE TRIGGER trg_guard_requests_guard_movement_link
  BEFORE INSERT OR UPDATE OF materialized_movement_id ON public.guard_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_requests_guard_movement_link();

-- replay-ok: reads the catalog only.
DO $post_grl$
BEGIN
  IF has_function_privilege('authenticated', 'public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid)', 'EXECUTE')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'trg_guard_requests_guard_movement_link' AND NOT t.tgisinternal)
     OR (SELECT prosecdef FROM pg_proc WHERE oid = 'public.guard_requests_guard_movement_link()'::regprocedure)
     OR has_function_privilege('authenticated', 'public.guard_requests_guard_movement_link()', 'EXECUTE') THEN
    RAISE EXCEPTION 'guard_request_restore_lockdown postcondition failed';
  END IF;
END $post_grl$;
