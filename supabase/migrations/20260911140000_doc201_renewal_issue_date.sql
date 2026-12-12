-- Capture the ISSUE date on a 201 renewal submission, and carry it through
-- to the document record on approval.
--
-- Why: the renewal form asks the submitter for the EXPIRY date, which most
-- barangay clearances do not print — they print only "Given this __ day of
-- __". The guard has to do the arithmetic, and the measured failure rate is
-- high: of the 71 renewals filed since the soft date warning shipped
-- (#898, 2026-08-18), 9 tripped it and 6 were rejected anyway, every one of
-- them for typing the filing date into the expiry field. A warning the
-- submitter ticks past does not fix arithmetic; asking for the date that is
-- actually printed on the paper does.
--
-- `employee_document_records.issue_date` has existed since the document
-- register (20260605211001) but is 0% populated: the XLS importer carries
-- expiry only, and this RPC never wrote it. 20260824150000 has to *infer*
-- issue as `expiry - default_validity_months` for exactly that reason. Every
-- renewal approved from here on supplies a real one.

ALTER TABLE public.doc201_renewal_submissions
  ADD COLUMN IF NOT EXISTS issue_date date;

COMMENT ON COLUMN public.doc201_renewal_submissions.issue_date IS
  'Date printed on the document as its issue/transaction date. NULL when the '
  'submitter entered a printed expiry directly (police and NBI clearances '
  'print "VALID UNTIL"; barangay clearances usually print only this).';

-- Recreate the atomic approval writer with issue_date threaded through.
-- Unchanged in every other respect; see 20260727090001 for the original
-- rationale (record upsert + LESC dual-write + event insert must be atomic).
CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_employee_id         uuid := (p->>'employee_id')::uuid;
  v_document_type_id    uuid := (p->>'document_type_id')::uuid;
  v_submission_id       uuid := (p->>'submission_id')::uuid;
  v_expiry_date         date := (p->>'expiry_date')::date;
  v_issue_date          date := NULLIF(p->>'issue_date', '')::date;
  v_document_number     text := p->>'document_number';
  v_file_path           text := p->>'file_path';
  v_file_name           text := p->>'file_name';
  v_file_size           int  := NULLIF(p->>'file_size', '')::int;
  v_mime_type           text := p->>'mime_type';
  v_reminded_thresholds int[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p->'reminded_thresholds', '[]'::jsonb)))::int[];
  v_updated_by          uuid := (p->>'updated_by')::uuid;
  v_is_lesc             boolean := COALESCE((p->>'is_lesc')::boolean, false);
  v_event_kind          text := p->>'event_kind';
  v_old_expiry          date := NULLIF(p->>'old_expiry', '')::date;
  v_new_expiry          date := (p->>'new_expiry')::date;
BEGIN
  -- 1. UPSERT the record. document_number and issue_date only overwrite when
  --    the submission actually carried one (COALESCE keeps whatever's already
  --    on file otherwise) — a renewal filed without an issue date must not
  --    erase one an admin typed by hand in the manual document dialog.
  INSERT INTO public.employee_document_records
    (employee_id, document_type_id, expiry_date, issue_date, document_number, file_path, file_name, file_size, mime_type,
     reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at)
  VALUES
    (v_employee_id, v_document_type_id, v_expiry_date, v_issue_date, v_document_number, v_file_path, v_file_name, v_file_size, v_mime_type,
     v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now())
  ON CONFLICT (employee_id, document_type_id) DO UPDATE SET
    expiry_date         = EXCLUDED.expiry_date,
    issue_date          = COALESCE(EXCLUDED.issue_date, public.employee_document_records.issue_date),
    document_number     = COALESCE(EXCLUDED.document_number, public.employee_document_records.document_number),
    file_path            = EXCLUDED.file_path,
    file_name            = EXCLUDED.file_name,
    file_size            = EXCLUDED.file_size,
    mime_type            = EXCLUDED.mime_type,
    reminded_thresholds  = EXCLUDED.reminded_thresholds,
    pending_renewal_id   = NULL,
    updated_by           = EXCLUDED.updated_by,
    updated_at           = now();

  -- 2. LESC dual-write (the license lives on employees, not the record).
  IF v_is_lesc THEN
    UPDATE public.employees SET license_expiry_date = v_expiry_date WHERE id = v_employee_id;
  END IF;

  -- 3. Submission-sourced event (batch_id NULL; submission_id set).
  INSERT INTO public.employee_document_events
    (submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
  VALUES
    (v_submission_id, v_employee_id, v_document_type_id, v_event_kind, v_old_expiry, v_new_expiry);
END;
$$;

-- SECURITY: restated, not assumed. CREATE OR REPLACE keeps the existing ACL,
-- but this writer must never become callable by a browser-facing role, so the
-- grant it is allowed to have is written down here beside the definition.
REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;

-- Surface the issue date to the reviewer. The admin Renewals queue reads this
-- view, and the correction presets there base themselves on a date: today
-- that is the expiry already on record, which for a long-lapsed guard is
-- years in the past, so every preset lands behind today and the whole row is
-- filtered out — the reviewer who most needs one tap gets none. The issue
-- date on the submission is the document's own start and fixes that.
--
-- Column list restated verbatim from the live definition, with issue_date
-- APPENDED LAST: CREATE OR REPLACE VIEW may only add columns at the end of
-- the select list — inserting one in the middle is refused outright
-- ("cannot change name of view column"). security_invoker and the grant are
-- re-asserted rather than assumed, per the RLS migration guards in CLAUDE.md.
CREATE OR REPLACE VIEW public.v_doc201_renewal_submissions
WITH (security_invoker = true) AS
  SELECT r.id,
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
    e.full_name AS employee_name,
    e.guard_code,
    e.user_id AS employee_user_id,
    e.linked_user_ids AS employee_linked_user_ids,
    d.name AS detachment_name,
    dt.label AS document_label,
    dt.key AS document_key,
    r.issue_date
   FROM doc201_renewal_submissions r
     JOIN employees e ON e.id = r.employee_id
     LEFT JOIN detachments d ON d.id = r.detachment_id
     JOIN document_types dt ON dt.id = r.document_type_id;

GRANT SELECT ON public.v_doc201_renewal_submissions TO authenticated;
