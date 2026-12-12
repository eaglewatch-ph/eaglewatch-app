-- 20260527_030300_biometric_scan_events.sql
-- Deduped + shift-assigned events. One row per (guard, work_date, shift)
-- with the paired IN/OUT, the orphan side(s), or 'ambiguous'. Source-scan
-- IDs preserved for forensic trail.

CREATE TABLE public.biometric_scan_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_batch_id  uuid NOT NULL REFERENCES public.biometric_import_batches(id) ON DELETE CASCADE,
  detachment_id    uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  guard_id         uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  work_date        date NOT NULL,
  shift            text NOT NULL CHECK (shift IN ('DS','NS')),
  event_type       text NOT NULL CHECK (event_type IN ('paired','orphan_in','orphan_out','ambiguous')),
  in_at            timestamptz,             -- NULL when event_type='orphan_out' or 'ambiguous'
  out_at           timestamptz,             -- NULL when event_type='orphan_in' or 'ambiguous'
  cluster_size_in  int NOT NULL DEFAULT 0,  -- raw scans collapsed into in_at
  cluster_size_out int NOT NULL DEFAULT 0,
  source_scan_ids  bigint[] NOT NULL,
  edited           boolean NOT NULL DEFAULT false,
  edited_by        uuid REFERENCES auth.users(id),
  edited_at        timestamptz,
  edit_reason      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (import_batch_id, guard_id, work_date, shift)
);

CREATE INDEX biometric_scan_events_detachment_date_idx
  ON public.biometric_scan_events (detachment_id, work_date);
CREATE INDEX biometric_scan_events_guard_date_idx
  ON public.biometric_scan_events (guard_id, work_date);

ALTER TABLE public.biometric_scan_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY biometric_scan_events_admin_read
  ON public.biometric_scan_events FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','accounting']::text[]
  ));

CREATE POLICY biometric_scan_events_admin_write
  ON public.biometric_scan_events FOR ALL TO authenticated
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

GRANT SELECT ON public.biometric_scan_events TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.biometric_scan_events TO authenticated;

COMMENT ON TABLE public.biometric_scan_events IS
  'Deduped + shift-assigned biometric events. One row per (batch, guard, date, shift). Drives violation detection.';
