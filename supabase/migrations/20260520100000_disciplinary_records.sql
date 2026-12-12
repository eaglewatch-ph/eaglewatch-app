-- supabase/migrations/20260520100000_disciplinary_records.sql
--
-- Captures the outcome step of a disciplinary action — distinct from the
-- `deviation_actions` row (which records the "for_discipline" routing).
-- One employee can have many records; each record links optionally to
-- the deviation_actions row that prompted it.
--
-- RLS gates `profiles.roles` (text[]), not `profiles.role`. Existing
-- policies in the repo follow the same array-overlap pattern.
--
-- Append-only by RLS design: there are no UPDATE or DELETE policies. A
-- disciplinary record is a legal/HR artifact — once issued it should
-- not be silently mutated or removed. Corrections happen by issuing a
-- second record (e.g. `dismissed_no_action` to supersede an earlier
-- warning) or, in rare cases requiring full removal, via the
-- service-role client by an admin-with-rationale.

CREATE TABLE IF NOT EXISTS public.disciplinary_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  outcome         text NOT NULL CHECK (outcome IN (
                    'verbal_warning','written_warning','suspension',
                    'demotion','termination','dismissed_no_action'
                  )),
  issued_by       uuid NOT NULL REFERENCES profiles(id),
  issued_at       timestamptz NOT NULL DEFAULT NOW(),
  resolution_date date,
  evidence_url    text,
  notes           text,
  prompted_by_deviation_action uuid REFERENCES deviation_actions(id)
);

CREATE INDEX IF NOT EXISTS disciplinary_records_employee_id_idx
  ON disciplinary_records(employee_id, issued_at DESC);

ALTER TABLE disciplinary_records ENABLE ROW LEVEL SECURITY;

CREATE POLICY disciplinary_records_admin_select ON disciplinary_records
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor','accounting']::text[]
    )
  );

CREATE POLICY disciplinary_records_admin_insert ON disciplinary_records
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor']::text[]
    )
  );
