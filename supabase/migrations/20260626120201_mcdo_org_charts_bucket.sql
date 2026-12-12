-- Private bucket for raw uploaded org-chart files. Path: <importId>/<filename>.
INSERT INTO storage.buckets (id, name, public)
VALUES ('mcdo-org-charts', 'mcdo-org-charts', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY mcdo_org_charts_select ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'mcdo-org-charts' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
CREATE POLICY mcdo_org_charts_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'mcdo-org-charts' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
CREATE POLICY mcdo_org_charts_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'mcdo-org-charts' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
