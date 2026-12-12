-- Admin-tier RLS rewrite, PR 1, unit (a): the single definition of the admin tier.
--
-- WHY. The app's admin tier is admin + super_admin + department_manager (isAdminRole, lib/roles.ts).
-- 346 of 496 prod policies (2026-10-08) instead ask "does the profile hold the literal 'admin'?":
-- 309 inline, 36 through (SELECT is_admin()), 1 through (SELECT is_admin_or_supervisor()). The two
-- agree only because mergeAdminRoles() injects 'admin' into every super admin and department manager.
-- Prod 2026-10-08: 13 tier profiles, 0 without 'admin', so this unit changes NO ONE's access today.
-- Spec: docs/superpowers/specs/2026-10-08-rls-admin-tier-pr1-design.md.
--
-- WHAT.
--   * has_admin_tier_role(text[]): the tier as data. IMMUTABLE is safe because the answer depends only
--     on the argument. Use it for an explicit actor or candidate, never for "the caller".
--   * is_admin_tier(): "is the CALLER in the tier". STABLE, never IMMUTABLE: an immutable helper is
--     folded to a constant at plan time and a cached generic plan would answer for the next user
--     (proved by the negative-control arm). SECURITY DEFINER, owner postgres, so it reads profiles
--     without re-entering profiles' RLS (20260604144000 exists because an inline roles subquery inside
--     a profiles policy hit 42P17), and Realtime can evaluate it (20260629130000).
--   * is_admin() and is_admin_or_supervisor() are RE-POINTED at the tier. That moves 38 policies
--     (36 + 1 in the 2026-10-08 inventory, + dup_dismissals: admin read from #1402) and two function
--     callers (admin_orphaned_auth_users, detachments_termination_guard) without touching a policy,
--     so no table lock is taken. The name is_admin() now means "admin tier"; a rename is decided in
--     the retirement project (R4).
--   * Grants are re-asserted for all four: prod's ledger lacks the 20260604* rows, so nothing is
--     assumed. REVOKE … FROM PUBLIC also satisfies lint:definer-grants.
--   * search_path moves from 'public' to '' (every reference is schema-qualified).
--
-- UNIT SHAPE. Function DDL stays top-level, not inside DO/EXECUTE: the definer-grant and plan-cache-pin
-- guards blank dollar-quoted bodies, so DDL hidden in a string would escape them. Every partial state
-- of this unit is harmless today and every statement is idempotent. The trailing postcondition raises
-- once with every problem (house pattern) and mirrors scripts/lib/admin-tier-contract.mjs (lockstep
-- test: scripts/__tests__/admin-tier-contract.test.ts).
--
-- Apply with apply_migration only (never db push), after a dry run through
-- scripts/rls-admin-tier/dry-run-wrap.mjs. Restore: docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql §(a).

-- BEGIN UNIT
CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
  SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false)
$fn$;
COMMENT ON FUNCTION public.has_admin_tier_role(text[]) IS
  'The single definition of the admin tier (admin, super_admin, department_manager). For an explicit actor or candidate; for the caller use (SELECT public.is_admin_tier()).';
REVOKE ALL ON FUNCTION public.has_admin_tier_role(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_admin_tier_role(text[]) TO authenticated, service_role;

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
      WHERE p.id = (SELECT auth.uid())),
    false)
$fn$;
COMMENT ON FUNCTION public.is_admin_tier() IS
  'Is the caller in the admin tier? Use in policies as (SELECT public.is_admin_tier()). STABLE on purpose: never make it IMMUTABLE.';
REVOKE ALL ON FUNCTION public.is_admin_tier() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT public.is_admin_tier()
$fn$;
COMMENT ON FUNCTION public.is_admin() IS
  'Means "admin tier" since 20261012200000 (was: holds the literal admin role). Alias of is_admin_tier(); rename decided in the retirement project.';
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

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
             WHERE p.id = (SELECT auth.uid())),
           false)
$fn$;
COMMENT ON FUNCTION public.is_admin_or_supervisor() IS
  'Means "admin tier OR supervisor" since 20261012200000 (was: literal admin or supervisor). Built on is_admin_tier(); rename decided in the retirement project.';
REVOKE ALL ON FUNCTION public.is_admin_or_supervisor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_or_supervisor() TO authenticated, service_role;

-- Postcondition: the helper contract (scripts/lib/admin-tier-contract.mjs). Problems accumulate and raise once.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  spec     record;
  f        regprocedure;
  p        record;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('public.has_admin_tier_role(text[])', 'i', false, NULL, 'ec29ea03f2b31188bd7818281ba901c2'),
      ('public.is_admin_tier()', 's', true, 'has_admin_tier_role', '89138df9085c1f10cfc9b4da4a0ec885'),
      ('public.is_admin()', 's', true, 'is_admin_tier', 'ba8f21072a6fb06411b9c84747805b41'),
      ('public.is_admin_or_supervisor()', 's', true, 'is_admin_tier', '9e7202824314a54241e8f607b1f51a3e')
    ) AS t(sig, vol, secdef, must_call, body_md5)
  LOOP
    f := to_regprocedure(spec.sig);
    IF f IS NULL THEN problems := problems || format('%s missing', spec.sig); CONTINUE; END IF;
    SELECT * INTO p FROM pg_proc WHERE oid = f;
    IF p.provolatile::text <> spec.vol THEN problems := problems || format('%s volatility is %s, expected %s', spec.sig, p.provolatile, spec.vol); END IF;
    IF p.prosecdef <> spec.secdef THEN problems := problems || format('%s security definer is %s', spec.sig, p.prosecdef); END IF;
    IF pg_get_userbyid(p.proowner) <> 'postgres' THEN problems := problems || format('%s owner is %s', spec.sig, pg_get_userbyid(p.proowner)); END IF;
    IF NOT coalesce('search_path=""' = ANY (p.proconfig), false) THEN problems := problems || format('%s search_path not pinned to empty (proconfig %s)', spec.sig, p.proconfig); END IF;
    IF NOT has_function_privilege('authenticated', f, 'EXECUTE') THEN problems := problems || format('%s not executable by authenticated', spec.sig); END IF;
    IF has_function_privilege('anon', f, 'EXECUTE') THEN problems := problems || format('%s executable by anon', spec.sig); END IF;
    IF p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) THEN
      problems := problems || format('%s executable by PUBLIC', spec.sig);
    END IF;
    IF spec.must_call IS NOT NULL AND p.prosrc !~ (spec.must_call || '\s*\(') THEN problems := problems || format('%s body does not call %s()', spec.sig, spec.must_call); END IF;
    IF spec.must_call IS NOT NULL AND position('''admin''' IN p.prosrc) > 0 THEN problems := problems || format('%s body checks the admin literal', spec.sig); END IF;
    -- Fingerprint: collapse whitespace FIRST, then btrim (btrim alone strips only spaces). Same as
    -- bodyFingerprint() in scripts/lib/admin-tier-contract.mjs; the "fingerprint parity" arm proves it.
    IF octet_length(p.prosrc) <> char_length(p.prosrc) THEN
      problems := problems || format('%s body holds non-ASCII characters', spec.sig);
    END IF;
    IF md5(btrim(regexp_replace(p.prosrc, '\s+', ' ', 'g'))) IS DISTINCT FROM spec.body_md5 THEN
      problems := problems || format('%s body differs from the reviewed definition', spec.sig);
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'admin-tier helper postcondition: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
-- END UNIT
