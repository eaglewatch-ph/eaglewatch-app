-- doc201_marker_lock + doc201_marker_release_row, and the reject/withdraw cleanup joined to the marker lock (#2619 PR-1 of 3, also #2629).
--
-- WHAT. Three functions. (A) doc201_marker_lock: NEW, internal. (B) doc201_marker_release_row: NEW, internal. (C) doc201_clear_renewal_marker:
-- restated from 20270105100000 (signature (uuid) RETURNS integer, SECURITY DEFINER, SET search_path = public, COMMENT and the REVOKE / GRANT are carried).
--
-- WHY. A renewal submission's marker (employee_document_records.pending_renewal_id) was set and cleared by writers that never saw each other:
-- the reject/withdraw cleanup, the already_current closer and the import's step 5 each cleared it on their own reading of the submission's status.
-- The cleanup cleared the marker of ANY submission whose status was not 'pending' (status <> 'pending'), which includes an 'approved' one: an approval
-- copies the scan to storage between its claim (pending -> approved) and the apply, and a late cleanup (after reject -> reopen -> approve) cleared the
-- marker mid-copy, so a second submission could be admitted and the apply then wiped ITS marker. The marker lock K(emp, type) serialises every writer
-- of one (employee, document type); the release helper clears only for the statuses the caller names.
--
-- LOCK ORDER (the canonical one; section 2.1 of the plan): [import batch row] -> K(emp, type) (ascending hash when several) -> [new RPCs: employee row
-- FOR KEY SHARE] -> record rows (id order, FOR NO KEY UPDATE) -> employee rows -> submission rows -> hard-copy advisory. K is only ever taken at the
-- START of a function's work, so nothing that holds a row lock waits for it: no cycle through K. The wrapper below is K -> record -> submission.
--
-- PRIOR BODY (PRE-CHECK on production before applying; owner go for this migration, dry run first inside begin; ... rollback;, never db push):
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_clear_renewal_marker(uuid)'::regprocedure;
--   -- must equal 54ebff6f5cddeb9d53de0c3124e4a0c9 (the function body of 20270105100000_doc201_import_confirm_lock_order.sql; the parity test computes it
--   -- from that file). A mismatch = STOP. Effect afterwards: all three functions exist, proconfig {search_path=public}, EXECUTE for service_role on the
--   -- wrapper ONLY (marker_lock and release_row: no EXECUTE for anyone).
-- BACKOUT: a DB-body restore is a protocol downgrade, newest-first only (plan 5.5): re-run the doc201_clear_renewal_marker block of 20270105100000.

-- (A) K(emp, type): the advisory lock every writer of one (employee, document type) marker takes first. Namespace 'doc201_marker|' is new.
CREATE OR REPLACE FUNCTION public.doc201_marker_lock(p_emp uuid, p_type uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('doc201_marker|' || p_emp::text || '|' || p_type::text, 0));
$$;

COMMENT ON FUNCTION public.doc201_marker_lock(uuid, uuid) IS
  'INTERNAL (no EXECUTE for anyone): the transaction-scoped marker lock K(employee, document type) of the renewal marker protocol (#2619). Taken FIRST in a function''s work, before any record / employee / submission row lock. doc201_import_marker_locks derives the same key for several submissions.';
REVOKE ALL ON FUNCTION public.doc201_marker_lock(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- (B) Clear (or delete) the marker of ONE submission on the canonical record, for the statuses the caller names. The caller holds K and has
-- ALREADY locked the (employee, type) record p_rec_id FOR NO KEY UPDATE (the #2621 shape: record -> submission). The helper re-verifies the marker on
-- that row, THEN reads the submission FOR SHARE (waits for an in-flight unlocked claim such as an old reopen; READ COMMITTED re-tests the status on the
-- committed row) and does nothing unless the status is in p_statuses. A bare stub (the five user-entered columns all NULL) is deleted, any other
-- record loses only its marker. It never searches by marker alone and never locks a second record: a marker displaced onto another type's record
-- is left (the import's step 2 still locks it). Returns rows deleted or cleared.
CREATE OR REPLACE FUNCTION public.doc201_marker_release_row(p_sub uuid, p_rec_id uuid, p_statuses text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_n integer;
BEGIN
  PERFORM 1 FROM public.employee_document_records r WHERE r.id = p_rec_id AND r.pending_renewal_id = p_sub;
  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM 1 FROM public.doc201_renewal_submissions s WHERE s.id = p_sub AND s.status = ANY (p_statuses) FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;

  DELETE FROM public.employee_document_records r
   WHERE r.id = p_rec_id AND r.pending_renewal_id = p_sub
     AND r.expiry_date IS NULL AND r.file_path IS NULL AND r.document_number IS NULL AND r.issue_date IS NULL AND r.remarks IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN RETURN v_n; END IF;

  UPDATE public.employee_document_records r SET pending_renewal_id = NULL
   WHERE r.id = p_rec_id AND r.pending_renewal_id = p_sub;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.doc201_marker_release_row(uuid, uuid, text[]) IS
  'INTERNAL (no EXECUTE for anyone): clears the marker of submission p_sub on the already-locked record p_rec_id (deletes a bare five-column stub) when the submission''s status (read FOR SHARE) is in p_statuses. Caller holds K and the record lock. Returns rows deleted or cleared (0 = nothing to do).';
REVOKE ALL ON FUNCTION public.doc201_marker_release_row(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated, service_role;

-- (C) The reject/withdraw cleanup. Was: record -> submission FOR SHARE with status <> 'pending' (which also cleared an APPROVED submission's marker).
-- Now: K first, the same record -> submission shape, and only the statuses a cleanup is for: rejected / withdrawn.
CREATE OR REPLACE FUNCTION public.doc201_clear_renewal_marker(p_submission uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_emp uuid;
  v_type uuid;
  v_rec uuid;
BEGIN
  -- employee and document type of a submission never change: a plain read is enough
  SELECT s.employee_id, s.document_type_id INTO v_emp, v_type
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM public.doc201_marker_lock(v_emp, v_type);

  SELECT r.id INTO v_rec
    FROM public.employee_document_records r
   WHERE r.employee_id = v_emp AND r.document_type_id = v_type AND r.pending_renewal_id = p_submission
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  RETURN public.doc201_marker_release_row(p_submission, v_rec, ARRAY['rejected', 'withdrawn']);
END;
$$;

COMMENT ON FUNCTION public.doc201_clear_renewal_marker(uuid) IS
  'Reject/withdraw cleanup for one renewal submission (#2621 R1-B2, #2619): takes the marker lock K, locks the record carrying the marker (FOR NO KEY UPDATE) then the submission (FOR SHARE), and deletes the bare stub / clears the marker ONLY when the submission is rejected or withdrawn. Does NOTHING for a pending (a reopen won), an approved (an approval is copying the scan) or a confirmed submission, or a gone one. Returns rows deleted or cleared. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_clear_renewal_marker(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_clear_renewal_marker(uuid) TO service_role;
