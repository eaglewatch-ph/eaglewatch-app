-- public.audit_log and public.admin_impersonations: deny-all for session roles.
--
-- Public-copy item 1c. The three policies on these two tables compared auth.users.email with one
-- hard-coded address (the owner's own). That address must not sit in the published tree, and the
-- policies never let anybody in anyway:
--
--   BEFORE (production, read-only check 2026-11-23): every predicate reads auth.users, and
--     `authenticated` holds no SELECT on auth.users, so the predicate cannot be evaluated and every
--     session read or write of either table fails with 42501. Nobody could use these tables through
--     a session (the owner included). `authenticated` still carried table privileges on both, which is
--     only what the failing predicate stood in front of.
--   AFTER: the same effective access, stated honestly. No policy, no session grant: every session
--     read or write fails with "permission denied for table". Nobody can use them through a session.
--
-- Two reads use the session client and are refused before and still refused after this change:
-- lib/dashboard/actions/critical-alerts.ts:62 and app/dashboard/admin/manhour/manpower-deviation/page.tsx:1390.
-- Everything else the app does with them runs as service_role (createAdminClient(): audit-log page, export,
-- purge, impersonation start/stop, DAR/DMC history, users, rate limits, lib/audit-log.ts writes) and
-- bypasses RLS on its own grants. service_role is not touched here. No data changes.
--
-- Why not "super_admin role instead of the address": that would GRANT, for the first time, direct
-- PostgREST delete of the audit trail (bypassing the app's cut-off and purge logging) and
-- unrestricted DML on the impersonation log to a session, while the database does not stop an admin
-- from writing profiles.roles outside the app's grant action. New exposure, not parity.
--
-- RLS stays ENABLED on both tables (a later GRANT with no policy then still admits no rows).
-- The REVOKE satisfies the relation-grant invariant (scripts/check-relation-grants.mjs): a table whose
-- RLS admits no session rows must not carry a session grant.
--
-- LOCKS: DROP POLICY takes ACCESS EXCLUSIVE on the table briefly; every audited action inserts into
-- audit_log, so the lock wait is capped (lock_timeout, set inside the block) and the migration fails
-- fast instead of queueing behind them. Idempotent.
--
-- No file-level BEGIN / COMMIT: the caller owns the transaction (a dry run is `begin; ...; rollback;`, and a
-- COMMIT here would make it permanent). DROP POLICY sits inside a DO block because the Supabase MCP apply
-- path refuses a TOP-LEVEL DROP and prod must run exactly this file; lock_timeout is set INSIDE the block
-- (a top-level SET LOCAL is a no-op when the file is applied statement by statement). Same shape as
-- 20261113110000_sa_accessibility_reports_read_only.sql.
--
-- The drops, the REVOKE and the postcondition are ONE statement, so a failed postcondition rolls the
-- drops and the REVOKE back on every apply path (a separate check block would leave them committed).
-- The postcondition is read from the catalog at apply time. The REVOKE names PUBLIC, anon and
-- authenticated (a table-level REVOKE also removes that grantee's column privileges from the same
-- grantor) but cannot clear a grant, table- or column-level, made by another grantor, so every
-- table ACL entry is read (grantee 0 = PUBLIC), as are column-level ACLs; every verb is asked of
-- has_table_privilege too.
DO $deny$
DECLARE
  t        text;
  v_oid    regclass;
  verb     text;
  who      text;
  problems text[] := '{}';
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  DROP POLICY IF EXISTS "admin_impersonations: super-admin all" ON public.admin_impersonations;
  DROP POLICY IF EXISTS "audit_log: super-admin read" ON public.audit_log;
  DROP POLICY IF EXISTS "audit_log: super-admin delete" ON public.audit_log;
  REVOKE ALL ON public.audit_log, public.admin_impersonations FROM PUBLIC, anon, authenticated;

  FOREACH t IN ARRAY ARRAY['audit_log', 'admin_impersonations'] LOOP
    v_oid := to_regclass('public.' || t);
    IF v_oid IS NULL THEN
      problems := problems || format('public.%s is missing', t);
      CONTINUE;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_oid) THEN
      problems := problems || format('public.%s still has a policy', t);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = v_oid AND relrowsecurity) THEN
      problems := problems || format('public.%s has row level security off', t);
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = v_oid AND (a.grantee = 0 OR a.grantee IN ('anon'::regrole, 'authenticated'::regrole))
    ) OR EXISTS (
      SELECT 1 FROM pg_attribute att, aclexplode(att.attacl) a
      WHERE att.attrelid = v_oid AND att.attnum > 0 AND NOT att.attisdropped
        AND (a.grantee = 0 OR a.grantee IN ('anon'::regrole, 'authenticated'::regrole))
    ) THEN
      problems := problems || format('public.%s still carries a grant to PUBLIC, anon or authenticated', t);
    END IF;

    FOREACH who IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      FOREACH verb IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(who, v_oid, verb) THEN
          problems := problems || format('%s can still %s public.%s', who, verb, t);
        END IF;
      END LOOP;
      IF has_any_column_privilege(who, v_oid, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        problems := problems || format('%s holds a column privilege on public.%s', who, t);
      END IF;
    END LOOP;

    -- Positive control: the app's service-role paths must keep working.
    FOREACH verb IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF NOT has_table_privilege('service_role', v_oid, verb) THEN
        problems := problems || format('service_role lost %s on public.%s', verb, t);
      END IF;
    END LOOP;
  END LOOP;

  IF array_length(problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'audit_log / admin_impersonations deny-all postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $deny$;
