-- PR 3, Task 3: dar_templates table.
--
-- Per-detachment default rosters. MVP applies on-load when no existing
-- dar_entries row exists for the (post, shift). defaults_json shape:
--   {
--     "<post_id>": {
--       "default_guard_id":     "<uuid|null>",
--       "default_status_code":  "day_off",
--       "default_time_in":      null,
--       "default_time_out":     null
--     }
--   }
-- Stale post_ids (post deleted since snapshot) are ignored at apply time.
-- Movement precedence: if default_guard_id has an active VL/EL/training/etc.
-- movement, the apply helper swaps default_status_code for the movement code.

CREATE TABLE dar_templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id   uuid NOT NULL REFERENCES detachments(id) ON DELETE CASCADE,
  name            text NOT NULL,
  defaults_json   jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_default      boolean NOT NULL DEFAULT false,
  created_by      uuid REFERENCES auth.users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, name)
);

CREATE UNIQUE INDEX idx_dar_templates_one_default
  ON dar_templates(detachment_id)
  WHERE is_default = true;

ALTER TABLE dar_templates ENABLE ROW LEVEL SECURITY;

CREATE POLICY dar_templates_select_supervisor_or_admin
  ON dar_templates FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = dar_templates.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    )
    OR EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  );

CREATE POLICY dar_templates_admin_write
  ON dar_templates FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON dar_templates TO authenticated;
GRANT ALL ON dar_templates TO service_role;
