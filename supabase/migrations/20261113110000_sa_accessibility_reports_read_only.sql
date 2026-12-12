-- #1855: public.sa_accessibility_reports becomes READ-ONLY for every session role.
-- WHY. The table is retired: #1839 deleted the last app writer (the Supervisor Accessibility offline replay handler), and the admin
-- archive (lib/accessibility-archive/read.ts, /dashboard/admin/reports/supervisor-accessibility) only SELECTs. But two write policies
-- were still live, and one of them is an exposure: "accessibility: sa insert" (20261019120000) checks is_active_user, submitted_by =
-- auth.uid() and an sa_id tie to the caller's own employee record, and NOTHING about store scope (assertSaStoreAccess) or the
-- inspection_submit rate limit, which lived only in the deleted app code. Any signed-in SA could therefore POST rows for any store_id
-- straight to PostgREST, and those rows surface in the admin archive. "accessibility: admin update" (literal ARRAY['admin'], listed in
-- docs/rls/admin-tier-baseline.json) has no caller either. authenticated also still held table-level DELETE (no policy, so inert today).
-- WHAT.
--   1. DROP POLICY "accessibility: sa insert" and "accessibility: admin update". The SELECT policy "accessibility: read own or higher"
--      (20261029100100: own / linked / supervisor / admin tier) is UNCHANGED; the archive keeps reading through it.
--   2. REVOKE ALL on the table from PUBLIC, anon and authenticated, then GRANT SELECT back to authenticated (inside one block, so one
--      transaction): no INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER / MAINTAIN, table-level or column-level, for any session
--      role. service_role keeps ALL (the cron and service-role paths, and any DB-owner maintenance, are untouched).
-- WRITER AUDIT (done before dropping UPDATE; the policy would otherwise break a SECURITY INVOKER writer silently, 0 rows and no error).
--   * No function, trigger or cron in supabase/migrations INSERTs / UPDATEs / DELETEs this table; the only references are SELECTs (the
--     sa_other_activities_with_prev* RPCs read submitted_by / created_at; the orphan-photo cron reads photo_url), FK / index DDL and
--     the column-add 20260612120100. The table has no triggers of its own (the option_list triggers are on public.accessibility_reports,
--     a different table). The application code references it only in lib/accessibility-archive/read.ts (two SELECTs).
--   * No dynamic SQL reaches it: lib/dmc/placeholder-history-inventory.json lists (sa_accessibility_reports, sa_id) only as a CLASSIFIED
--     foreign key for scripts/check-placeholder-history.mjs (a catalog read), and reclassify_employee / reclassify_employee_atomic touch
--     neither this table nor any generic FK-driven UPDATE.
--   * Referential actions on employees(id) run as the table owner, not as a session role, so the REVOKE does not affect them.
--
-- DROP POLICY sits inside a DO block: the Supabase MCP apply path refuses a TOP-LEVEL DROP, and prod must run exactly this file (same as
-- 20261029100100). lock_timeout is set INSIDE the block (a top-level SET LOCAL is a no-op when the file is applied statement by statement):
-- the block waits at most 3 s for the table lock and, on a timeout, applied NOTHING. Every statement is idempotent, so a replay is safe.
-- Prod gets this only with the owner's explicit go (AGENTS.md "Schema changes").
-- BEGIN SA ACCESSIBILITY READ ONLY
DO $ro$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  DROP POLICY IF EXISTS "accessibility: sa insert" ON public.sa_accessibility_reports;
  DROP POLICY IF EXISTS "accessibility: admin update" ON public.sa_accessibility_reports;
  REVOKE ALL ON TABLE public.sa_accessibility_reports FROM PUBLIC, anon, authenticated;
  GRANT SELECT ON TABLE public.sa_accessibility_reports TO authenticated;
END $ro$;

-- Postcondition. Accumulates every defect and raises ONCE (a red replay is then a complete worklist); every append is typed text.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sel    text;
  v_extra  text;
  v_acl    text;
BEGIN
  -- policies: exactly the SELECT policy remains, in its 20261029100100 shape
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.sa_accessibility_reports'::regclass) <> 1 THEN
    problems := problems || format('expected exactly one policy on sa_accessibility_reports, found %s', (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.sa_accessibility_reports'::regclass));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.sa_accessibility_reports'::regclass AND polname IN ('accessibility: sa insert', 'accessibility: admin update')) THEN
    problems := problems || 'a retired write policy is still on sa_accessibility_reports'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.sa_accessibility_reports'::regclass AND polcmd <> 'r') THEN
    problems := problems || 'sa_accessibility_reports still has a non-SELECT policy'::text;
  END IF;
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO v_sel FROM pg_policy p
   WHERE p.polrelid = 'public.sa_accessibility_reports'::regclass AND p.polname = 'accessibility: read own or higher' AND p.polcmd = 'r';
  IF v_sel IS NULL OR v_sel NOT LIKE '%linked_user_ids%' OR v_sel NOT LIKE '%is_admin_tier%' OR v_sel NOT LIKE '%submitted_by%'
     OR v_sel LIKE '%''admin''%' OR v_sel ~ '\mfalse\M' THEN
    problems := problems || format('SELECT policy "accessibility: read own or higher" is not in the expected shape: %s', coalesce(v_sel, '(missing)'));
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sa_accessibility_reports'::regclass) THEN
    problems := problems || 'row level security is off on sa_accessibility_reports'::text;
  END IF;

  -- table-level ACL (relacl): PUBLIC and anon hold nothing; authenticated holds exactly SELECT
  SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || '=' || a.privilege_type, ', ' ORDER BY a.grantee, a.privilege_type)
    INTO v_extra
    FROM pg_class c, LATERAL aclexplode(c.relacl) a
   WHERE c.oid = 'public.sa_accessibility_reports'::regclass
     AND (a.grantee = 0
          OR a.grantee = 'anon'::regrole
          OR (a.grantee = 'authenticated'::regrole AND a.privilege_type <> 'SELECT'));
  IF v_extra IS NOT NULL THEN
    problems := problems || format('unexpected table privileges on sa_accessibility_reports: %s', v_extra);
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_accessibility_reports', 'SELECT') THEN
    problems := problems || 'authenticated LOST SELECT on sa_accessibility_reports (the admin archive reads it)'::text;
  END IF;
  -- has_table_privilege with a list is true when ANY listed privilege is held, so test each one on its own and name what is missing
  SELECT string_agg(p, ', ' ORDER BY p) INTO v_extra
    FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p
   WHERE NOT has_table_privilege('service_role', 'public.sa_accessibility_reports', p);
  IF v_extra IS NOT NULL THEN
    problems := problems || format('service_role lost its privileges on sa_accessibility_reports: %s', v_extra);
  END IF;

  -- column-level ACLs (pg_attribute.attacl): PUBLIC / anon / authenticated may hold none on any column
  SELECT string_agg(att.attname || ':' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || '=' || a.privilege_type, ', ' ORDER BY att.attname)
    INTO v_acl
    FROM pg_attribute att, LATERAL aclexplode(att.attacl) a
   WHERE att.attrelid = 'public.sa_accessibility_reports'::regclass AND att.attacl IS NOT NULL AND NOT att.attisdropped
     AND (a.grantee = 0 OR a.grantee = 'anon'::regrole OR a.grantee = 'authenticated'::regrole);
  IF v_acl IS NOT NULL THEN
    problems := problems || format('unexpected column privileges on sa_accessibility_reports: %s', v_acl);
  END IF;

  -- effective privileges as the session roles resolve them (has_table_privilege folds PUBLIC, relacl and attacl together)
  IF has_table_privilege('anon', 'public.sa_accessibility_reports', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
    problems := problems || 'anon still holds a privilege on sa_accessibility_reports'::text;
  END IF;
  IF has_table_privilege('authenticated', 'public.sa_accessibility_reports', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
    problems := problems || 'authenticated still holds a write-class privilege on sa_accessibility_reports'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute att
              WHERE att.attrelid = 'public.sa_accessibility_reports'::regclass AND att.attnum > 0 AND NOT att.attisdropped
                AND (has_column_privilege('authenticated', att.attrelid, att.attnum, 'INSERT')
                  OR has_column_privilege('authenticated', att.attrelid, att.attnum, 'UPDATE')
                  OR has_column_privilege('anon', att.attrelid, att.attnum, 'SELECT')
                  OR has_column_privilege('anon', att.attrelid, att.attnum, 'INSERT')
                  OR has_column_privilege('anon', att.attrelid, att.attnum, 'UPDATE'))) THEN
    problems := problems || 'a column of sa_accessibility_reports is still writable by authenticated or accessible to anon (effective column privilege)'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'20261113110000: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
-- END SA ACCESSIBILITY READ ONLY
