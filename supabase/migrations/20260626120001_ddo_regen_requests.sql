-- Supervisor-raised "roster changed — regenerate the DDO" requests (PR B).
-- A supervisor flags that a detachment's DDO is stale; an admin sees a badge on
-- the Materials command center and (re)generates or dismisses. Generating a fresh
-- DDO for the detachment auto-resolves any open request (see lib/ddo/regen.ts).
CREATE TABLE IF NOT EXISTS ddo_regen_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid NOT NULL REFERENCES detachments(id) ON DELETE CASCADE,
  requested_by   uuid REFERENCES auth.users(id),
  reason         text NOT NULL DEFAULT '',
  status         text NOT NULL DEFAULT 'open',
  resolved_by    uuid REFERENCES auth.users(id),
  resolved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Badge query: open requests by detachment (partial index keeps it tiny).
CREATE INDEX IF NOT EXISTS ddo_regen_requests_open_idx
  ON ddo_regen_requests (detachment_id) WHERE status = 'open';

ALTER TABLE ddo_regen_requests ENABLE ROW LEVEL SECURITY;

-- Read: admin or supervisor (mirrors detachment_ddos). The app scopes supervisors
-- to their own detachments in the query; admins read all.
CREATE POLICY ddo_regen_requests_read ON ddo_regen_requests
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles && ARRAY['admin','supervisor'])
  );

-- Insert: admin or supervisor, and only as themselves (requested_by = caller).
-- Detachment scoping is enforced in the server action via access.detachmentIds
-- (same app-layer-scope model as the DMC write actions — user->employee->detachment
-- resolution is too fragile to replicate inside an RLS policy).
CREATE POLICY ddo_regen_requests_insert ON ddo_regen_requests
  FOR INSERT TO authenticated
  WITH CHECK (
    requested_by = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles && ARRAY['admin','supervisor'])
  );

-- Resolve / dismiss (update): admin only. Auto-resolve on DDO generation runs as
-- the admin actor; manual dismiss runs under requireSectionEdit('materials').
CREATE POLICY ddo_regen_requests_admin_update ON ddo_regen_requests
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT, INSERT, UPDATE, DELETE ON ddo_regen_requests TO authenticated;
GRANT ALL ON ddo_regen_requests TO service_role;
-- No anon GRANT.
