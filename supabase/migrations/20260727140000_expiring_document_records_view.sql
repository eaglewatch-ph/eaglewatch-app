-- Flattened read model for the admin Expiring Files → "All records" tab.
--
-- Why a view: that tab is SERVER-paginated, so its search and column sort must
-- run in the database. PostgREST can filter a to-one embed via
-- `referencedTable` (with `!inner`) but CANNOT order the parent by an embedded
-- column — `.order(col, { referencedTable })` orders the embed and is a silent
-- no-op on the parent rows (the same trap `lib/guard-requests/sort.ts`
-- documents; that surface solved it with v_guard_request_queue). Flattening
-- employee / detachment / document-type onto the row makes every visible
-- column a plain sortable + ilike-searchable column.
--
-- Scope note: the view keeps ONLY records with an expiry date, which every
-- caller already filtered on (`.not('expiry_date','is',null)`).

CREATE OR REPLACE VIEW public.v_expiring_document_records AS
SELECT
  r.id,
  r.employee_id,
  r.document_type_id,
  r.document_number,
  r.issue_date,
  r.expiry_date,
  r.file_path,
  r.file_name,
  r.remarks,
  r.pending_renewal_id,
  e.full_name             AS employee_name,
  e.guard_code,
  e.status                AS employee_status,
  e.photo_url,
  e.awol_notice_sequence,
  e.detachment_id,
  d.name                  AS detachment_name,
  dt.label                AS document_type_label,
  dt.key                  AS document_type_key
FROM public.employee_document_records r
JOIN public.employees e       ON e.id = r.employee_id
LEFT JOIN public.detachments d ON d.id = e.detachment_id
JOIN public.document_types dt ON dt.id = r.document_type_id
WHERE r.expiry_date IS NOT NULL;

-- Supabase lint 0010: a view defaults to SECURITY DEFINER semantics, which
-- would bypass the callers' RLS. Pin invoker semantics and keep anon out.
ALTER VIEW public.v_expiring_document_records SET (security_invoker = true);

REVOKE ALL ON public.v_expiring_document_records FROM anon;
GRANT SELECT ON public.v_expiring_document_records TO authenticated;
GRANT SELECT ON public.v_expiring_document_records TO service_role;
