-- Allow the original submitter or an admin to UPDATE / DELETE their sa_soundoff row.
--
-- The detail page exposes Edit + Delete buttons gated on the same rule, but the
-- server action was returning success while RLS silently denied the write,
-- which is why "deletion is not working" — the row stayed put. These policies
-- match the gate already enforced in app/dashboard/reports/securityassistant/
-- soundoff/actions.ts (deleteSASoundoff / updateSASoundoff).

CREATE POLICY "sa_soundoffs: submitter or admin update"
  ON public.sa_soundoffs FOR UPDATE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  )
  WITH CHECK (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );

CREATE POLICY "sa_soundoffs: submitter or admin delete"
  ON public.sa_soundoffs FOR DELETE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );
