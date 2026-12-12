-- 20260527_030100_biometric_scans.sql
-- Raw CrossChex scan rows. One row per CSV line. Indexed for fast
-- per-guard / per-detachment time-range queries during dedup.

CREATE TABLE public.biometric_scans (
  id              bigserial PRIMARY KEY,
  import_batch_id uuid NOT NULL REFERENCES public.biometric_import_batches(id) ON DELETE CASCADE,
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  guard_code      text NOT NULL,
  device_no       text,
  scan_type       text NOT NULL CHECK (scan_type IN ('IN','OUT')),
  scanned_at      timestamptz NOT NULL,
  csv_row_index   int  NOT NULL,                    -- for forensic trail to original file
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX biometric_scans_detachment_time_idx
  ON public.biometric_scans (detachment_id, scanned_at);
CREATE INDEX biometric_scans_guard_time_idx
  ON public.biometric_scans (guard_code, scanned_at);
CREATE INDEX biometric_scans_batch_idx
  ON public.biometric_scans (import_batch_id);

ALTER TABLE public.biometric_scans ENABLE ROW LEVEL SECURITY;

CREATE POLICY biometric_scans_admin_read
  ON public.biometric_scans FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','accounting']::text[]
  ));

CREATE POLICY biometric_scans_admin_write
  ON public.biometric_scans FOR ALL TO authenticated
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

GRANT SELECT ON public.biometric_scans TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.biometric_scans TO authenticated;

COMMENT ON TABLE public.biometric_scans IS
  'Raw CrossChex CSV rows. Source of truth for biometric_scan_events dedup.';
