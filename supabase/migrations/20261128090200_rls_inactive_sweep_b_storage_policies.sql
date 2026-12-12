-- Inactive-admin sweep (#2069), part B: the storage.objects policies. A deactivated ('inactive') or 'pending' account that still holds a role no longer passes
-- these policies: each gets `(SELECT public.is_active_user()) AND (...)` around its role arms, and the literal 'admin' atom becomes
-- (SELECT public.is_admin_tier()). Roles, cmd, PERMISSIVE and every non-role arm keep their meaning; policies written for super_admin /
-- department_manager only, or for supervisors only, keep exactly those roles (they are only wrapped).
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE on storage.objects briefly; T1 caps (lock 2 s, transaction 20 s). Apply in the 02:00-04:00 PHT quiet window.
-- Restore: docs/runbooks/2026-11-14-rls-inactive-admin-sweep-restore.sql section B. Proof: supabase/tests/rls_inactive_admin_sweep.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "mcdo_org_charts_insert" ON storage."objects";
  CREATE POLICY "mcdo_org_charts_insert" ON storage."objects"
      AS PERMISSIVE FOR INSERT TO authenticated
      WITH CHECK ((bucket_id = 'mcdo-org-charts'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "mcdo_org_charts_select" ON storage."objects";
  CREATE POLICY "mcdo_org_charts_select" ON storage."objects"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((bucket_id = 'mcdo-org-charts'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "mcdo_org_charts_delete" ON storage."objects";
  CREATE POLICY "mcdo_org_charts_delete" ON storage."objects"
      AS PERMISSIVE FOR DELETE TO authenticated
      USING ((bucket_id = 'mcdo-org-charts'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "employee_documents_renewals_delete" ON storage."objects";
  CREATE POLICY "employee_documents_renewals_delete" ON storage."objects"
      AS PERMISSIVE FOR DELETE TO authenticated
      USING ((bucket_id = 'employee-documents'::text) AND (name ~~ 'renewals/%'::text) AND (SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[])));

  DROP POLICY IF EXISTS "employee_documents_renewals_insert" ON storage."objects";
  CREATE POLICY "employee_documents_renewals_insert" ON storage."objects"
      AS PERMISSIVE FOR INSERT TO authenticated
      WITH CHECK ((bucket_id = 'employee-documents'::text) AND (name ~~ 'renewals/%'::text) AND (SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[])));

  DROP POLICY IF EXISTS "employee_documents_obj_select" ON storage."objects";
  CREATE POLICY "employee_documents_obj_select" ON storage."objects"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((bucket_id = 'employee-documents'::text) AND (SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[]))));

  DROP POLICY IF EXISTS "employee_documents_obj_delete" ON storage."objects";
  CREATE POLICY "employee_documents_obj_delete" ON storage."objects"
      AS PERMISSIVE FOR DELETE TO authenticated
      USING ((bucket_id = 'employee-documents'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "employee_documents_obj_insert" ON storage."objects";
  CREATE POLICY "employee_documents_obj_insert" ON storage."objects"
      AS PERMISSIVE FOR INSERT TO authenticated
      WITH CHECK ((bucket_id = 'employee-documents'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "awol_letters_insert" ON storage."objects";
  CREATE POLICY "awol_letters_insert" ON storage."objects"
      AS PERMISSIVE FOR INSERT TO authenticated
      WITH CHECK ((bucket_id = 'awol-letters'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "applicant_documents_select" ON storage."objects";
  CREATE POLICY "applicant_documents_select" ON storage."objects"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((bucket_id = 'applicant-documents'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "applicant_documents_delete" ON storage."objects";
  CREATE POLICY "applicant_documents_delete" ON storage."objects"
      AS PERMISSIVE FOR DELETE TO authenticated
      USING ((bucket_id = 'applicant-documents'::text) AND (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  -- Postconditions (problems accumulate, raise once).
  FOR r IN WITH want(sch, tbl, pol, cmd, u, c, tier) AS (VALUES
      ('storage'::text, 'objects'::text, 'mcdo_org_charts_insert'::text, 'INSERT'::text, false, true, true),
      ('storage'::text, 'objects'::text, 'mcdo_org_charts_select'::text, 'SELECT'::text, true, false, true),
      ('storage'::text, 'objects'::text, 'mcdo_org_charts_delete'::text, 'DELETE'::text, true, false, true),
      ('storage'::text, 'objects'::text, 'employee_documents_renewals_delete'::text, 'DELETE'::text, true, false, false),
      ('storage'::text, 'objects'::text, 'employee_documents_renewals_insert'::text, 'INSERT'::text, false, true, false),
      ('storage'::text, 'objects'::text, 'employee_documents_obj_select'::text, 'SELECT'::text, true, false, true),
      ('storage'::text, 'objects'::text, 'employee_documents_obj_delete'::text, 'DELETE'::text, true, false, true),
      ('storage'::text, 'objects'::text, 'employee_documents_obj_insert'::text, 'INSERT'::text, false, true, true),
      ('storage'::text, 'objects'::text, 'awol_letters_insert'::text, 'INSERT'::text, false, true, true),
      ('storage'::text, 'objects'::text, 'applicant_documents_select'::text, 'SELECT'::text, true, false, true),
      ('storage'::text, 'objects'::text, 'applicant_documents_delete'::text, 'DELETE'::text, true, false, true))
    SELECT w.*, h.policyname, h.permissive::text AS perm, h.roles, h.cmd::text AS hcmd, h.qual, h.with_check
      FROM want w LEFT JOIN pg_policies h ON h.schemaname = w.sch AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
  LOOP
    IF r.policyname IS NULL THEN problems := problems || format('missing policy %s.%s.%s', r.sch, r.tbl, r.pol); CONTINUE; END IF;
    IF r.perm IS DISTINCT FROM 'PERMISSIVE' OR r.hcmd IS DISTINCT FROM r.cmd OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(r.roles) x) IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
      problems := problems || format('cmd/roles/permissive differ: %s.%s.%s', r.sch, r.tbl, r.pol);
    END IF;
    IF r.u AND coalesce(r.qual, '') !~ 'is_active_user\(\)' THEN problems := problems || format('no active-user gate (USING): %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.c AND coalesce(r.with_check, '') !~ 'is_active_user\(\)' THEN problems := problems || format('no active-user gate (WITH CHECK): %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.tier AND (coalesce(r.qual, '') || ' ' || coalesce(r.with_check, '')) !~ 'is_admin_tier\(\)' THEN problems := problems || format('not on the tier: %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.tier AND (coalesce(r.qual, '') || ' ' || coalesce(r.with_check, '')) ~ '''admin''::text|''\{[^'']*\madmin\M' THEN problems := problems || format('still literal admin: %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'inactive-admin sweep B storage: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END UNIT
