-- #3148: the movement status history (public.guard_movement_transition_audit) accepts no session writes.
-- Until now any active supervisor or admin-tier user could INSERT a row for ANY movement id straight through the API (policy gmta_admin_supervisor_insert,
-- plus the table-level INSERT grant), around the app, and so forge status history. The only legitimate writers run as the table owner or the service
-- role: gm_commit_transition (called only from the DEFINER entry points), gm_return_borrowed, _resignation_overdue_movement_impl and _gm_file_movement_core.
-- The app only SELECTs the table. This file drops the INSERT policy and revokes INSERT / UPDATE / DELETE / TRUNCATE from the session roles (SELECT stays
-- for authenticated; gmta_admin_supervisor_select, gmta_no_update and gmta_no_delete are kept). service_role and the owner keep their grants.
-- ROLLBACK (verbatim; restores the exact pre-migration ACL: authenticated held INSERT, UPDATE, DELETE (arwd); anon and PUBLIC held no grant, and TRUNCATE was never granted to sessions):
--   GRANT INSERT, UPDATE, DELETE ON public.guard_movement_transition_audit TO authenticated;
--   CREATE POLICY gmta_admin_supervisor_insert ON public.guard_movement_transition_audit FOR INSERT TO authenticated
--     WITH CHECK ((SELECT is_active_user()) AND ((SELECT is_admin_tier()) OR EXISTS (SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor'::text]))
--                 AND (actor_id IS NULL OR actor_id = (SELECT auth.uid())));
SET LOCAL lock_timeout = '5s';

-- the DROP is DO-wrapped: a top-level DROP stalls the Supabase MCP confirmation at auto-apply
DO $$ BEGIN DROP POLICY IF EXISTS gmta_admin_supervisor_insert ON public.guard_movement_transition_audit; END $$;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.guard_movement_transition_audit FROM PUBLIC, anon, authenticated;

-- replay-ok: reads the catalog only (policies, privileges, function bodies); no table rows are counted.
DO $post_gmta$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  p text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_transition_audit' AND cmd IN ('INSERT', 'ALL')) THEN
    problems := problems || format('an INSERT / ALL policy is still on guard_movement_transition_audit');
  END IF;
  FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('authenticated', 'public.guard_movement_transition_audit', p) THEN
      problems := problems || format('authenticated still holds %s on guard_movement_transition_audit', p);
    END IF;
    IF has_table_privilege('anon', 'public.guard_movement_transition_audit', p) THEN
      problems := problems || format('anon still holds %s on guard_movement_transition_audit', p);
    END IF;
  END LOOP;
  IF NOT has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'SELECT') THEN
    problems := problems || format('authenticated LOST SELECT on guard_movement_transition_audit (the history panel would go dark)');
  END IF;
  IF NOT has_table_privilege('service_role', 'public.guard_movement_transition_audit', 'INSERT') THEN
    problems := problems || format('service_role LOST INSERT on guard_movement_transition_audit');
  END IF;
  FOR r IN
    SELECT a.attname, pg_get_userbyid(x.grantee) AS grantee
      FROM pg_attribute a, aclexplode(a.attacl) x
     WHERE a.attrelid = 'public.guard_movement_transition_audit'::regclass AND a.attacl IS NOT NULL
       AND x.privilege_type IN ('INSERT', 'UPDATE') AND (x.grantee = 0 OR pg_get_userbyid(x.grantee) IN ('anon', 'authenticated'))
  LOOP
    problems := problems || format('column %s still has a column-level INSERT / UPDATE grant for %s', r.attname, coalesce(nullif(r.grantee, ''), 'PUBLIC'));
  END LOOP;
  -- an INVOKER function a session can run that writes the table would break (42501) once the grant is gone
  FOR r IN
    SELECT f.oid::regprocedure AS fn
      FROM pg_proc f
     WHERE f.pronamespace = 'public'::regnamespace AND NOT f.prosecdef
       AND f.prosrc ILIKE '%guard_movement_transition_audit%'
       AND has_function_privilege('authenticated', f.oid, 'EXECUTE')
  LOOP
    problems := problems || format('SECURITY INVOKER function %s names guard_movement_transition_audit and authenticated can run it (post-revoke outage)', r.fn);
  END LOOP;
  IF array_length(problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'gmta_session_insert_lockdown: % postcondition(s) failed:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_gmta$;
