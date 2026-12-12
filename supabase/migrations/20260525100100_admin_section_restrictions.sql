-- supabase/migrations/20260525100100_admin_section_restrictions.sql
--
-- Exception-based matrix for classification-section access. A row means
-- "this classification CANNOT view this section." Empty table = permissive
-- (day-1 default). Only SuperAdmin writes; everyone authenticated reads
-- (sidebar + page checks consume this table).

CREATE TABLE IF NOT EXISTS admin_section_restrictions (
  classification text NOT NULL CHECK (classification IN (
    'deployment','discipline','manhour','accounting','materials','operations'
  )),
  section_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  created_by uuid REFERENCES profiles(id),
  PRIMARY KEY (classification, section_key)
);

ALTER TABLE admin_section_restrictions ENABLE ROW LEVEL SECURITY;

CREATE POLICY admin_section_restrictions_select ON admin_section_restrictions
  FOR SELECT TO authenticated USING (true);

CREATE POLICY admin_section_restrictions_modify ON admin_section_restrictions
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['super_admin']::text[]
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['super_admin']::text[]
  ));
