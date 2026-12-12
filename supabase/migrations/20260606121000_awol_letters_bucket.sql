-- supabase/migrations/20260606121000_awol_letters_bucket.sql
-- Private storage bucket for AWOL letter PDFs and transmittal certificates.
-- Path: awol-letters/<batch_id>/<case_id>/<sequence>.pdf
-- Read: admin / supervisor / accounting (signed URLs server-side)
-- Write: admin only (via service-role from server actions)

INSERT INTO storage.buckets (id, name, public)
VALUES ('awol-letters', 'awol-letters', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY awol_letters_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'awol-letters' AND
    public.is_active_user() AND
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor','accounting']::text[]
    )
  );

CREATE POLICY awol_letters_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'awol-letters' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
