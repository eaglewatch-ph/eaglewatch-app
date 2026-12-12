-- Public, read-only client share links for a single Critical Incident.
-- Mirrors uir_share_tokens / dmc_sign_tokens: opaque token, no anon grants —
-- the public route reads via the service-role admin client.

CREATE TABLE ci_share_tokens (
  token                 text PRIMARY KEY,
  critical_incident_id  uuid NOT NULL REFERENCES sa_critical_incidents(id) ON DELETE CASCADE,
  expires_at            timestamptz NOT NULL,
  revoked_at            timestamptz,
  last_seen_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid REFERENCES auth.users(id)
);
CREATE INDEX idx_ci_share_tokens_ci ON ci_share_tokens (critical_incident_id);

ALTER TABLE ci_share_tokens ENABLE ROW LEVEL SECURITY;

-- Admins may inspect; SA generate/revoke runs through the service-role admin
-- client inside a scope-gated server action (bypasses RLS), so no per-SA policy.
CREATE POLICY ci_share_tokens_admin_all ON ci_share_tokens FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON ci_share_tokens TO authenticated;
GRANT ALL ON ci_share_tokens TO service_role;
REVOKE ALL ON ci_share_tokens FROM anon;  -- no anon DB surface, at the grant layer too

-- Separate CI governance settings (independent of uir.*). Default ON + sa.
INSERT INTO public.app_settings (key, value) VALUES
  ('critical_incidents.public_sharing_enabled', 'true'),
  ('critical_incidents.public_sharing_min_role', 'sa')
ON CONFLICT (key) DO NOTHING;
