-- Admin-tier RLS rewrite, PR 1, unit (b): profiles_elevated_implies_admin (NOT VALID).
--
-- WHY. Until the retirement project (R3) stops injecting 'admin', a super_admin or department_manager
-- profile WITHOUT 'admin' silently loses access to every legacy policy (308 after PR 1) while the app,
-- which reads the tier, still shows the menus. Prod 2026-10-08: 0 such profiles. Every app writer keeps
-- 'admin' beside an elevation (mergeAdminRoles, withPreservedRbacRoles). The SQL writers were audited
-- 2026-10-12 (see the PR). This makes the silent state a loud 23514 at save time.
-- Removed again in R3, step 2 (while injection is still on).
--
-- LOCKS. ADD CONSTRAINT … NOT VALID takes ACCESS EXCLUSIVE on profiles briefly. Apply in the quiet
-- window (02:00–04:00 PHT); lock_timeout 2s means it fails cleanly instead of queueing every reader
-- behind it. Unit template T1 (docs/rls/apply-path-findings.md): lock_timeout 2s + transaction_timeout 20s,
-- one DO block. No destructive keyword anywhere, comments included (the Supabase MCP asks its own confirmation). VALIDATE is the
-- next migration (SHARE UPDATE EXCLUSIVE). Restore: docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql §(b).

-- BEGIN UNIT
DO $unit$
DECLARE
  want text;
  have text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  -- The intended expression, deparsed by THIS server from a temp table with the same column, so the
  -- comparison is exact without hard-coding pg_get_expr's spelling. A same-name constraint with any
  -- other meaning (e.g. "admin OR guard") must fail, never be accepted by an existence check.
  IF to_regclass('pg_temp._admin_tier_check_ref') IS NULL THEN
    CREATE TEMP TABLE _admin_tier_check_ref (roles text[]);
    ALTER TABLE _admin_tier_check_ref ADD CONSTRAINT ref
      CHECK (NOT (roles && ARRAY['super_admin', 'department_manager']::text[]) OR roles @> ARRAY['admin']::text[]);
  END IF;
  SELECT pg_get_expr(conbin, conrelid) INTO want FROM pg_constraint
   WHERE conrelid = 'pg_temp._admin_tier_check_ref'::regclass AND conname = 'ref';

  SELECT pg_get_expr(conbin, conrelid) INTO have FROM pg_constraint
   WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_elevated_implies_admin' AND contype = 'c';
  IF have IS NULL THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_elevated_implies_admin
      CHECK (NOT (roles && ARRAY['super_admin', 'department_manager']::text[]) OR roles @> ARRAY['admin']::text[])
      NOT VALID;
    SELECT pg_get_expr(conbin, conrelid) INTO have FROM pg_constraint
     WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_elevated_implies_admin' AND contype = 'c';
  END IF;
  IF have IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'profiles_elevated_implies_admin exists with a different definition: % (expected %); remove it first', have, want;
  END IF;
END $unit$;
-- END UNIT
