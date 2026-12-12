CREATE TABLE dmc_sign_tokens (
  token        text PRIMARY KEY,
  client_id    uuid NOT NULL REFERENCES clients(id),
  period_code  text NOT NULL,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_seen_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid REFERENCES auth.users(id)
);
CREATE INDEX idx_dmc_sign_tokens_client_period ON dmc_sign_tokens (client_id, period_code);

ALTER TABLE dmc_sign_tokens ENABLE ROW LEVEL SECURITY;

CREATE POLICY dmc_sign_tokens_admin_all ON dmc_sign_tokens FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON dmc_sign_tokens TO authenticated;
GRANT ALL ON dmc_sign_tokens TO service_role;
