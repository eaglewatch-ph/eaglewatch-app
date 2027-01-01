-- 20270415100200_catalog_checker_role.sql
--
-- The weekly checks (.github/workflows/definer-drift.yml) use a login that can only read the catalog: `catalog_checker`.
-- It holds no table, column or sequence privilege, and may run exactly three functions in public:
--   security_definer_grant_audit()   function privileges            (scripts/audit-definer-drift.mjs)
--   storage_reference_arms()         the photo-reference registry   (scripts/check-orphan-photo-refs.mjs)
--   encoded_photo_object_names()     new below: the one storage.objects read that script needs
-- A check that needs another function must be granted it in a new migration.
--
-- The role is created NOLOGIN. The login and its password are switched on by the owner outside the repo.

-- Roles are cluster-wide and survive `supabase db reset`, so an existing role is left as it is (LOGIN and password included).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'catalog_checker') THEN
    CREATE ROLE catalog_checker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10;
  END IF;
END $$;

ALTER ROLE catalog_checker SET default_transaction_read_only = on;
ALTER ROLE catalog_checker SET statement_timeout = '60s';

-- Photos-bucket objects whose name encodeURI would escape: how many, and up to 5 of them. The safe-name pattern lives HERE and
-- nowhere else (the characters encodeURI leaves alone; scripts/__tests__/orphan-photo-ref-invariant.test.ts reads it from this
-- file). No parameters on purpose: a caller-supplied pattern would let the caller list every object name.
CREATE OR REPLACE FUNCTION public.encoded_photo_object_names()
 RETURNS TABLE(name_count bigint, examples json)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path = ''
AS $function$
  WITH escaped AS (
    SELECT o.name FROM storage.objects o
     WHERE o.bucket_id = 'photos' AND o.name !~ '^[A-Za-z0-9;,/?:@&=+$_.!~*''()#-]*$'
  )
  SELECT (SELECT count(*) FROM escaped),
         (SELECT coalesce(json_agg(x.name), '[]'::json) FROM (SELECT e.name FROM escaped e ORDER BY e.name LIMIT 5) x)
$function$;

COMMENT ON FUNCTION public.encoded_photo_object_names() IS
  'Weekly orphan-photo check: count and up to 5 names of photos-bucket objects whose name encodeURI would escape. '
  'service_role and catalog_checker only.';

REVOKE EXECUTE ON FUNCTION public.encoded_photo_object_names() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.encoded_photo_object_names() TO service_role;

-- USAGE on public is what the checks' ::regclass / ::regprocedure lookups need. Nothing on storage or auth.
GRANT USAGE ON SCHEMA public TO catalog_checker;
GRANT EXECUTE ON FUNCTION public.security_definer_grant_audit() TO catalog_checker;
GRANT EXECUTE ON FUNCTION public.storage_reference_arms() TO catalog_checker;
GRANT EXECUTE ON FUNCTION public.encoded_photo_object_names() TO catalog_checker;

-- Postconditions.
DO $$
DECLARE
  v_role     oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'catalog_checker');
  v_allowed  oid[] := ARRAY[
    'public.security_definer_grant_audit()'::regprocedure::oid,
    'public.storage_reference_arms()'::regprocedure::oid,
    'public.encoded_photo_object_names()'::regprocedure::oid];
  v_found    text;
  problems   text[] := '{}';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = v_role
              AND (rolsuper OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolconnlimit <> 10)) THEN
    problems := array_append(problems, format('role attributes differ (superuser/inherit/createdb/createrole/replication/bypassrls off, connection limit 10)'));
  END IF;

  IF NOT coalesce((SELECT setconfig @> ARRAY['default_transaction_read_only=on', 'statement_timeout=60s']
                     FROM pg_db_role_setting WHERE setrole = v_role AND setdatabase = 0), false) THEN
    problems := array_append(problems, format('role settings differ (default_transaction_read_only=on, statement_timeout=60s)'));
  END IF;

  SELECT string_agg(roleid::regrole::text, ', ') INTO v_found FROM pg_auth_members WHERE member = v_role;
  IF v_found IS NOT NULL THEN
    problems := array_append(problems, format('role is a member of: %s', v_found));
  END IF;

  -- Owned, granted to the role, or granted to PUBLIC (grantee 0); table ACL and column ACL, so every privilege type counts.
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY n.nspname, c.relname) INTO v_found
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname IN ('public', 'storage', 'auth') AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     AND (c.relowner = v_role
       OR EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee IN (0, v_role))
       OR EXISTS (SELECT 1 FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
                   WHERE att.attrelid = c.oid AND NOT att.attisdropped AND a.grantee IN (0, v_role)));
  IF v_found IS NOT NULL THEN
    problems := array_append(problems, format('role holds a privilege on: %s', v_found));
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO v_found
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.oid <> ALL (v_allowed) AND has_function_privilege(v_role, p.oid, 'EXECUTE')
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e');
  IF v_found IS NOT NULL THEN
    problems := array_append(problems, format('role can execute more than its three functions: %s', v_found));
  END IF;

  SELECT string_agg(f::regprocedure::text, ', ') INTO v_found FROM unnest(v_allowed) f WHERE NOT has_function_privilege(v_role, f, 'EXECUTE');
  IF v_found IS NOT NULL THEN
    problems := array_append(problems, format('role cannot execute: %s', v_found));
  END IF;

  IF has_function_privilege('anon', 'public.encoded_photo_object_names()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.encoded_photo_object_names()', 'EXECUTE') THEN
    problems := array_append(problems, format('a session role can execute encoded_photo_object_names()'));
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'catalog_checker postconditions do not hold: %', array_to_string(problems, '; ');
  END IF;
END $$;
