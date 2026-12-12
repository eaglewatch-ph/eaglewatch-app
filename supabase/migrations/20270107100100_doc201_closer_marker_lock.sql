-- doc201_close_submission_already_current: the approval's already-current close joins the marker lock and checks what it claims (#2619 PR-1 of 3).
--
-- WHAT. One function restated whole from 20261109150100 (its latest definition). Only the marked "doc201-marker" blocks differ (a block that replaces
-- lines keeps them as "-- doc201-marker: was <line>"); SECURITY DEFINER, VOLATILE, every SET (search_path = public, lock_timeout 10s, statement_timeout
-- 30s), the COMMENT's content and the REVOKE / GRANT are carried. The signature and the result keys the deployed app reads (status ok / already_decided,
-- outcome, carry) are unchanged: the app maps every status it does not know to its generic retry text, so the old app on this body is safe.
--   1. K(employee, type) FIRST, then the employee row FOR KEY SHARE on every call (rule E), then the record (FOR NO KEY UPDATE), then the submission.
--   2. Before the claim, under those locks: a submission that is no longer pending answers already_decided as before; the marker on the (employee, type)
--      record must still be THIS submission, else {status: no_longer_holds}; the current expiry (the record's, or employees.license_expiry_date for
--      security_license, read FOR SHARE after the record lock so a licence correction cannot commit before the carry) must equal p_current_expiry, else {status: changed}. Both return with nothing written and nothing carried.
--   3. The marker release is doc201_marker_release_row (20270107100000): the record is deleted only when it is a bare stub in the FIVE-column sense
--      (remarks counts; the old four-column rule is replaced), otherwise it just loses its marker.
-- WHY. The close claimed the submission on its status alone: a record hand-deleted or retyped after the app read it, or an expiry corrected in between,
-- still closed the submission and carried its promise to a document the paper no longer describes; and its marker clear ran outside the lock every other
-- marker writer will take.
--
-- PRIOR BODY (PRE-CHECK on production before applying; owner go for this migration, dry run first inside begin; ... rollback;, never db push):
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_close_submission_already_current(uuid, uuid, date, date)'::regprocedure;
--   -- must equal cf11ca1799bc2b9a1e9215e47a6159ae (the function body of 20261109150100_doc201_copy_writers.sql; the parity test computes it from that
--   -- file). A mismatch = STOP. Effect afterwards: prosrc contains 'doc201_marker_lock', proconfig {search_path=public, lock_timeout=10s,
--   -- statement_timeout=30s}, EXECUTE for service_role only. Needs 20270107100000 first (it creates the two helpers this body calls).
-- BACKOUT: a DB-body restore is a protocol downgrade, newest-first only (plan 5.5): re-run the closer block of 20261109150100.

CREATE OR REPLACE FUNCTION public.doc201_close_submission_already_current(
  p_submission_id    uuid,
  p_actor            uuid,
  p_effective_expiry date,
  p_current_expiry   date
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_s     record;
  v_rec   record;
  v_rows  int;
  v_carry jsonb;
  -- doc201-marker: begin
  v_rec_id     uuid;
  v_status     text;
  v_is_lesc    boolean;
  v_cur_expiry date;
  -- doc201-marker: end
BEGIN
  IF p_submission_id IS NULL OR p_actor IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor');
  END IF;
  SELECT s.employee_id, s.document_type_id, s.status INTO v_s FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- doc201-marker: begin

  -- K first (before any row lock), then the employee row FOR KEY SHARE on EVERY call (rule E): HR's employee delete either waits for this
  -- transaction or goes first and this one returns not_found, never a record -> employee wait. KEY SHARE conflicts only with FOR UPDATE / DELETE.
  PERFORM public.doc201_marker_lock(v_s.employee_id, v_s.document_type_id);
  PERFORM 1 FROM public.employees em WHERE em.id = v_s.employee_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- doc201-marker: end

  -- record row first, then the submission (the import chunk's order: it locks its record rows before it closes submissions)
  -- doc201-marker: begin
  SELECT r.id INTO v_rec_id FROM public.employee_document_records r
   WHERE r.employee_id = v_s.employee_id AND r.document_type_id = v_s.document_type_id
     FOR NO KEY UPDATE;
  -- doc201-marker: was   PERFORM 1 FROM public.employee_document_records r
  -- doc201-marker: was    WHERE r.employee_id = v_s.employee_id AND r.document_type_id = v_s.document_type_id
  -- doc201-marker: was      FOR NO KEY UPDATE;
  -- doc201-marker: end
  -- doc201-marker: begin
  -- Under K and the record lock, BEFORE the claim: a submission someone else already decided stays already_decided; a marker that is no longer this
  -- submission's (a hand delete or type change of the record) or an expiry that is no longer the one the caller read (a manual correction, a licence
  -- change) writes nothing and carries nothing: the app answers its generic retry text (no_longer_holds / changed).
  SELECT s.status INTO v_status FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_status <> 'pending' THEN
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  IF v_rec_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.id = v_rec_id AND r.pending_renewal_id = p_submission_id) THEN
    RETURN jsonb_build_object('status', 'no_longer_holds');
  END IF;
  SELECT (dt.key = 'security_license') INTO v_is_lesc FROM public.document_types dt WHERE dt.id = v_s.document_type_id;
  IF COALESCE(v_is_lesc, false) THEN
    -- the licence column is the authority for LESC. Read FOR SHARE and only AFTER the record lock (record -> employee, the order of every other
    -- writer, 20261115100000): a manual licence write holds the employee FOR NO KEY UPDATE until it commits, so it cannot commit between this check
    -- and the carry below (the share lock is kept to the end of the transaction); the closer waits for it and then answers changed. The employee
    -- row is already key-share locked above, so HR's delete never waits behind this share lock in a cycle.
    SELECT em.license_expiry_date INTO v_cur_expiry FROM public.employees em WHERE em.id = v_s.employee_id FOR SHARE;
  ELSE
    SELECT r.expiry_date INTO v_cur_expiry FROM public.employee_document_records r WHERE r.id = v_rec_id;
  END IF;
  IF v_cur_expiry IS DISTINCT FROM p_current_expiry THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;
  -- doc201-marker: end

  -- the claim, the same guarded UPDATE as the app's (renewals/actions.ts): zero rows = a concurrent second decision (approve, reject,
  -- import, another already-current close) already won
  UPDATE public.doc201_renewal_submissions s
     SET status = 'confirmed_by_import', decided_by = p_actor, decided_at = now(), updated_at = now()
   WHERE s.id = p_submission_id AND s.status = 'pending';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;

  -- doc201-marker: begin
  -- the shared release (a bare stub is deleted, any other record just loses its marker) on the record locked above; the stub rule is now the
  -- five-column one of the cleanup wrapper (remarks counts), so a remarks-only record is kept
  PERFORM public.doc201_marker_release_row(p_submission_id, v_rec_id, ARRAY['confirmed_by_import']);
  -- doc201-marker: was   -- clearMarkerAndStub (lib/doc201/renewal-server.ts), ported exactly: a bare stub (no expiry / file / number / issue date) is deleted,
  -- doc201-marker: was   -- any other record just loses its marker
  -- doc201-marker: was   SELECT r.id, (r.expiry_date IS NULL AND r.file_path IS NULL AND r.document_number IS NULL AND r.issue_date IS NULL) AS is_stub
  -- doc201-marker: was     INTO v_rec
  -- doc201-marker: was     FROM public.employee_document_records r
  -- doc201-marker: was    WHERE r.employee_id = v_s.employee_id AND r.document_type_id = v_s.document_type_id AND r.pending_renewal_id = p_submission_id;
  -- doc201-marker: was   IF FOUND THEN
  -- doc201-marker: was     IF v_rec.is_stub THEN
  -- doc201-marker: was       DELETE FROM public.employee_document_records WHERE id = v_rec.id;
  -- doc201-marker: was     ELSE
  -- doc201-marker: was       UPDATE public.employee_document_records SET pending_renewal_id = NULL WHERE id = v_rec.id;
  -- doc201-marker: was     END IF;
  -- doc201-marker: was   END IF;
  -- doc201-marker: end

  -- R9-1 / R8-2: carry to the record's CURRENT generation, flagged when the current expiry is not the one the paper stands for
  v_carry := public.doc201_carry_on_close(p_submission_id, p_effective_expiry, p_current_expiry);
  RETURN jsonb_build_object('status', 'ok', 'outcome', 'already_current', 'carry', v_carry);
END;
$$;

COMMENT ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) IS
  'The approval''s already_current branch as ONE transaction: marker lock K, employee FOR KEY SHARE, the record, then (#2619) the checks - a submission that is not pending is {status: already_decided}, a marker that is no longer this submission''s is {status: no_longer_holds}, a current expiry (the record''s; employees.license_expiry_date for security_license) that is not p_current_expiry is {status: changed}; the last two write and carry nothing. Then the claim (pending -> confirmed_by_import, decided_by = p_actor), the marker release (a bare five-column stub is deleted, any other record just loses its marker) and the carry of the submission''s hard-copy commitments to the record''s CURRENT generation, flagged version_check = mismatch when p_current_expiry differs from p_effective_expiry (the HR-corrected expiry, else the proposed one). Returns {status ok|already_decided|no_longer_holds|changed|not_found|invalid, outcome, carry}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) TO service_role;
