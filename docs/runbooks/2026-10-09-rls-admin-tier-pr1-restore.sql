-- RESTORE for admin-tier RLS PR 1 (docs/superpowers/specs/2026-10-08-rls-admin-tier-pr1-design.md §3.5).
-- Two sections, each between its markers; each runs alone with apply_migration (name:
-- restore_admin_tier_pr1_a / _b). Arms: scripts/sql-arms/20261009090300-pr1-restore.mjs.
-- Decision 5 (owner, 2026-10-08): Claude may run a section unasked if a postcondition, smoke check or a
-- Sentry 42501/42P17 spike trips within 15 minutes of that unit's apply, then reports.
-- Bodies are verbatim from prod's pg_get_functiondef, captured 2026-10-09 (Task 0: pr1-prod-helpers-before.json).
-- Re-check them against prod pg_get_functiondef immediately before the PR 1 apply (Task 14) and record the date.

-- BEGIN RESTORE A
-- §(a) put is_admin() / is_admin_or_supervisor() back to prod's pre-PR-1 bodies, config and ACL.
-- CREATE OR REPLACE FUNCTION locks only the function, never a table.
-- has_admin_tier_role() and is_admin_tier() stay: unused after this, harmless, and a helper that might be
-- in use is never dropped.
CREATE OR REPLACE FUNCTION public.is_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and roles @> array['admin']::text[]
  );
$function$;
CREATE OR REPLACE FUNCTION public.is_admin_or_supervisor()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and roles && array['admin', 'supervisor']::text[]
  );
$function$;
REVOKE ALL ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() TO authenticated, service_role;
COMMENT ON FUNCTION public.is_admin() IS NULL;
COMMENT ON FUNCTION public.is_admin_or_supervisor() IS NULL;
-- END RESTORE A

-- BEGIN RESTORE B
-- §(b) drop the CHECK. DROP CONSTRAINT needs ACCESS EXCLUSIVE on profiles, so it is bounded exactly like
-- the forward unit: template T1 (lock_timeout 2s + transaction_timeout 20s, one DO block). On
-- "canceling statement due to lock timeout": nothing changed. Retry after 60 s, at most 3 tries, then
-- report. Never retry in a tight loop, because each wait queues profile readers behind it for up to 2 s.
-- The DROP sits inside the DO block, which the Supabase MCP applies (probe P6a; only a top-level DROP is
-- refused, P6g: docs/rls/apply-path-findings.md). Backstop: if apply_migration ever answers "Invalid or
-- expired requestState", nothing was applied; hand the owner this DO block at once for the Supabase
-- dashboard SQL editor, and say so in the report.
DO $restore_b$
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_elevated_implies_admin;
END $restore_b$;
-- END RESTORE B
