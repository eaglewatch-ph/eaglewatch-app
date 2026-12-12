-- Public, read-only client share links for a single UIR.
-- Mirrors dmc_sign_tokens: opaque token, no anon grants — the public route
-- reads via the service-role admin client. RLS + GRANTs per the new-table rule.

CREATE TABLE uir_share_tokens (
  token        text PRIMARY KEY,
  uir_id       uuid NOT NULL REFERENCES guard_uirs(id) ON DELETE CASCADE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_seen_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid REFERENCES auth.users(id)
);
CREATE INDEX idx_uir_share_tokens_uir ON uir_share_tokens (uir_id);

ALTER TABLE uir_share_tokens ENABLE ROW LEVEL SECURITY;

-- Admins may inspect; SA generate/revoke runs through the service-role admin
-- client inside a scope-gated server action, so it bypasses RLS and does not
-- need a per-SA policy. anon gets NOTHING.
CREATE POLICY uir_share_tokens_admin_all ON uir_share_tokens FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON uir_share_tokens TO authenticated;
GRANT ALL ON uir_share_tokens TO service_role;
-- anon touches nothing — enforced at BOTH layers: RLS (no anon policy) AND the
-- grant layer. The explicit REVOKE strips any inherited pre-2026-10-30 default
-- grant so the "no anon DB surface" guarantee does not rest on RLS alone.
REVOKE ALL ON uir_share_tokens FROM anon;
