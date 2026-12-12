-- dmc_line_items: per-guard snapshot captured when a DMC is generated or regenerated.
-- Provides the substrate for drift detection and audit comparison (D2 PR-A).

CREATE TABLE dmc_line_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dmc_document_id  uuid NOT NULL REFERENCES dmc_documents(id) ON DELETE CASCADE,
  guard_id         uuid REFERENCES employees(id),
  guard_code       text,
  last_name        text,
  first_name       text,
  mi               text,
  shift            text,
  reg              numeric NOT NULL DEFAULT 0,
  ot               numeric NOT NULL DEFAULT 0,
  total            numeric NOT NULL DEFAULT 0,
  by_date          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_dmc_line_items_doc ON dmc_line_items (dmc_document_id);

ALTER TABLE dmc_line_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY dmc_line_items_staff_select ON dmc_line_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid())
                 AND roles && ARRAY['admin','supervisor','sa','accounting']::text[]));

CREATE POLICY dmc_line_items_admin_all ON dmc_line_items FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON dmc_line_items TO authenticated;
GRANT ALL ON dmc_line_items TO service_role;
