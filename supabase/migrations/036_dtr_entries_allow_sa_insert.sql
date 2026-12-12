-- ================================================================
-- Migration 036: Allow sa/supervisor/admin to INSERT dtr_entries
-- The original "block insert" policy (WITH CHECK false) was correct
-- when all rows came from SECURITY DEFINER triggers. Now that SAs
-- can manually create entries for guards who missed sound-off, they
-- need direct INSERT rights. Role check + scope enforcement happens
-- in application code (requireSA in dtr-actions.ts).
-- ================================================================

DROP POLICY IF EXISTS "dtr: block insert" ON public.dtr_entries;

CREATE POLICY "dtr: sa admin insert" ON public.dtr_entries
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );
