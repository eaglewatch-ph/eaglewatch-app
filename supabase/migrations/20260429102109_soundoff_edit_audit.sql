-- ================================================================
-- Sound-off Edit Audit
--
-- 1. Add updated_at + last_edited_by columns to guard_soundoffs and
--    sa_soundoffs so the UI can show a "last edited" stamp without
--    losing the original submitted_at.
-- 2. Add update/delete RLS policies on guard_soundoffs (sa_soundoffs
--    already has these from migration 20260427030000).
-- ================================================================

ALTER TABLE public.guard_soundoffs
  ADD COLUMN IF NOT EXISTS updated_at      timestamptz,
  ADD COLUMN IF NOT EXISTS last_edited_by  uuid REFERENCES auth.users(id);

ALTER TABLE public.sa_soundoffs
  ADD COLUMN IF NOT EXISTS updated_at      timestamptz,
  ADD COLUMN IF NOT EXISTS last_edited_by  uuid REFERENCES auth.users(id);

-- Allow the original submitter or any admin to update / delete a guard sound-off.
DROP POLICY IF EXISTS "guard_soundoffs: submitter or admin update" ON public.guard_soundoffs;
CREATE POLICY "guard_soundoffs: submitter or admin update"
  ON public.guard_soundoffs FOR UPDATE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  )
  WITH CHECK (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );

DROP POLICY IF EXISTS "guard_soundoffs: submitter or admin delete" ON public.guard_soundoffs;
CREATE POLICY "guard_soundoffs: submitter or admin delete"
  ON public.guard_soundoffs FOR DELETE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );
