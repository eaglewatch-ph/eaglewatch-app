-- 20260527_030200_biometric_unmapped_scans.sql
-- Scans whose guard_code doesn't match any employees row (terminated guard's
-- old User ID, typo in CrossChex enrolment, etc.). Surfaced in the queue UI
-- for manual mapping. Also holds 'ambiguous_shift' scans (matched both DS
-- and NS windows under decision #6).

CREATE TABLE public.biometric_unmapped_scans (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_batch_id          uuid NOT NULL REFERENCES public.biometric_import_batches(id) ON DELETE CASCADE,
  scan_id                  bigint NOT NULL REFERENCES public.biometric_scans(id) ON DELETE CASCADE,
  guard_code               text NOT NULL,
  scanned_at               timestamptz NOT NULL,
  scan_type                text NOT NULL CHECK (scan_type IN ('IN','OUT')),
  resolution_reason        text NOT NULL
                             CHECK (resolution_reason IN ('no_employee_match','ambiguous_shift','employee_inactive')),
  resolution_status        text NOT NULL DEFAULT 'pending'
                             CHECK (resolution_status IN ('pending','mapped','ignored')),
  resolved_to_employee_id  uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  resolved_to_shift        text CHECK (resolved_to_shift IS NULL OR resolved_to_shift IN ('DS','NS')),
  resolved_by              uuid REFERENCES auth.users(id),
  resolved_at              timestamptz,
  resolution_notes         text,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX biometric_unmapped_scans_batch_idx
  ON public.biometric_unmapped_scans (import_batch_id, resolution_status);
CREATE INDEX biometric_unmapped_scans_guard_code_idx
  ON public.biometric_unmapped_scans (guard_code);

ALTER TABLE public.biometric_unmapped_scans ENABLE ROW LEVEL SECURITY;

CREATE POLICY biometric_unmapped_scans_admin_read
  ON public.biometric_unmapped_scans FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','accounting']::text[]
  ));

CREATE POLICY biometric_unmapped_scans_admin_write
  ON public.biometric_unmapped_scans FOR ALL TO authenticated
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

GRANT SELECT ON public.biometric_unmapped_scans TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.biometric_unmapped_scans TO authenticated;

COMMENT ON TABLE public.biometric_unmapped_scans IS
  'Unresolved scans (no employee match, ambiguous shift, inactive guard). Admin maps via reconciliation UI.';
