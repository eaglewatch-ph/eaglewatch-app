-- 20260520_021400_dar_rls_supervisor_scope.sql
-- Tighten SELECT policies on DAR-family tables from "any authenticated"
-- to "admin OR supervisor of the detachment". Mirrors the supervisor-scope
-- pattern used elsewhere in the codebase (admin: profiles.roles @> ['admin'];
-- supervisor: detachment_supervisors join with auth.uid()).

-- detachment_posts
DROP POLICY IF EXISTS detachment_posts_select_authenticated ON public.detachment_posts;
CREATE POLICY detachment_posts_select_scoped
  ON public.detachment_posts FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON ds.employee_id = e.id
      WHERE ds.detachment_id = detachment_posts.detachment_id
        AND (e.user_id = (select auth.uid()) OR (select auth.uid()) = ANY(e.linked_user_ids))
    )
  );

-- dar_entries
DROP POLICY IF EXISTS dar_entries_select_authenticated ON public.dar_entries;
CREATE POLICY dar_entries_select_scoped
  ON public.dar_entries FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON ds.employee_id = e.id
      WHERE ds.detachment_id = dar_entries.detachment_id
        AND (e.user_id = (select auth.uid()) OR (select auth.uid()) = ANY(e.linked_user_ids))
    )
  );

-- dar_relief_coverage — scope via the joined dar_entries.detachment_id
DROP POLICY IF EXISTS dar_relief_coverage_select_auth ON public.dar_relief_coverage;
CREATE POLICY dar_relief_coverage_select_scoped
  ON public.dar_relief_coverage FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1
      FROM dar_entries de
      JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
      JOIN employees e ON ds.employee_id = e.id
      WHERE de.id = dar_relief_coverage.dar_entry_id
        AND (e.user_id = (select auth.uid()) OR (select auth.uid()) = ANY(e.linked_user_ids))
    )
  );

-- dar_handover_notes
DROP POLICY IF EXISTS dar_handover_notes_select_auth ON public.dar_handover_notes;
CREATE POLICY dar_handover_notes_select_scoped
  ON public.dar_handover_notes FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON ds.employee_id = e.id
      WHERE ds.detachment_id = dar_handover_notes.detachment_id
        AND (e.user_id = (select auth.uid()) OR (select auth.uid()) = ANY(e.linked_user_ids))
    )
  );
