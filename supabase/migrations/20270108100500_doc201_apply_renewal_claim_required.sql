-- pipeline: apply-after-deploy
-- 20270108100500_doc201_apply_renewal_claim_required
-- What it changes: doc201_apply_renewal (20270108100400) checked the claim only when the payload carried claim_id. From here a call for a
-- submission (submission_id set) MUST carry it: a payload without claim_id raises doc201_claim_lost. Same signature, SET lines and ACLs; the
-- body is 20270108100400's except the doc201-claim block.
-- Why it is applied after the deploy: an app instance from before 20270108100400 never sends claim_id; if it lost a response, reverted its
-- claim and the row was decided again, its still-running apply would skip the check and commit against that decision. Once the new app is the
-- only caller (old instances drained) the claim can be made mandatory. Applying this BEFORE the deploy would make every old-instance
-- approval fail with doc201_claim_lost.
-- Backout: re-run the function and COMMENT of 20270108100400 (CREATE OR REPLACE restores the optional check; no data change).

CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  -- doc201-license-writer: begin
  v_prev_writer text;
  -- doc201-license-writer: end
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
  -- doc201-generation: begin
  -- The new version of this document, minted once. Everything this approval writes (record, scan stamp, licence) carries it; later blocks
  -- (receipt / promise carry) read it from here.
  v_gen                 uuid := gen_random_uuid();
  -- doc201-generation: end
BEGIN
  -- 1. UPSERT the record. document_number and issue_date only overwrite when
  --    the submission actually carried one (COALESCE keeps whatever's already
  --    on file otherwise) — a renewal filed without an issue date must not
  --    erase one an admin typed by hand in the manual document dialog.
  INSERT INTO public.employee_document_records
    (employee_id, document_type_id, expiry_date, issue_date, document_number, file_path, file_name, file_size, mime_type,
     -- doc201-generation: begin
     reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at, generation, file_generation, file_license_generation)
     -- doc201-generation: was      reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at)
     -- doc201-generation: end
  VALUES
    (v_employee_id, v_document_type_id, v_expiry_date, v_issue_date, v_document_number, v_file_path, v_file_name, v_file_size, v_mime_type,
     -- doc201-generation: begin
     v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now(), v_gen,
     CASE WHEN v_file_path IS NOT NULL THEN v_gen END,
     CASE WHEN v_is_lesc AND v_file_path IS NOT NULL THEN v_gen END)
     -- doc201-generation: was      v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now())
     -- doc201-generation: end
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
    -- doc201-generation: begin
    updated_at           = now(),
    generation           = v_gen,
    file_generation      = CASE WHEN v_file_path IS NOT NULL THEN v_gen END,
    file_license_generation = CASE WHEN v_is_lesc AND v_file_path IS NOT NULL THEN v_gen END;
    -- doc201-generation: was     updated_at           = now();
    -- doc201-generation: end

  -- BEGIN doc201-renewal-license-cas
  -- Licence compare-and-swap (#1672). The record was upserted first (record -> employee lock order, like the import and
  -- doc201_manual_record_write). A licence that is no longer what the approver read RAISES, rolling the record and the event back. The
  -- key absent (the old app) = no check; prev_license.expiry_date may be JSON null (a NULL licence on file is a real baseline).
  IF v_is_lesc AND jsonb_typeof(p->'prev_license') = 'object' THEN
    DECLARE
      v_cur_lic date;
    BEGIN
      SELECT em.license_expiry_date INTO v_cur_lic
        FROM public.employees em
       WHERE em.id = v_employee_id
         FOR NO KEY UPDATE;
      IF v_cur_lic IS DISTINCT FROM (p->'prev_license'->>'expiry_date')::date THEN
        RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';
      END IF;
    END;
  END IF;

  -- END doc201-renewal-license-cas
  -- doc201-claim: begin
  -- Claim check (#2682), now REQUIRED (20270108100500). The app claims the submission (pending -> approved, claim_id = a fresh uuid,
  -- approved_expiry, decided_by) BEFORE this call, but a lost response lets it put the claim back and the row be decided again while this call
  -- still runs (up to the 30 s statement timeout). Whenever the call is for a submission (submission_id set) it must carry p.claim_id, and the
  -- claim must still be THIS attempt's: status approved, claim_id = p.claim_id, approved_expiry = p.claim_expiry and decided_by = updated_by.
  -- Otherwise (including a payload without claim_id, as an old app instance sends) it RAISES doc201_claim_lost and the transaction rolls
  -- everything back. The check is an UPDATE, so the row lock is taken, the WHERE is re-evaluated after any wait (a reject / revert that
  -- committed first makes it miss), and the same statement CONSUMES the claim: claim_id becomes NULL and applied_claim_id = p.claim_id, so the
  -- app's guarded revert (which matches claim_id) misses once this apply commits, a repeat of the same payload is claim_lost, and the app can
  -- read applied_claim_id to know THIS attempt committed. decided_at is left alone. A call without submission_id has no claim to check.
  -- Lock order: record (upsert above) -> employee (licence CAS above) -> submission (here) -> hard-copy advisory (doc201_carry_rows below),
  -- the writers' canonical order (see 20270105100000_doc201_import_confirm_lock_order.sql, lines 17-20 and 106-110), so no cycle with the
  -- importer's step 5 or the closer.
  IF v_submission_id IS NOT NULL THEN
    IF NOT (p ? 'claim_id') THEN
      RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.doc201_renewal_submissions s
       SET claim_id = NULL, applied_claim_id = (p->>'claim_id')::uuid
     WHERE s.id = v_submission_id AND s.status = 'approved'
       AND s.claim_id = (p->>'claim_id')::uuid
       AND s.approved_expiry = (p->>'claim_expiry')::date
       AND s.decided_by IS NOT DISTINCT FROM v_updated_by;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  -- doc201-claim: end
  -- 2. LESC dual-write (the license lives on employees, not the record).
  IF v_is_lesc THEN
    -- doc201-license-writer: begin
    -- Label the next statement for employees_record_license_change; restored right after. No RETURN, EXIT or handler in between: an
    -- error aborts the statement and the (sub)transaction, which rolls the label back with it.
    v_prev_writer := current_setting('doc201.license_writer', true);
    PERFORM set_config('doc201.license_writer', 'apply_renewal', true);
    -- doc201-license-writer: end
    -- doc201-generation: begin
    UPDATE public.employees SET license_expiry_date = v_expiry_date, license_generation = v_gen WHERE id = v_employee_id;
    -- doc201-generation: was     UPDATE public.employees SET license_expiry_date = v_expiry_date WHERE id = v_employee_id;
    -- doc201-generation: end
    -- doc201-license-writer: begin
    PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
    -- doc201-license-writer: end
  END IF;

  -- 3. Submission-sourced event (batch_id NULL; submission_id set).
  -- BEGIN doc201-event-issue-date
  -- The issue date submitted WITH this renewal belongs to the new expiry (a printed-expiry renewal sends none => NULL => inferred).
  INSERT INTO public.employee_document_events
    (submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date)
  VALUES
    (v_submission_id, v_employee_id, v_document_type_id, v_event_kind, v_old_expiry, v_new_expiry,
     CASE WHEN v_issue_date IS NOT NULL AND v_issue_date < v_new_expiry THEN v_issue_date END);
  -- END doc201-event-issue-date
  -- doc201-carry: begin
  -- 4. Hard-copy carry (section 4b, R9-1). The paper submitted with this renewal is the paper of the new version, whatever expiry HR
  --    corrected to: the submission's promise is materialised into the ledger once (same promise_id) and every effective receipt /
  --    promise / collected mark bound to the submission is carried to v_gen. Approval ALWAYS transfers and never flags a mismatch.
  --    The app claims the submission (pending -> approved) before this call, so the carry does not read its status; it is idempotent
  --    (UNIQUE carried_from_id, UNIQUE promise_id), so a re-run after a lost response adds nothing. Lock order: the submission row
  --    (FOR SHARE) then the key's advisory lock, after the record / employee locks above -- the order every pending-lane writer takes.
  IF v_submission_id IS NOT NULL THEN
    PERFORM public.doc201_carry_rows(v_submission_id, v_gen, NULL, false);
  END IF;
  -- doc201-carry: end
  -- doc201-license-proof: begin
  -- Explicit evidence (R2-B1 / R2-B2): the record (scan + stamp) and employees.license_generation / license_expiry_date are final here.
  IF v_is_lesc AND v_file_path IS NOT NULL THEN
    PERFORM public.doc201_record_license_scan_proof((SELECT r.id FROM public.employee_document_records r
                                                      WHERE r.employee_id = v_employee_id AND r.document_type_id = v_document_type_id),
                                                     'apply_renewal', true);
  END IF;
  -- doc201-license-proof: end
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_renewal(jsonb) IS
    'Atomic 201 renewal approval: upsert the document record, dual-write employees.license_expiry_date for the Security License '
  '(is_lesc), insert the submission-sourced event (see 20260727090001, 20260911140000). Licence CAS (20261107140000): when is_lesc and '
  'p.prev_license is a JSON object {expiry_date}, the record is upserted first, then the employee row is locked FOR NO KEY UPDATE and a '
  'licence that is no longer prev_license.expiry_date (NULL allowed) RAISES doc201_license_changed (P0001), rolling the record and the '
  'event back; the key absent = no check (old app). The event also records new_issue_date = the issue date submitted with the renewal '
  'when it is before the new expiry (else NULL = inferred). Service role only; authorization stays in the app.'
  ' Generation (20261109150100): mints one version token v_gen; the record gets generation = v_gen and, when the approval carries a scan, file_generation = v_gen (Security License: file_license_generation = v_gen too); employees.license_generation = v_gen in the licence write.'
  ' Carry (section 4b): when p.submission_id is set, the submission''s promise is materialised into the hard-copy ledger (once, same promise_id) and every effective receipt / promise / collected mark bound to the submission is carried to v_gen in the same transaction (doc201_carry_rows); approval never flags a version mismatch.'
  ' Claim check (20270108100500): when p.submission_id is set the call REQUIRES p.claim_id (a payload without it RAISES doc201_claim_lost); the submission row is updated (after the record and employee locks) and the call RAISES doc201_claim_lost (P0001) unless the row is still status approved with claim_id = p.claim_id (this attempt''s own id), approved_expiry = claim_expiry and decided_by = updated_by; the same statement consumes the claim (claim_id NULL, applied_claim_id = p.claim_id), so a guarded revert matching the claim misses after commit; a call without submission_id is unchecked.';

REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;
