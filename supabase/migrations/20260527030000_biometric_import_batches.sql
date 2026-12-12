-- 20260527_030000_biometric_import_batches.sql
-- One row per CSV upload. Tracks ingest progress + raw-row + event counts.

CREATE TABLE public.biometric_import_batches (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id       uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  uploaded_by         uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  period_start        date NOT NULL,
  period_end          date NOT NULL CHECK (period_end >= period_start),
  file_path           text NOT NULL,                         -- biometric-csv/<det>/<id>/<filename>
  original_filename   text NOT NULL,
  uploaded_at         timestamptz NOT NULL DEFAULT now(),
  row_count           int  NOT NULL DEFAULT 0,
  dedup_event_count   int  NOT NULL DEFAULT 0,
  violation_count     int  NOT NULL DEFAULT 0,
  unmapped_count      int  NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'ingesting'
                        CHECK (status IN ('ingesting','ready','published','failed')),
  failure_reason      text
);

CREATE INDEX biometric_import_batches_detachment_idx
  ON public.biometric_import_batches (detachment_id, period_end DESC);
CREATE INDEX biometric_import_batches_status_idx
  ON public.biometric_import_batches (status)
  WHERE status IN ('ingesting','ready');

ALTER TABLE public.biometric_import_batches ENABLE ROW LEVEL SECURITY;

CREATE POLICY biometric_import_batches_admin_read
  ON public.biometric_import_batches FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','accounting']::text[]
  ));

CREATE POLICY biometric_import_batches_admin_write
  ON public.biometric_import_batches FOR ALL TO authenticated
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

GRANT SELECT ON public.biometric_import_batches TO authenticated;
GRANT INSERT, UPDATE ON public.biometric_import_batches TO authenticated;

COMMENT ON TABLE public.biometric_import_batches IS
  'One row per CrossChex CSV upload. Drives ingest progress + reconciliation queue.';
