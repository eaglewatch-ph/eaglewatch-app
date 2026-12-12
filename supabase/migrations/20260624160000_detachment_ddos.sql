-- Bulk per-detachment Duty Detail Order records (PR2). Each generation is an
-- immutable, snapshot-frozen row (roster + signatories + header in `snapshot`).
-- Fresh DDO No. per generation; re-generating a period supersedes (history kept).
CREATE TABLE IF NOT EXISTS detachment_ddos (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid NOT NULL REFERENCES detachments(id) ON DELETE CASCADE,
  ddo_no         text NOT NULL,
  issued_date    date NOT NULL,
  period_start   date NOT NULL,
  period_end     date NOT NULL,
  period_label   text NOT NULL,
  shift_hours    integer NOT NULL DEFAULT 12,
  guard_count    integer NOT NULL DEFAULT 0,
  snapshot       jsonb NOT NULL DEFAULT '{}'::jsonb,
  voided_at      timestamptz,
  voided_by      uuid REFERENCES auth.users(id),
  void_reason    text,
  generated_by   uuid REFERENCES auth.users(id),
  generated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS detachment_ddos_det_period_idx
  ON detachment_ddos (detachment_id, period_start);

ALTER TABLE detachment_ddos ENABLE ROW LEVEL SECURITY;

-- Read: admin or supervisor.
CREATE POLICY detachment_ddos_read ON detachment_ddos
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE id = (SELECT auth.uid()) AND roles && ARRAY['admin', 'supervisor']
    )
  );

-- Write (insert/update/delete): admin only. The app additionally gates with
-- requireSectionEdit('clients') before any write.
CREATE POLICY detachment_ddos_write ON detachment_ddos
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON detachment_ddos TO authenticated;
GRANT ALL ON detachment_ddos TO service_role;
-- No anon GRANT: admin-only document.
