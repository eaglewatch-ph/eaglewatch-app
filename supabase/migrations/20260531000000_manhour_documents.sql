-- Manhour PR4: Document Archive. Standalone store-only archive of historical/
-- external DMC & DAR files. NO FK to dmc_documents/dar_entries (collision-free).

CREATE TABLE public.manhour_documents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id     uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  doc_type          text NOT NULL CHECK (doc_type IN ('dmc', 'dar', 'other')),
  period_label      text NOT NULL,                  -- free-text; historical files rarely map to clean periods
  period_start      date,                           -- NULL when unknown
  period_end        date,
  file_path         text NOT NULL DEFAULT '',       -- set after upload (storage key)
  original_filename text NOT NULL,
  file_kind         text,                           -- 'pdf' | 'xls' | 'xlsx' | 'other'
  uploaded_by       uuid NOT NULL REFERENCES auth.users(id),
  uploaded_at       timestamptz NOT NULL DEFAULT now(),
  notes             text,
  voided_at         timestamptz                     -- soft-delete
);

CREATE INDEX manhour_documents_detachment_idx
  ON public.manhour_documents (detachment_id, uploaded_at DESC) WHERE voided_at IS NULL;
CREATE INDEX manhour_documents_type_idx
  ON public.manhour_documents (doc_type, uploaded_at DESC) WHERE voided_at IS NULL;

ALTER TABLE public.manhour_documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY manhour_documents_admin_all
  ON public.manhour_documents FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]))
  WITH CHECK (EXISTS (SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));

CREATE POLICY manhour_documents_staff_select
  ON public.manhour_documents FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin','supervisor','accounting']::text[]));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.manhour_documents TO authenticated;
GRANT ALL ON public.manhour_documents TO service_role;

COMMENT ON TABLE public.manhour_documents IS
  'Store-only archive of historical/external DMC & DAR files. No FK to dmc_documents/dar_entries.';

-- Private bucket + storage policies (mirrors biometric-csv / dmc-documents).
INSERT INTO storage.buckets (id, name, public) VALUES ('manhour-documents', 'manhour-documents', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY manhour_documents_obj_select ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'manhour-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin','supervisor','accounting']::text[]));
CREATE POLICY manhour_documents_obj_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'manhour-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
CREATE POLICY manhour_documents_obj_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'manhour-documents' AND EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[]));
