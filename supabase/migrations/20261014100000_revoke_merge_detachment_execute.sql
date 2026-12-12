-- Close session-role EXECUTE on the legacy public.merge_detachment(uuid, uuid).
-- ACL changes only: the function body and its configuration are not restated.
--
-- The function is SECURITY INVOKER (000_bootstrap_out_of_band.sql, last restated
-- in 20260717160000_retire_mounting_and_overlay.sql). It re-points rows in ~17
-- tables (augmentation_reports, dtr_entries, guard_soundoffs, idof_entries,
-- employees, guard_movement_reports, ...) from src to dst and then DELETEs the
-- src detachment. On production (checked 2026-10-09) `authenticated` still
-- holds EXECUTE, so any signed-in session can call it through
-- POST /rest/v1/rpc/merge_detachment. RLS still bounds what a caller could
-- touch, but one call is a destructive multi-table merge with no audit trail.
-- No app code and no other SQL function calls it (only migrations/docs mention
-- it). anon and PUBLIC were already revoked by
-- 20260916123000_revoke_application_anon_execute.sql; they are restated here so
-- the end state does not depend on that file having run.
--
-- service_role keeps EXECUTE for SQL-editor / back-office use; the owner
-- (postgres) keeps it implicitly. Absent in replay environments that lack the
-- function: the block skips (the early return sits above the only RAISE EXCEPTION).
DO $revoke_merge_detachment$
DECLARE
  target regprocedure := to_regprocedure('public.merge_detachment(uuid,uuid)');
  problems text[] := ARRAY[]::text[];
  fn record;
BEGIN
  IF target IS NULL THEN
    RAISE NOTICE 'public.merge_detachment(uuid,uuid) not present - skipping';
    RETURN;
  END IF;

  REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid,uuid) TO service_role;

  SELECT p.prosecdef,
         EXISTS (
           SELECT 1
           FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
         ) AS public_has_execute
    INTO fn
    FROM pg_proc p
   WHERE p.oid = target::oid;

  IF has_function_privilege('anon', target::oid, 'EXECUTE') THEN
    problems := problems || format('anon still holds EXECUTE on merge_detachment');
  END IF;
  IF has_function_privilege('authenticated', target::oid, 'EXECUTE') THEN
    problems := problems || format('authenticated still holds EXECUTE on merge_detachment');
  END IF;
  IF fn.public_has_execute THEN
    problems := problems || format('PUBLIC still holds EXECUTE on merge_detachment');
  END IF;
  IF NOT has_function_privilege('service_role', target::oid, 'EXECUTE') THEN
    problems := problems || format('service_role lost EXECUTE on merge_detachment');
  END IF;
  IF fn.prosecdef THEN
    problems := problems || format('merge_detachment unexpectedly became SECURITY DEFINER');
  END IF;

  IF array_length(problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION '% postcondition(s) failed:%',
      array_length(problems, 1),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$revoke_merge_detachment$;
