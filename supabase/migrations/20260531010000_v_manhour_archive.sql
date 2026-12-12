-- Manhour Archive v2: unify uploaded archives (manhour_documents) + generated
-- DMCs (dmc_documents) into one read-only shape for the archive lookup. Joined
-- to detachments for the name (avoids PostgREST embed-from-view). Both sources
-- exclude voided rows. Read via the admin client behind a requireAdmin page.
CREATE OR REPLACE VIEW public.v_manhour_archive AS
SELECT
  m.id, 'archived'::text AS source, m.detachment_id, d.name AS detachment_name,
  m.doc_type, m.period_label, m.period_start, m.period_end,
  m.file_path, 'manhour-documents'::text AS bucket, m.original_filename AS display_name,
  m.uploaded_at AS occurred_at, m.uploaded_by AS actor_id, m.notes,
  NULL::boolean AS signed, NULL::text AS dmc_period_type, true AS voidable
FROM public.manhour_documents m
LEFT JOIN public.detachments d ON d.id = m.detachment_id
WHERE m.voided_at IS NULL
UNION ALL
SELECT
  x.id, 'live'::text AS source, x.detachment_id, d.name AS detachment_name,
  'dmc'::text AS doc_type, x.period_code AS period_label, x.period_start, x.period_end,
  COALESCE(x.signed_pdf_path, x.pdf_path) AS file_path, 'dmc-documents'::text AS bucket,
  ('DMC ' || x.period_code || ' (' || x.period_type || ')') AS display_name,
  x.created_at AS occurred_at, x.created_by AS actor_id, NULL::text AS notes,
  (x.signed_pdf_path IS NOT NULL) AS signed, x.period_type AS dmc_period_type, false AS voidable
FROM public.dmc_documents x
LEFT JOIN public.detachments d ON d.id = x.detachment_id
WHERE x.voided_at IS NULL;

GRANT SELECT ON public.v_manhour_archive TO authenticated;
GRANT SELECT ON public.v_manhour_archive TO service_role;

COMMENT ON VIEW public.v_manhour_archive IS
  'Archive v2: unified Archived (manhour_documents) + Live (dmc_documents) docs for the Manhour archive lookup. Read-only.';
