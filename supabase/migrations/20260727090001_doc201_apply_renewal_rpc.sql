-- Atomic writer for renewal approval: record upsert + LESC dual-write +
-- event insert must all succeed or all roll back together. Before this RPC,
-- approveRenewal() ran these as three separate statements from JS — a
-- failure between the record write and the event insert left the record
-- correctly updated but the event silently lost, and a subsequent retry's
-- planRenewalApproval() would see the already-applied expiry and resolve to
-- 'already_current', mislabeling a genuine approval as an import race.
-- Spec: docs/superpowers/specs/2026-07-26-doc201-renewal-workflow-design.md
-- (Task 8 review follow-up.)
--
-- This is a dumb atomic writer, not a decision-maker: all values (including
-- reminded_thresholds and the event kind) are computed in JS by
-- planRenewalApproval and passed in via the jsonb payload.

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
  -- 1. UPSERT the record. document_number only overwrites when the
  --    submission actually carried one (COALESCE keeps whatever's already
  --    on file otherwise) — mirrors the JS `?? undefined` semantics this
  --    replaces.
  INSERT INTO public.employee_document_records
    (employee_id, document_type_id, expiry_date, document_number, file_path, file_name, file_size, mime_type,
     reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at)
  VALUES
    (v_employee_id, v_document_type_id, v_expiry_date, v_document_number, v_file_path, v_file_name, v_file_size, v_mime_type,
     v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now())
  ON CONFLICT (employee_id, document_type_id) DO UPDATE SET
    expiry_date         = EXCLUDED.expiry_date,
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

-- SECURITY: write RPC with SECURITY DEFINER — must never be callable by
-- browser-facing roles. Only the service-role admin client (approveRenewal)
-- invokes it.
REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;
