-- 20260527_030400_biometric_violations.sql
-- One row per detected violation. 11 types: 3 DAR-blind + 8 DAR-coupled.
-- ias_id FK lets a violation link to an escalated ias_records row.

CREATE TABLE public.biometric_violations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_batch_id   uuid NOT NULL REFERENCES public.biometric_import_batches(id) ON DELETE CASCADE,
  detachment_id     uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  guard_id          uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  work_date         date NOT NULL,
  shift             text NOT NULL CHECK (shift IN ('DS','NS')),
  violation_type    text NOT NULL CHECK (violation_type IN (
                       'no_time_in',
                       'no_time_out',
                       'wrong_io_setting',
                       'tardiness_mounting',
                       'tardiness_duty',
                       'undertime',
                       'successive_do',
                       'workday_pattern',
                       'excessive_io',
                       'relief_late_arrival',
                       'equitable_day_off_violation'
                     )),
  violation_data    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- rule-specific evidence (minutes late, expected vs actual, etc.)
  source_event_id   uuid REFERENCES public.biometric_scan_events(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','acknowledged','exempt','escalated','resolved')),
  resolved_action   text CHECK (resolved_action IS NULL OR resolved_action IN
                       ('acknowledge','exempt','edit_time','escalate_to_ias')),
  reviewer_id       uuid REFERENCES auth.users(id),
  reviewed_at       timestamptz,
  reviewer_notes    text,
  ias_id            uuid REFERENCES public.ias_records(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX biometric_violations_batch_status_idx
  ON public.biometric_violations (import_batch_id, status);
CREATE INDEX biometric_violations_guard_date_idx
  ON public.biometric_violations (guard_id, work_date DESC);
CREATE INDEX biometric_violations_detachment_period_idx
  ON public.biometric_violations (detachment_id, work_date DESC);

ALTER TABLE public.biometric_violations ENABLE ROW LEVEL SECURITY;

CREATE POLICY biometric_violations_admin_read
  ON public.biometric_violations FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','accounting']::text[]
  ));

CREATE POLICY biometric_violations_admin_write
  ON public.biometric_violations FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin']::text[]
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin']::text[]
  ));

GRANT SELECT ON public.biometric_violations TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.biometric_violations TO authenticated;

COMMENT ON TABLE public.biometric_violations IS
  'Per-violation row. 11 types. Escalation linkage via ias_id FK.';
