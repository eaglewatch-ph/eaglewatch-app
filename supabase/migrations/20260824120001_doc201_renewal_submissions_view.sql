-- Flattened read model for the admin Expiring Files → "Renewals" tab
-- (Pending queue + Decided history).
--
-- Why a view: the Decided/History table is SERVER-paginated, so any column
-- sort has to run in the database. PostgREST can filter a to-one embed via
-- `referencedTable` but CANNOT order the parent by an embedded column —
-- `.order(col, { referencedTable })` reorders the embed and is a silent no-op
-- on the parent rows (same trap already solved for the sibling "All records"
-- tab via v_expiring_document_records, migration 20260727140000, and for
-- Guard Requests via v_guard_request_queue). Flattening employee / detachment
-- / document-type onto the row makes every visible column plainly sortable.
--
-- employee_user_id / employee_linked_user_ids are exposed (not displayed)
-- purely so the app layer can keep deriving `selfSubmitted` the same way it
-- already does against the base table.

CREATE OR REPLACE VIEW public.v_doc201_renewal_submissions AS
SELECT
  r.id,
  r.employee_id,
  r.document_type_id,
  r.detachment_id,
  r.status,
  r.old_expiry,
  r.proposed_expiry,
  r.approved_expiry,
  r.document_number,
  r.file_path,
  r.file_name,
  r.mime_type,
  r.submitted_by,
  r.submitted_at,
  r.decided_by,
  r.decided_at,
  r.rejected_reason,
  e.full_name           AS employee_name,
  e.guard_code,
  e.user_id             AS employee_user_id,
  e.linked_user_ids     AS employee_linked_user_ids,
  d.name                AS detachment_name,
  dt.label               AS document_label,
  dt.key                 AS document_key
FROM public.doc201_renewal_submissions r
JOIN public.employees e        ON e.id = r.employee_id
LEFT JOIN public.detachments d ON d.id = r.detachment_id
JOIN public.document_types dt  ON dt.id = r.document_type_id;

-- Supabase lint 0010: a view defaults to SECURITY DEFINER semantics, which
-- would bypass the callers' RLS. Pin invoker semantics and keep anon out —
-- same treatment as v_expiring_document_records.
ALTER VIEW public.v_doc201_renewal_submissions SET (security_invoker = true);

REVOKE ALL ON public.v_doc201_renewal_submissions FROM anon;
GRANT SELECT ON public.v_doc201_renewal_submissions TO authenticated;
GRANT SELECT ON public.v_doc201_renewal_submissions TO service_role;
