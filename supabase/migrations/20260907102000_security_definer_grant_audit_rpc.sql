-- 20260907102000_security_definer_grant_audit_rpc.sql
--
-- Reads production's REAL function privileges so the drift check
-- (`npm run audit:definer-drift`) can compare them against what this
-- repository's migrations claim.
--
-- WHY THIS EXISTS. The static guard added alongside it
-- (scripts/check-definer-function-grants.mjs) proves the repository is right.
-- It cannot prove production is, and the September audit's worst finding is
-- exactly that gap: 20260601140000_advisor_function_hardening.sql revokes
-- EXECUTE on 40 functions, is entirely correct in this repo, and never took
-- effect on production — 37 of the 40 were still open to the anon key three
-- months later. It does not appear in prod's applied-migration ledger under any
-- recognisable name. A merged permission migration is not an applied one, and
-- no amount of text scanning can tell the difference.
--
-- supabase-js cannot read pg_catalog directly, so the audit needs an RPC. That
-- makes this function itself a SECURITY DEFINER function, which is precisely the
-- shape the whole exercise is about — so it is locked in this same file, and the
-- new guard would fail this migration if it were not.
--
-- It leaks nothing an attacker could use even if it were reachable: it returns
-- catalog metadata, no application data. It is closed to anon and authenticated
-- regardless, because the safe state has to be the default we choose.

CREATE OR REPLACE FUNCTION public.security_definer_grant_audit()
RETURNS TABLE (
  function_signature      text,
  bare_name               text,
  returns_trigger         boolean,
  anon_execute            boolean,
  authenticated_execute   boolean,
  service_role_execute    boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT
    p.oid::regprocedure::text                                   AS function_signature,
    p.proname::text                                             AS bare_name,
    (t.typname IN ('trigger', 'event_trigger'))                 AS returns_trigger,
    has_function_privilege('anon',          p.oid, 'execute')   AS anon_execute,
    has_function_privilege('authenticated', p.oid, 'execute')   AS authenticated_execute,
    has_function_privilege('service_role',  p.oid, 'execute')   AS service_role_execute
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_type      t ON t.oid = p.prorettype
  WHERE n.nspname = 'public'
    AND p.prokind = 'f'
    AND p.prosecdef
  ORDER BY p.proname, p.oid::regprocedure::text
$$;

REVOKE EXECUTE ON FUNCTION public.security_definer_grant_audit() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.security_definer_grant_audit() TO service_role;

COMMENT ON FUNCTION public.security_definer_grant_audit() IS
  'Catalog metadata for the definer-grant drift check (npm run audit:definer-drift). '
  'Returns every SECURITY DEFINER function in public with its anon/authenticated/'
  'service_role EXECUTE privileges. service_role only.';

-- Fail loudly rather than silently shipping a no-op.
DO $$
DECLARE v_oid oid := 'public.security_definer_grant_audit()'::regprocedure::oid;
BEGIN
  IF has_function_privilege('anon', v_oid, 'execute') THEN
    RAISE EXCEPTION 'anon can still execute security_definer_grant_audit';
  END IF;
  IF has_function_privilege('authenticated', v_oid, 'execute') THEN
    RAISE EXCEPTION 'authenticated can still execute security_definer_grant_audit';
  END IF;
  IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
    RAISE EXCEPTION 'service_role cannot execute security_definer_grant_audit';
  END IF;
END $$;
