-- supabase/migrations/20260522100100_hr_documents_bucket.sql
--
-- Private storage bucket for HR documents (disciplinary evidence + memo
-- attachments). The existing 'photos' bucket is public; HR documents can
-- be sensitive (signed warnings, leave acks) so they need a private
-- bucket with RLS + signed-URL access.
--
-- Path conventions:
--   memorandums: hr-documents/memorandums/<employee_id>/<memo_id>/<filename>
--   discipline:  hr-documents/discipline/<employee_id>/<record_id>/<filename>
--
-- Read: admin / supervisor / accounting (signed URLs resolved server-side)
-- Write: admin only

INSERT INTO storage.buckets (id, name, public)
VALUES ('hr-documents', 'hr-documents', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY hr_documents_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'hr-documents' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor','accounting']::text[]
    )
  );

CREATE POLICY hr_documents_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'hr-documents' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
