-- Public, read-only client share links for a single SA inspection.
-- Polymorphic: ONE table covers all four inspection tables via (resource_kind, resource_id)
-- because a single FK can't point at four parents. No FK CASCADE — inspections are
-- soft-deleted (deleted_at) and the reader always filters deleted_at IS NULL, so a
-- trashed inspection serves nothing regardless of token. Mirrors ci_share_tokens otherwise.

CREATE TABLE inspection_share_tokens (
  token          text PRIMARY KEY,
  resource_kind  text NOT NULL CHECK (resource_kind IN ('sp','ps_sp','det','ps_det')),
  resource_id    uuid NOT NULL,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  last_seen_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES auth.users(id)
);
CREATE INDEX idx_inspection_share_tokens_resource
  ON inspection_share_tokens (resource_kind, resource_id);

ALTER TABLE inspection_share_tokens ENABLE ROW LEVEL SECURITY;

-- Admins may inspect; SA generate/revoke runs through the service-role admin client inside a
-- scope-gated server action (bypasses RLS), so no per-SA policy.
CREATE POLICY inspection_share_tokens_admin_all ON inspection_share_tokens FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON inspection_share_tokens TO authenticated;
GRANT ALL ON inspection_share_tokens TO service_role;
REVOKE ALL ON inspection_share_tokens FROM anon;  -- no anon DB surface, at the grant layer too

-- Inspection sharing governance (independent of uir.* / critical_incidents.*). Default ON + sa.
INSERT INTO public.app_settings (key, value) VALUES
  ('inspections.public_sharing_enabled', 'true'),
  ('inspections.public_sharing_min_role', 'sa')
ON CONFLICT (key) DO NOTHING;
