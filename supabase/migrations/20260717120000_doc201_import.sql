-- 201-files importer: barangay_clearance document type + import-batch + event journal.
-- Data model per docs/superpowers/specs/2026-07-17-expiring-files-201-design.md §A.

-- 1. New document type (idempotent). Four sibling types already exist
--    (neuro_psych/drug_test/nbi_clearance/police_clearance). sort_order 35
--    slots between police_clearance(30) and drug_test(40).
INSERT INTO public.document_types
  (key, label, default_validity_months, requires_expiry, is_required, applies_to, reminder_days, sort_order, is_active)
VALUES
  ('barangay_clearance', 'Barangay Clearance', 6, true, true, 'all', '{60,30,7}', 35, true)
ON CONFLICT (key) DO NOTHING;

-- 2. One row per confirmed (or staged) import.
CREATE TABLE IF NOT EXISTS public.doc201_import_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status          text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','committed')),
  source_filename text,
  file_date       date,          -- parsed from filename YYYYMMDD when present, else null
  parsed_payload  jsonb,         -- staged parsed rows; re-diffed on commit, may be cleared after
  stats           jsonb,         -- snapshot written at commit (see Doc201BatchStats)
  imported_by     uuid REFERENCES auth.users(id),
  imported_at     timestamptz,   -- set at commit
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc201_batches_status_created
  ON public.doc201_import_batches (status, created_at DESC);

-- 3. Diff journal powering every "last N days" view.
CREATE TABLE IF NOT EXISTS public.employee_document_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id         uuid NOT NULL REFERENCES public.doc201_import_batches(id) ON DELETE CASCADE,
  employee_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id) ON DELETE RESTRICT,
  kind             text NOT NULL CHECK (kind IN ('renewed','newly_expired','new_record')),
  old_expiry       date,
  new_expiry       date,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ede_kind_created ON public.employee_document_events (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ede_employee     ON public.employee_document_events (employee_id);
CREATE INDEX IF NOT EXISTS idx_ede_batch        ON public.employee_document_events (batch_id);

-- RLS: readable by authenticated (portal supervisors read events); writes via
-- service-role / server actions only. Data is not sensitive beyond what
-- supervisors already see on their scoped detachments.
ALTER TABLE public.doc201_import_batches    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_document_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY doc201_import_batches_read ON public.doc201_import_batches
  FOR SELECT TO authenticated USING (true);
CREATE POLICY employee_document_events_read ON public.employee_document_events
  FOR SELECT TO authenticated USING (true);

-- Post-2026-10-30 Supabase rule: new tables need explicit GRANTs.
GRANT SELECT ON public.doc201_import_batches    TO authenticated;
GRANT ALL    ON public.doc201_import_batches    TO service_role;
GRANT SELECT ON public.employee_document_events TO authenticated;
GRANT ALL    ON public.employee_document_events TO service_role;
