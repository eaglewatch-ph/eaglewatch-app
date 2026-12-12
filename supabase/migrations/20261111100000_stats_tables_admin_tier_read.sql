-- Statistics tables: readable by the active admin tier only (stats-correctness plan, PR alpha, finding S4;
-- docs/brainstorms/2026-11-10-stats-correctness-plan.md).
--
-- WHY. deployment_stat_daily_read (20260817100000) and deployment_stat_import_state_read (20261103140000) were USING (true) TO authenticated:
-- any signed-in account (a guard, an SA, a supervisor) could read every org-wide figure straight from PostgREST, although the pages that show
-- them sit behind requireAdmin(). v_deployment_stat_coverage is security_invoker = true (20260817140000), so it inherits the base policy and
-- needs no change. Reader inventory (grep over app lib components scripts, 2026-11-10): every session-client reader is reached through
-- app/dashboard/admin/** (requireAdmin) or AdminDashboard; the rest use the service role or SECURITY DEFINER functions, which bypass RLS.
--
-- THE CHANGE. Both SELECT policies are recreated as
--   FOR SELECT TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
-- the same shape as detachment_shift_audit_reviews. The admin tier is is_admin_tier(), never the literal 'admin' (AGENTS.md).
-- Grants: session writes are closed at the privilege level too (hard rule h29). deployment_stat_daily still carried INSERT/UPDATE/DELETE for
-- authenticated (a default-privileges leftover; 20260817100000 granted SELECT only, and no write policy exists), so RLS alone blocked writes.
-- Both tables now REVOKE ALL from PUBLIC, anon and authenticated and re-state SELECT for authenticated, the pattern of
-- deployment_stat_import_state in 20261103140000 (idempotent there). service_role is untouched. No write policy exists and none is added.
--
-- DEPLOY (RLS hard stop: owner go). Merge -> production deploy Ready -> dry run in begin; ...; rollback; through
-- scripts/rls-admin-tier/dry-run-wrap.mjs -> owner go -> apply_migration. Then verify: pg_policies.qual contains is_admin_tier for both
-- policies, an admin loads /dashboard/admin/deployment/statistics, and a non-admin session read returns 0 rows.
-- Old and new app code behave identically for admin readers.
--
-- ROLLBACK. docs/runbooks/2026-11-11-stats-read-gate-rollback.sql (recreates both policies with USING (true); it does NOT re-grant the session
-- writes, which were never intended). Hand-run; not a migration.

ALTER TABLE public.deployment_stat_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deployment_stat_import_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deployment_stat_daily_read ON public.deployment_stat_daily;
CREATE POLICY deployment_stat_daily_read
  ON public.deployment_stat_daily FOR SELECT
  TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

DROP POLICY IF EXISTS deployment_stat_import_state_read ON public.deployment_stat_import_state;
CREATE POLICY deployment_stat_import_state_read
  ON public.deployment_stat_import_state FOR SELECT
  TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

-- Grants (h29): SELECT only for sessions on both tables; service_role keeps its grants.
REVOKE ALL ON public.deployment_stat_daily FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deployment_stat_daily TO authenticated;
REVOKE ALL ON public.deployment_stat_import_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deployment_stat_import_state TO authenticated;

-- Postcondition (house pattern: 20261012200000): for each table, exactly one policy, a SELECT for authenticated that gates on both helpers;
-- authenticated holds SELECT and no other privilege; anon (and PUBLIC, which it inherits) holds nothing. Problems accumulate and raise once.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  t        text;
  n        int;
  pol      record;
BEGIN
  FOREACH t IN ARRAY ARRAY['deployment_stat_daily', 'deployment_stat_import_state'] LOOP
    SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = t;
    IF n <> 1 THEN problems := problems || format('%s has %s policies, expected exactly 1', t, n); END IF;
    FOR pol IN SELECT * FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      IF pol.cmd <> 'SELECT' THEN problems := problems || format('%s policy %s is for %s, expected SELECT', t, pol.policyname, pol.cmd); END IF;
      IF pol.roles IS DISTINCT FROM '{authenticated}'::name[] THEN problems := problems || format('%s policy %s roles are %s, expected {authenticated}', t, pol.policyname, pol.roles); END IF;
      IF coalesce(pol.qual, '') NOT LIKE '%is_active_user%' THEN problems := problems || format('%s policy %s does not gate on is_active_user', t, pol.policyname); END IF;
      IF coalesce(pol.qual, '') NOT LIKE '%is_admin_tier%' THEN problems := problems || format('%s policy %s does not gate on is_admin_tier', t, pol.policyname); END IF;
    END LOOP;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN problems := problems || format('RLS is off on %s', t); END IF;
    -- Privileges from the ACL itself (aclexplode, so PG17 MAINTAIN is seen too): anon and PUBLIC (grantee 0) hold nothing, authenticated holds SELECT and nothing else.
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
               WHERE c.oid = format('public.%I', t)::regclass
                 AND (x.grantee IN ('anon'::regrole::oid, 0) OR (x.grantee = 'authenticated'::regrole::oid AND x.privilege_type <> 'SELECT'))) THEN
      problems := problems || format('a role holds a privilege beyond its allowance (authenticated SELECT only; anon/PUBLIC none) on %s', t);
    END IF;
    IF NOT has_table_privilege('authenticated', format('public.%I', t), 'SELECT') THEN problems := problems || format('authenticated lacks SELECT on %s', t); END IF;
    -- Nobody but the owner holds a column-level grant (it would sidestep the table-level verbs above).
    IF EXISTS (SELECT 1 FROM pg_attribute a, aclexplode(a.attacl) x
               WHERE a.attrelid = format('public.%I', t)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
                 AND x.grantee IN ('authenticated'::regrole::oid, 'anon'::regrole::oid, 0)) THEN
      problems := problems || format('column-level privileges on %s', t);
    END IF;
  END LOOP;
  -- The coverage view must keep running as the caller, or it would bypass the policy above.
  IF NOT coalesce((SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'public.v_deployment_stat_coverage'::regclass), false) THEN
    problems := problems || 'v_deployment_stat_coverage is not security_invoker'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'stats tables admin-tier read postcondition: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
