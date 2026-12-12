-- supabase/migrations/20270116101800_dmc_tables_section_edit.sql
--
-- WHY (#2860-#2862, review item R1-F1): 20270116101700 makes dmc_regenerate refuse an admin who is VIEW-ONLY on the 'manhour-dmc' section, but
-- the tables behind it still let that same admin write directly. dmc_documents_admin_all and dmc_line_items_admin_all were FOR ALL to any
-- active profile holding the 'admin' literal (every admin-tier account holds it), and authenticated has INSERT/UPDATE/DELETE on both tables, so a
-- PostgREST PATCH (voided_at) + POST (replacement row with any client, dates, created_by, pdf_path) voided and replaced a payroll / billing DMC with
-- no section check, no stale check and no file check. The dmc-documents bucket insert / delete policies had the same literal gate, so the same
-- account could also put files in, or remove files from, the bucket.
--
-- WHAT: the write side of those policies is narrowed to the SAME predicate dmc_regenerate uses (20270116101700): an active account in the admin
-- tier that may EDIT 'manhour-dmc' (an active super admin / department manager always; any other admin needs one classification with no 'all'
-- or 'write' restriction on the section), evaluated on one profile row. Each object keeps its name; the predicate is inlined (the same text in
-- every policy), no new function.
--   public.dmc_documents_admin_all     FOR ALL, USING + WITH CHECK = the section-edit predicate
--   public.dmc_line_items_admin_all    FOR ALL, USING + WITH CHECK = the section-edit predicate
--   storage.objects dmc_documents_obj_insert  (WITH CHECK) and dmc_documents_obj_delete (USING), bucket 'dmc-documents' only
-- There is no UPDATE policy on the bucket (nothing updates objects in place).
-- READS ARE UNCHANGED for the view-only admin: dmc_documents_staff_select (is_admin_tier), dmc_line_items_staff_select ('admin') and
-- dmc_documents_obj_select ('admin') are untouched and already carry every admin's SELECT; the FOR ALL policies above only add the section-edit
-- readers on top of them.
--
-- WHO STILL WRITES (checked before narrowing): every session-client (non service-role) write sits behind requireAdminSectionEdit('manhour-dmc')
-- (generateDmc, regenerateDmc, uploadSignedScan in app/dashboard/admin/manhour/dmc/actions.ts), which this predicate mirrors; everything else
-- uses the service-role client (storage uploads / removals, the client-portal signing actions, the drift cron, the SA print RPC) or a SECURITY
-- DEFINER RPC (dmc_regenerate, dmc_refresh_beyond_supplement, sa_save_dmc), none of which is subject to these policies.
--
-- ORDER: no app change; safe to apply any time after 20270116101700. A view-only admin's direct writes now fail with an RLS error.
-- ROLLBACK: recreate the four policies with their previous definitions (the admin literal gate plus is_active_user(), exactly as the
-- previous docs/rls/policies.snapshot.json holds them), and restore the admin-tier baseline entries.

set local lock_timeout = '5s';

-- The four policies are rewritten in place with ALTER POLICY (same name, same command type, same role), so no policy is ever absent
-- and the file needs no DROP.

ALTER POLICY dmc_documents_admin_all ON public.dmc_documents TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  );

ALTER POLICY dmc_line_items_admin_all ON public.dmc_line_items TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  );

ALTER POLICY dmc_documents_obj_insert ON storage.objects TO authenticated
  WITH CHECK (
    bucket_id = 'dmc-documents'
    AND (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  );

ALTER POLICY dmc_documents_obj_delete ON storage.objects TO authenticated
  USING (
    bucket_id = 'dmc-documents'
    AND (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
         )
    ))
  );
