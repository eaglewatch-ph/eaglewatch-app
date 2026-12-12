-- 20260527_030500_biometric_csv_bucket.sql
-- Private storage bucket for CrossChex CSV uploads. Mirrors hr-documents:
-- admin write, admin/supervisor/accounting read (signed URLs server-side).
--
-- Path convention: biometric-csv/<detachment_id>/<batch_id>/<original-filename>

INSERT INTO storage.buckets (id, name, public)
VALUES ('biometric-csv', 'biometric-csv', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY biometric_csv_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'biometric-csv' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor','accounting']::text[]
    )
  );

CREATE POLICY biometric_csv_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'biometric-csv' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );

CREATE POLICY biometric_csv_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'biometric-csv' AND
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
