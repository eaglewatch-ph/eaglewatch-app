-- supabase/migrations/20260522100000_employee_memorandums.sql
--
-- Memorandums are admin-uploaded HR documents (sent to or received from
-- the guard). They live alongside disciplinary_records but are distinct:
-- disciplinary_records capture formal outcomes (warnings, suspensions);
-- memorandums capture the supporting paper trail (memos, acknowledgments,
-- policy notices).
--
-- UPDATE is allowed (admin only) so acknowledged_at can be recorded
-- after the guard signs. Tighter than disciplinary_records (which is
-- append-only) but the workflow demands it. Every UPDATE is audit-logged
-- by the server action layer.

CREATE TABLE IF NOT EXISTS public.employee_memorandums (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  memo_number     text NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('sent_to_guard','received_from_guard')),
  subject         text NOT NULL,
  body            text,
  issued_at       date NOT NULL,
  issued_by       uuid NOT NULL REFERENCES profiles(id),
  attachment_url  text,
  related_discipline_id uuid REFERENCES disciplinary_records(id),
  acknowledged_at date,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  updated_at      timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS employee_memorandums_employee_id_idx
  ON employee_memorandums(employee_id, issued_at DESC);

ALTER TABLE employee_memorandums ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_memorandums_select ON employee_memorandums
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor','accounting']::text[]
    )
  );

CREATE POLICY employee_memorandums_insert ON employee_memorandums
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );

CREATE POLICY employee_memorandums_update ON employee_memorandums
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
