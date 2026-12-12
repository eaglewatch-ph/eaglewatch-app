-- Inactive-admin sweep (#2069), part A: the central caller helpers. A deactivated ('inactive') or 'pending' account that still holds a role
-- passes no role gate. Active accounts keep exactly today's access.
--   is_admin_tier()                 : the profiles read also requires status = 'active' (is_admin() is an alias, so it follows).
--   is_admin_or_supervisor()        : tier (active) OR an ACTIVE supervisor.
--   is_sa_supervisor_or_admin()     : status = 'active'; the literal 'admin' arm becomes has_admin_tier_role(roles) (the tier), supervisor / sa unchanged.
-- Unchanged on purpose: has_admin_tier_role(text[]) (pure, explicit actor), is_active_user(). Same LANGUAGE, volatility, SECURITY DEFINER,
-- SET search_path and grants as before (CLAUDE.md h28/h33). The helper contract (scripts/lib/admin-tier-contract.mjs) pins the new bodies.
-- Restore: docs/runbooks/2026-11-14-rls-inactive-admin-sweep-restore.sql section A.

-- BEGIN UNIT
CREATE OR REPLACE FUNCTION public.is_admin_tier()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT coalesce(
    (SELECT public.has_admin_tier_role(p.roles)
       FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.status = 'active'),
    false)
$fn$;
REVOKE ALL ON FUNCTION public.is_admin_tier() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_admin_or_supervisor()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT public.is_admin_tier()
      OR coalesce(
           (SELECT p.roles && ARRAY['supervisor']::text[]
              FROM public.profiles p
             WHERE p.id = (SELECT auth.uid())
               AND p.status = 'active'),
           false)
$fn$;
REVOKE ALL ON FUNCTION public.is_admin_or_supervisor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_or_supervisor() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_sa_supervisor_or_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and status = 'active'
      and (public.has_admin_tier_role(roles) or roles && array['supervisor', 'sa']::text[])
  );
$function$
;
REVOKE ALL ON FUNCTION public.is_sa_supervisor_or_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_sa_supervisor_or_admin() TO authenticated, service_role;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['public.is_admin_tier()', 'public.is_admin()', 'public.is_admin_or_supervisor()', 'public.is_sa_supervisor_or_admin()']
  LOOP
    IF to_regprocedure(s) IS NULL THEN problems := problems || format('%s missing', s); CONTINUE; END IF;
    IF has_function_privilege('anon', to_regprocedure(s), 'EXECUTE') THEN problems := problems || format('%s executable by anon', s); END IF;
    IF NOT has_function_privilege('authenticated', to_regprocedure(s), 'EXECUTE') THEN problems := problems || format('%s not executable by authenticated', s); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(s) AND a.grantee = 0) THEN problems := problems || format('%s executable by PUBLIC', s); END IF;
  END LOOP;
  FOREACH s IN ARRAY ARRAY['public.is_admin_tier()', 'public.is_admin_or_supervisor()', 'public.is_sa_supervisor_or_admin()']
  LOOP
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(s)) !~ 'status = ''active''' THEN problems := problems || format('%s has no active check', s); END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'inactive-admin sweep A: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
-- END UNIT
