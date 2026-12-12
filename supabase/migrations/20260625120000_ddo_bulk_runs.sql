-- DDO bulk-generation run history (PR A). One row per command-center bulk run
-- (all-missing / selected) or future cron auto-generate. `detachment_ids` are
-- the targeted sites; `ddo_ids` are the generated detachment_ddos records (used
-- by the Runs view's combined-print link).
CREATE TABLE IF NOT EXISTS ddo_bulk_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id         uuid REFERENCES auth.users(id),
  run_type         text NOT NULL DEFAULT 'all_missing',
  scope_label      text NOT NULL DEFAULT '',
  generated_count  integer NOT NULL DEFAULT 0,
  skipped_count    integer NOT NULL DEFAULT 0,
  failed_count     integer NOT NULL DEFAULT 0,
  detachment_ids   uuid[] NOT NULL DEFAULT '{}',
  ddo_ids          uuid[] NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ddo_bulk_runs_created_idx ON ddo_bulk_runs (created_at DESC);

ALTER TABLE ddo_bulk_runs ENABLE ROW LEVEL SECURITY;

-- Read: admin only (matches the materials-section gate).
CREATE POLICY ddo_bulk_runs_read ON ddo_bulk_runs
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  );

-- Write: admin only. The app additionally gates with requireSectionEdit('materials').
CREATE POLICY ddo_bulk_runs_write ON ddo_bulk_runs
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON ddo_bulk_runs TO authenticated;
GRANT ALL ON ddo_bulk_runs TO service_role;
-- No anon GRANT: admin-only history.
