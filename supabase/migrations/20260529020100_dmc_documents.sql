CREATE TABLE dmc_documents (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id        uuid NOT NULL REFERENCES detachments(id),
  client_id            uuid NOT NULL REFERENCES clients(id),
  period_code          text NOT NULL,
  period_type          text NOT NULL CHECK (period_type IN ('payroll','billing','beyond_12h')),
  period_start         date NOT NULL,
  period_end           date NOT NULL,
  pdf_path             text,
  signed_pdf_path      text,
  signed_pdf_sha256    text,
  signature_image_path text,
  sign_method          text CHECK (sign_method IN ('paper','digital')),
  signed_at            timestamptz,
  signed_by_name       text,
  signed_by_ip         text,
  signed_by_ua         text,
  voided_at            timestamptz,
  voided_reason        text,
  invoice_ref          text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES auth.users(id),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX dmc_documents_live_uniq
  ON dmc_documents (detachment_id, period_code, period_type)
  WHERE voided_at IS NULL;

CREATE INDEX idx_dmc_documents_client_period
  ON dmc_documents (client_id, period_code) WHERE voided_at IS NULL;

ALTER TABLE dmc_documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY dmc_documents_admin_all ON dmc_documents FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

CREATE POLICY dmc_documents_staff_select ON dmc_documents FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid())
                 AND roles && ARRAY['admin','supervisor','sa','accounting']::text[]));

GRANT SELECT, INSERT, UPDATE, DELETE ON dmc_documents TO authenticated;
GRANT ALL ON dmc_documents TO service_role;
