-- PR 3, Task 16B: dar_escalations side table.
--
-- Sentinel for the cron sweeper (Task 17). When a (detachment, work_date)
-- tuple has ZERO dar_entries rows at deadline+60 minutes, we can't stamp
-- escalation_fired_at on a non-existent row, so we insert here instead.
-- Both dar_entries.escalation_fired_at AND dar_escalations(det, date) serve
-- as the dedup signal for "already escalated today" checks.
--
-- Admin-only RLS; SECURITY DEFINER cron RPC bypasses RLS for inserts.

CREATE TABLE dar_escalations (
  detachment_id  uuid NOT NULL REFERENCES detachments(id) ON DELETE CASCADE,
  work_date      date NOT NULL,
  fired_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (detachment_id, work_date)
);

ALTER TABLE dar_escalations ENABLE ROW LEVEL SECURITY;

CREATE POLICY dar_escalations_admin_all
  ON dar_escalations FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

GRANT SELECT ON dar_escalations TO authenticated;
GRANT ALL ON dar_escalations TO service_role;
