-- pipeline: apply-after-deploy
-- supabase/migrations/20270201110200_dmc_tables_section_view.sql
--
-- WHY (#3175, follow-up of #2938 / #2860): an admin barred from the DMC section ('all' or 'read' restriction on 'manhour-dmc' for every one of
-- their classifications; the page and every DMC action refuse them, canViewSection in lib/admin-rbac/access.ts) could still read every DMC sheet
-- (public.dmc_documents) and every guard line item (public.dmc_line_items) straight from the database: dmc_documents_staff_select admitted every
-- active admin-tier account, dmc_line_items_staff_select every profile holding the 'admin' literal, and the FOR ALL edit policies
-- (dmc_documents_admin_all, dmc_line_items_admin_all, 20270116101800) are OR'ed with them and admit a 'read'-restricted admin as soon as one
-- classification is not write-restricted. 20270116101800 kept those reads on purpose; 20270118130100 (dmc_sign_tokens) and 20270120150000
-- (dmc_signed_scans, the bucket) already followed the child-key VIEW predicate. These two tables were the last DMC data an admin barred from the
-- section read through the database; section 4 below brings those three policies to the two-key predicate; the same PR also closes the two other doors (the definer RPCs, 20270201110300; the Manhour archive page and its signed links, app).
--
-- WHAT: the VIEW predicate, inlined (no new function), applied with ALTER POLICY (same names, commands and
-- roles; no policy is ever absent, no DROP). VIEW = the right to open the page: the Manhour layout needs view on 'manhour' and the DMC page ALSO on
-- 'manhour-dmc' (nested gate, lib/nav/hubs.ts), so every VIEW check below tests BOTH keys, each as "one classification with no 'all' / 'read'
-- restriction on that key" (#3175 R1-B1, R2-F2):
--   1. dmc_documents_staff_select   the admin-tier branch (is_admin_tier()) becomes the view predicate: an active account in the admin tier that
--      may VIEW 'manhour' and 'manhour-dmc' (an active super admin / department manager always; any other admin needs, for each of the two keys, one classification with no 'all' or
--      'read' restriction; an admin with no classification at all sees nothing, as the page). The second branch (an SA /
--      supervisor reads their own store's rows, dmc_viewer_detachment_ids(), which is empty for every admin-tier account) is UNCHANGED.
--   2. dmc_line_items_staff_select  the admin literal gate becomes the same view predicate. There is no supervisor / SA policy on this table.
--   3. dmc_documents_admin_all, dmc_line_items_admin_all, dmc_sign_tokens_admin_all (FOR ALL): USING + WITH CHECK become the section-edit predicate AND the view predicate
--      (the shape dmc_sign_tokens_admin_all has had since 20270118130100 for the child key alone, each on its own classification set). FOR ALL also covers
--      SELECT, so without this a 'read'-restricted admin (edit allowed) would keep reading the tables through it, and a parent-restricted editor the
--      signing status through dmc_sign_tokens_admin_all, OR'ed past the narrowed staff_select (R3-B1). An editor who may also view, and a super admin /
--      department manager, keep every write the server actions make; only an admin who cannot VIEW the section loses the direct writes.
--   4. dmc_documents_obj_select (storage.objects, bucket 'dmc-documents'), dmc_signed_scans_select, dmc_sign_tokens_staff_select: the same two-key
--      predicate in place of the child-key one, every other condition of each policy unchanged (R2-F2).
--
-- WHO STILL READS (audit of every non-service-role read of the two tables before narrowing):
--   * the DMC admin pages and actions (manhour/dmc list, store-period page, unsigned tab, verifyDmcIntegrity, checkDmcDrift, generateClientBundle):
--     all behind the DMC view check (both keys), which this predicate mirrors: unchanged.
--   * generateDmc / regenerateDmc / uploadSignedScan (and refreshBeyondSupplement behind them): edit-gated; they now also check canViewSection (app
--     change in the same PR) so a read-restricted editor gets a clear refusal instead of an RLS error.
--   * the AWOL notices review page and the Launchpad "Pending DMCs" tile were session reads for admins who may lack the section: both moved to the
--     service-role client behind their own admin gates (this PR, deployed BEFORE this migration, hence the marker on line 1).
--   * SA / supervisor reads (SA DMC print page + list + actions, supervisor portal badge): non-admin, served by the untouched supervisor branch of
--     dmc_documents_staff_select (the SA pages refuse admin-tier accounts before reading); the portal badge already uses the service role.
--   * the Manhour archive page and its signed-link action read v_manhour_archive with the service role behind the 'manhour' key only: they now
--     leave out the 'live' (dmc_documents) rows and refuse a 'dmc-documents' file unless the viewer may view 'manhour-dmc' (app change, this PR).
--   * service role (client portal, crons, SA home card, overdue reminder, e2e seeds) and SECURITY DEFINER RPCs (sa_save_dmc, dmc_attach_signed_scan):
--     not subject to RLS. dmc_regenerate and dmc_refresh_beyond_supplement are definer too, so RLS cannot refuse them: 20270201110300 adds the same
--     VIEW predicate inside both functions.
--
-- ORDER: applied AFTER the deploy (marker on line 1): the old AWOL notices page and Launchpad tile read through the session client and would show
-- an admin barred from the section "no signed DMC" / a zero count until the new build is live. The new app also works before the migration.
-- ROLLBACK: ALTER POLICY the five policies (and the three of section 4, back to the child-key predicate of 20270120150000 / 20270118130100) back to their previous definitions:
--   dmc_documents_staff_select: USING ((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR (detachment_id = ANY ((SELECT public.dmc_viewer_detachment_ids())::uuid[])
--                               AND client_id = (SELECT d.client_id FROM public.detachments d WHERE d.id = dmc_documents.detachment_id))))
--   dmc_line_items_staff_select: USING ((SELECT public.is_active_user()) AND (SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin'::text])))
--   dmc_documents_admin_all, dmc_line_items_admin_all: the 'all' / 'write' section-edit predicate of 20270116101800, USING and WITH CHECK, verbatim;
--   dmc_sign_tokens_admin_all: the 'manhour-dmc' edit + view predicate of 20270118130100 (section 2), USING and WITH CHECK, verbatim;
-- and restore the admin-tier baseline entry for dmc_line_items_staff_select; regenerate docs/rls/policies.snapshot.json.

set local lock_timeout = '5s';

-- 1. saved DMC records: admin tier reads follow the section VIEW right; the SA / supervisor own-store branch is unchanged
ALTER POLICY dmc_documents_staff_select ON public.dmc_documents TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      (SELECT EXISTS (
        SELECT 1 FROM public.profiles p
         WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
           AND public.has_admin_tier_role(p.roles)
           AND (
             p.roles && ARRAY['super_admin', 'department_manager']::text[]
             OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
             )
           )
      ))
      OR (
        detachment_id = ANY ((SELECT public.dmc_viewer_detachment_ids())::uuid[])
        AND client_id = (SELECT d.client_id FROM public.detachments d WHERE d.id = dmc_documents.detachment_id)
      )
    )
  );

-- 2. guard line items
ALTER POLICY dmc_line_items_staff_select ON public.dmc_line_items TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
           EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
           )
           AND EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
           )
           )
         )
    ))
  );

-- 3. the FOR ALL edit policies also answer SELECT: edit AND view, so a 'read'-restricted editor does not read through them
ALTER POLICY dmc_documents_admin_all ON public.dmc_documents TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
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
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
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
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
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
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  );


-- the signing-link table has the same FOR ALL policy (20270118130100): it also answers SELECT, and it tests the child key only, so it OR's past the
-- narrowed dmc_sign_tokens_staff_select of section 4 (#3175 R3-B1)
ALTER POLICY dmc_sign_tokens_admin_all ON public.dmc_sign_tokens TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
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
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  );


-- 4. the three other read policies of the DMC data (#3175 R2-F2): same two-key VIEW predicate, every other condition exactly as the policy has it.
-- Without this an admin restricted on the parent 'manhour' section only still lists and downloads every generated sheet and signed scan in the
-- dmc-documents bucket and reads the signing-link status, although the tables above now hide the same sheets from them.
ALTER POLICY dmc_documents_obj_select ON storage.objects TO authenticated
  USING (
    bucket_id = 'dmc-documents'
    AND (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  );

ALTER POLICY dmc_signed_scans_select ON public.dmc_signed_scans TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (SELECT 1 FROM public.dmc_documents d WHERE d.id = dmc_signed_scans.document_id)
    AND (
      NOT (SELECT public.is_admin_tier())
      OR (SELECT EXISTS (
        SELECT 1 FROM public.profiles p
         WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
           AND public.has_admin_tier_role(p.roles)
           AND (
             p.roles && ARRAY['super_admin', 'department_manager']::text[]
             OR (
               EXISTS (
                 SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                  WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                     WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
               )
               AND EXISTS (
                 SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                  WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                     WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
               )
             )
           )
      ))
    )
  );

ALTER POLICY dmc_sign_tokens_staff_select ON public.dmc_sign_tokens TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  );
