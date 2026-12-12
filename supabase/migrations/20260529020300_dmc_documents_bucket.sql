INSERT INTO storage.buckets (id, name, public)
VALUES ('dmc-documents', 'dmc-documents', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY dmc_documents_obj_select ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'dmc-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','supervisor','accounting']::text[]));

CREATE POLICY dmc_documents_obj_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'dmc-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));

CREATE POLICY dmc_documents_obj_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'dmc-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
