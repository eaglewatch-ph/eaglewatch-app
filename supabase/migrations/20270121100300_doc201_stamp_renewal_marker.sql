-- doc201_stamp_renewal_marker: stamp a pending renewal's marker in ONE locked database call (#2664 R5-B2, R5-B3).
--
-- WHAT. One NEW function (nothing restated): doc201_stamp_renewal_marker(p_submission uuid, p_actor uuid) RETURNS text, SECURITY DEFINER, SET search_path = public,
-- lock_timeout 10s, statement_timeout 30s. Under the marker lock K(employee, type) it checks that the submission is STILL pending and that the (employee, type)
-- record's marker is free or its own, and writes the marker (or inserts the bare stub when the record does not exist) in the same transaction. Outcomes:
-- 'stamped' (written), 'already_stamped' (the record already carries this id: a retry whose first call committed), 'not_pending' (the submission was decided
-- meanwhile: nothing written, no stub), 'marker_taken' (another submission's marker: nothing written, no self-healing, that is #2619), 'not_found'.
-- WHY. The app used to stamp the marker with separate PostgREST statements (find the record, update or insert, retry, read the status afterwards and clean up).
-- Every exit from 'pending' is followed by a marker clear (reject / withdraw: doc201_clear_renewal_marker under K; import confirm: doc201_import_confirm_step
-- confirms only a stamped submission since 20270121100200; approve: doc201_apply_renewal clears it in its record upsert; already-current close: takes K),
-- but a stamp that ran OUTSIDE K and committed late (a paused or retried request) wrote a decided submission's id back after that clear: a confirmed or
-- completed-approved id left on the record blocks the guard's next renewal (R5-B2), and the post-write status read / cleanup could itself fail (R5-B3).
-- This function reads the status FOR SHARE after taking K and the record lock, so it writes only while the submission is pending at that instant and any later
-- exit from pending finds the marker and clears it. A late, duplicate or retried call re-checks everything itself.
-- LOCK ORDER (the canonical one): K(emp, type) -> employee row FOR KEY SHARE (rule E, as the closer 20270107100100 does) -> record FOR NO KEY UPDATE ->
-- submission FOR SHARE. The stub-insert path locks the submission before it inserts the record, which only a record writer outside K could meet; the deadlock
-- detector is the backstop and the app retries once.
--
-- PRE-CHECK (before applying): select to_regprocedure('public.doc201_stamp_renewal_marker(uuid,uuid)'); must be NULL.
-- EFFECT afterwards: the function exists, prosecdef, proconfig {search_path=public, lock_timeout=10s, statement_timeout=30s}, EXECUTE for service_role ONLY
-- (has_function_privilege false for anon, authenticated and PUBLIC). The new app calls this function from its first request: apply BEFORE the deploy.
-- BACKOUT: drop the function only AFTER the app that calls it is reverted.

CREATE OR REPLACE FUNCTION public.doc201_stamp_renewal_marker(p_submission uuid, p_actor uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_emp    uuid;
  v_type   uuid;
  v_rec    uuid;
  v_marker uuid;
  v_status text;
BEGIN
  -- employee and document type of a submission never change: a plain read is enough
  SELECT s.employee_id, s.document_type_id INTO v_emp, v_type
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  PERFORM public.doc201_marker_lock(v_emp, v_type);
  PERFORM 1 FROM public.employees em WHERE em.id = v_emp FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  SELECT r.id, r.pending_renewal_id INTO v_rec, v_marker
    FROM public.employee_document_records r
   WHERE r.employee_id = v_emp AND r.document_type_id = v_type
     FOR NO KEY UPDATE;

  -- FOR SHARE blocks any status change until this transaction ends; READ COMMITTED re-reads the committed row after a wait
  SELECT s.status INTO v_status
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission FOR SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_status <> 'pending' THEN RETURN 'not_pending'; END IF;

  IF v_rec IS NULL THEN
    INSERT INTO public.employee_document_records (employee_id, document_type_id, pending_renewal_id, created_by, updated_by)
    VALUES (v_emp, v_type, p_submission, p_actor, p_actor)
    ON CONFLICT (employee_id, document_type_id) DO NOTHING;
    IF FOUND THEN RETURN 'stamped'; END IF;
    -- a record writer outside K (manual dialog, apply) created the row meanwhile: lock it and treat it like any other record
    SELECT r.id, r.pending_renewal_id INTO v_rec, v_marker
      FROM public.employee_document_records r
     WHERE r.employee_id = v_emp AND r.document_type_id = v_type
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'doc201_stamp_record_moved' USING ERRCODE = 'P0001'; END IF;  -- the app retries once
  END IF;

  IF v_marker = p_submission THEN RETURN 'already_stamped'; END IF;
  IF v_marker IS NOT NULL THEN RETURN 'marker_taken'; END IF;

  UPDATE public.employee_document_records r SET pending_renewal_id = p_submission WHERE r.id = v_rec;
  RETURN 'stamped';
END;
$$;

COMMENT ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) IS
  'Stamps a PENDING renewal submission''s marker on its (employee, type) record in one transaction (#2664): takes the marker lock K, the employee row (key share), the record (no key update), then reads the submission FOR SHARE and writes only while it is pending and the marker is free or its own (inserts a bare stub when no record exists). Outcomes: stamped / already_stamped / not_pending / marker_taken / not_found. Writes nothing for a decided submission and never overwrites another submission''s marker. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) TO service_role;
