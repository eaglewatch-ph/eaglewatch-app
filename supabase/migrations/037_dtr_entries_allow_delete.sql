-- ================================================================
-- Migration 037: Allow sa/supervisor/admin to DELETE dtr_entries
-- Enables manual removal of incorrectly-created entries. Scope
-- enforcement (which detachments an SA manages) is handled in
-- application code; RLS gate is role-only, consistent with UPDATE.
-- ================================================================

CREATE POLICY "dtr: sa admin delete" ON public.dtr_entries
  FOR DELETE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );
