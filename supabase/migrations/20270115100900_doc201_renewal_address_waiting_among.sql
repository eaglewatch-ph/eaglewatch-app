-- Address check on a 201 renewal: membership read for the GIVEN submissions (closes #2831), and the filing compare-and-swap (F4b review round 1).
--
-- 1. doc201_renewal_address_waiting_among(p_ids): see below.
--    doc201_employee_gate_for_user(p_employee, p_user, p_with_address): the supervisor surfaces' gate row + scope in one statement (round 4).
-- 2. doc201_file_renewal_with_address(p_submission, p_address) is REPLACED (same signature, so its grants carry over; restated below). It has no
--    caller before F4b's code. The new body requires the four expected_* keys in p_address (the on-file address the app read) and refuses the filing
--    with the constant message doc201_address_changed when the employee row no longer matches, so an answer for address A can never be stored
--    against an address HR changed to B in between, and with doc201_filing_gate_changed when the guard's detachment or status moved since the app
--    authorized the caller (a transfer or dismissal in between), or, when p_address carries scope_user_id (a supervisor caller), when that user is no
--    longer in scope of the guard's detachment (round 5: an unassignment between the app's gate read and the filing).
--
-- DEPLOY. Additive / replace; apply BEFORE the code is live: the admin renewals queue, the address detail loader and the Decide action call
-- doc201_renewal_address_waiting_among from their first request (a missing function marks every row 'Address check unavailable'), and the upload
-- code sends expected_* (address, detachment, status) to the replaced filing function. Nothing calls the filing function before this PR's code, so applying first is safe.
-- BACKOUT: code first (revert the PR), then DROP FUNCTION public.doc201_employee_gate_for_user(uuid, uuid, boolean), DROP FUNCTION public.doc201_renewal_address_waiting_among(uuid[]) and re-create
-- doc201_file_renewal_with_address from 20270108100200_doc201_renewal_address.sql (the body without the expected_* check).

--
-- doc201_renewal_address_waiting(p_limit, p_offset) lists every submission an address decision may be taken on. The app's membership checks (the
-- Decide action, the detail loader, the page's rows) only need "which of THESE ids are waiting", but used to page the whole waiting list through
-- the API (500 rows a call, one round trip per page, not one snapshot). This function answers that in ONE atomic read.
--
-- ONE implementation of the eligibility rule: this function calls doc201_renewal_address_waiting() and filters its result, so the rule
-- (address_check different, no decision, confirmed_by_import or approved with a durable employee_document_events row) is never copied.
-- Returns only submission ids (no address text). SECURITY INVOKER, service role only, exactly as the waiting list itself.

CREATE OR REPLACE FUNCTION public.doc201_renewal_address_waiting_among(p_ids uuid[])
RETURNS TABLE (submission_id uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT w.submission_id
    FROM public.doc201_renewal_address_waiting() w
   WHERE w.submission_id = ANY (p_ids)
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_waiting_among(uuid[]) IS
  'Which of the given submission ids are waiting for an address decision NOW: exactly the rows doc201_renewal_address_waiting() returns (the one implementation of the rule; this filters it), restricted to p_ids, in one atomic read. A NULL or empty array returns nothing. Ids only. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.doc201_renewal_address_waiting_among(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_waiting_among(uuid[]) TO service_role;

-- The filing function: replaced above, grants restated (CREATE OR REPLACE keeps them; never assumed).
CREATE OR REPLACE FUNCTION public.doc201_file_renewal_with_address(p_submission jsonb, p_address jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id     uuid;
  v_check  text;
  v_hash   text;
  v_street text;
  v_brgy   text;
  v_city   text;
  v_prov   text;
  v_key    text;
  v_emp    uuid;
  v_cur    record;
  v_scope  uuid;
BEGIN
  IF jsonb_typeof(p_submission) IS DISTINCT FROM 'object' OR jsonb_typeof(p_address) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_submission -> 'id') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
  END IF;
  -- every address value is a JSON string or null (a number / object / array is refused before it can be cast)
  FOREACH v_key IN ARRAY ARRAY['address_check', 'proposed_street', 'proposed_barangay', 'proposed_city', 'proposed_province', 'address_on_file_hash',
                     'expected_street', 'expected_barangay', 'expected_city', 'expected_province',
                     'expected_detachment_id', 'expected_status', 'scope_user_id'] LOOP
    IF jsonb_typeof(p_address -> v_key) IS NOT NULL AND jsonb_typeof(p_address -> v_key) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  -- the on-file address the app read (null = blank on file): every key must be PRESENT, so a caller cannot skip the compare-and-swap below
  FOREACH v_key IN ARRAY ARRAY['expected_street', 'expected_barangay', 'expected_city', 'expected_province',
                     'expected_detachment_id', 'expected_status'] LOOP
    IF NOT (p_address ? v_key) THEN
      RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF jsonb_typeof(p_submission -> 'employee_id') IS DISTINCT FROM 'string'
     OR (p_submission ->> 'employee_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
  END IF;
  v_emp := (p_submission ->> 'employee_id')::uuid;
  IF p_address ->> 'scope_user_id' IS NOT NULL THEN
    IF (p_address ->> 'scope_user_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
    END IF;
    v_scope := (p_address ->> 'scope_user_id')::uuid;
  END IF;
  v_check := p_address ->> 'address_check';
  IF v_check IS NULL OR v_check NOT IN ('same', 'different') THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  v_hash := p_address ->> 'address_on_file_hash';
  IF v_hash IS NULL OR v_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'doc201_address_bad_hash' USING ERRCODE = '22023';
  END IF;
  v_street := NULLIF(public._option_clean_text(p_address ->> 'proposed_street'), '');
  v_brgy   := NULLIF(public._option_clean_text(p_address ->> 'proposed_barangay'), '');
  v_city   := NULLIF(public._option_clean_text(p_address ->> 'proposed_city'), '');
  v_prov   := NULLIF(public._option_clean_text(p_address ->> 'proposed_province'), '');
  IF v_check = 'same' THEN
    IF num_nonnulls(v_street, v_brgy, v_city, v_prov) <> 0 THEN
      RAISE EXCEPTION 'doc201_address_unexpected_proposal' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF v_city IS NULL THEN
      RAISE EXCEPTION 'doc201_address_city_required' USING ERRCODE = '22023';
    END IF;
    IF v_street ~ '[\x01-\x1f\x7f-\x9f]' OR v_brgy ~ '[\x01-\x1f\x7f-\x9f]' OR v_city ~ '[\x01-\x1f\x7f-\x9f]' OR v_prov ~ '[\x01-\x1f\x7f-\x9f]' THEN
      RAISE EXCEPTION 'doc201_address_bad_chars' USING ERRCODE = '22023';
    END IF;
    IF char_length(v_street) > 200 OR char_length(v_brgy) > 100 OR char_length(v_city) > 100 OR char_length(v_prov) > 100 THEN
      RAISE EXCEPTION 'doc201_address_too_long' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Compare-and-swap on what the app read, INSIDE this transaction: the employee row is locked FOR SHARE (a concurrent address save waits, or has
  -- already committed and is seen here), then the four columns are compared cleaned and null-safe, exactly as doc201_renewal_decide_address does. A
  -- mismatch means HR changed the address after the app's snapshot check: nothing is written, constant message, no address text. The app maps it to
  -- the address_changed answer (fresh address, the uploader answers again). Lock order: employee row only (the address row does not exist yet).
  SELECT e.street, e.barangay, e.city, e.province, e.detachment_id::text AS detachment_id, e.status::text AS status
    INTO v_cur FROM public.employees e WHERE e.id = v_emp FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
  END IF;
  -- The gate the app authorized on (the guard's detachment and status, read in the same row as the address) must still hold, exactly and null-safe:
  -- a transfer or a dismissal between that read and this lock refuses the filing (nothing written), so a stale authorization never commits and the
  -- submission never records the old detachment. The app re-runs its own gate on a fresh row (the inactive-status list stays in TypeScript).
  IF v_cur.detachment_id IS DISTINCT FROM (p_address ->> 'expected_detachment_id')
     OR v_cur.status IS DISTINCT FROM (p_address ->> 'expected_status') THEN
    RAISE EXCEPTION 'doc201_filing_gate_changed';
  END IF;
  -- A supervisor caller (scope_user_id; null for admin / HR / guard callers = no check): the same scope verdict the app authorized on, re-asked INSIDE
  -- this transaction. The guard's detachment's assignment rows are locked FOR SHARE first (an unassignment in flight waits, and once it commits its row
  -- is gone), THEN every employee row holding the supervisor's login (user_id or linked_user_ids: the rows the verdict's one-holder and assignment
  -- joins read) is locked FOR SHARE too, so an admin unlink or account move waits for this filing and the verdict reads the locked link. A lock that
  -- finds no row proves nothing (a holder or assignment committed away before it, or one this snapshot cannot see), so no holder row, or no assignment
  -- row of that holder in the guard's detachment (locked in a fresh statement, after the holder lock), refuses the filing. Only THEN
  -- the verdict comes from doc201_employee_gate_for_user in a new statement (a fresh snapshot): the rule exists only there.
  IF v_scope IS NOT NULL THEN
    PERFORM 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id::text = v_cur.detachment_id FOR SHARE;
    PERFORM 1 FROM public.employees h WHERE h.user_id = v_scope OR v_scope = ANY (h.linked_user_ids) FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'doc201_filing_gate_changed';
    END IF;
    PERFORM 1 FROM public.detachment_supervisors ds JOIN public.employees h ON h.id = ds.employee_id
      WHERE ds.detachment_id::text = v_cur.detachment_id AND (h.user_id = v_scope OR v_scope = ANY (h.linked_user_ids)) FOR SHARE OF ds;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'doc201_filing_gate_changed';
    END IF;
    IF NOT COALESCE((SELECT g.in_scope FROM public.doc201_employee_gate_for_user(v_emp, v_scope, false) g), false) THEN
      RAISE EXCEPTION 'doc201_filing_gate_changed';
    END IF;
  END IF;
  IF NULLIF(public._option_clean_text(v_cur.street), '')   IS DISTINCT FROM NULLIF(public._option_clean_text(p_address ->> 'expected_street'), '')
     OR NULLIF(public._option_clean_text(v_cur.barangay), '') IS DISTINCT FROM NULLIF(public._option_clean_text(p_address ->> 'expected_barangay'), '')
     OR NULLIF(public._option_clean_text(v_cur.city), '')     IS DISTINCT FROM NULLIF(public._option_clean_text(p_address ->> 'expected_city'), '')
     OR NULLIF(public._option_clean_text(v_cur.province), '') IS DISTINCT FROM NULLIF(public._option_clean_text(p_address ->> 'expected_province'), '') THEN
    RAISE EXCEPTION 'doc201_address_changed';
  END IF;

  -- EXPLICIT column list: the 13 columns the app's insert sends (lib/doc201/renewal-submit.ts) plus the 9 hard-copy promise columns, so every
  -- other column (status, submitted_at, created_at, updated_at) takes its NOT NULL DEFAULT and a caller cannot set status. A unique-index or
  -- CHECK refusal propagates with its own SQLSTATE (23505, 23514): there is deliberately no EXCEPTION block.
  INSERT INTO public.doc201_renewal_submissions
    (id, employee_id, document_type_id, detachment_id, old_expiry, proposed_expiry, issue_date, document_number,
     file_path, file_name, file_size, mime_type, submitted_by,
     hard_copy_promise_id, hard_copy_promised_by, hard_copy_promise_made_at, hard_copy_promise_kind, hard_copy_collected_on,
     hard_copy_promiser_role, hard_copy_promiser_employee_id, hard_copy_promiser_user_id, hard_copy_promise_recorded_by)
  SELECT r.id, r.employee_id, r.document_type_id, r.detachment_id, r.old_expiry, r.proposed_expiry, r.issue_date, r.document_number,
         r.file_path, r.file_name, r.file_size, r.mime_type, r.submitted_by,
         r.hard_copy_promise_id, r.hard_copy_promised_by, r.hard_copy_promise_made_at, r.hard_copy_promise_kind, r.hard_copy_collected_on,
         r.hard_copy_promiser_role, r.hard_copy_promiser_employee_id, r.hard_copy_promiser_user_id, r.hard_copy_promise_recorded_by
    FROM jsonb_populate_record(NULL::public.doc201_renewal_submissions, p_submission) r
  RETURNING id INTO v_id;

  INSERT INTO public.doc201_renewal_address
    (submission_id, address_check, proposed_street, proposed_barangay, proposed_city, proposed_province, address_on_file_hash)
  VALUES (v_id, v_check, v_street, v_brgy, v_city, v_prov, v_hash);

  RETURN jsonb_build_object('status', 'ok', 'submission_id', v_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) IS
  'Files a renewal submission and its address answer in ONE transaction (the upload side calls it for address documents; non-address documents keep the plain insert). p_submission carries the 13 columns the app inserts plus the 9 hard-copy promise columns (anything else, status included, is ignored); p_address = {address_check same|different, proposed_street / _barangay / _city / _province, address_on_file_hash, expected_street / _barangay / _city / _province, expected_detachment_id, expected_status (REQUIRED keys, null = blank: the address, detachment and status the app read and authorized on), scope_user_id (optional uuid: the supervisor the app scoped the caller to; when present the filing also re-checks doc201_employee_gate_for_user in_scope under a FOR SHARE lock on the detachment''s assignments and on the employee rows holding that login, and refuses when no holder row or no holder assignment row there is found)}. Locks the employee row FOR SHARE and refuses (P0001, nothing written) with the constant message doc201_filing_gate_changed when the detachment or status no longer equals the expected value (exact, null-safe) or scope_user_id is no longer in scope, else doc201_address_changed when the cleaned, null-safe address on file no longer equals the expected_* values. Validates blank / length / type itself (constant-message 22023 errors, never echoing input). A unique-index refusal (uq_drs_pending, uq_drs_file_path) or the promise CHECK propagates with its own SQLSTATE. Returns {status: ok, submission_id}. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) TO service_role;

-- The supervisor's gate row and the supervisor's scope in ONE statement (F4b review round 4). A supervisor surface used to read the guard's row (detachment,
-- address) and the supervisor's assignments in two requests, so a transfer plus an assignment landing between them could hand a supervisor an address
-- of a guard they never had scope over. One SELECT = one snapshot: in_scope is computed against the SAME e.detachment_id the row carries, and the address
-- columns are filled ONLY when in_scope (and p_with_address). Scope = the caller's own detachment_supervisors rows, alias-aware (employees.user_id or
-- employees.linked_user_ids), as lib/dtr-scope.ts getAccessibleDetachmentIds (the portal's gate): that lookup is .maybeSingle(), so a login held by TWO
-- employee rows has an empty scope, and so here (exactly one holder is required, then that holder's assignments count); profile / role gates stay
-- in the app. No row = no such guard.
CREATE OR REPLACE FUNCTION public.doc201_employee_gate_for_user(p_employee uuid, p_user uuid, p_with_address boolean)
RETURNS TABLE (id uuid, full_name text, detachment_id uuid, status text, in_scope boolean, street text, barangay text, city text, province text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT e.id, e.full_name::text, e.detachment_id, e.status::text, s.ok,
         CASE WHEN p_with_address AND s.ok THEN e.street::text END,
         CASE WHEN p_with_address AND s.ok THEN e.barangay::text END,
         CASE WHEN p_with_address AND s.ok THEN e.city::text END,
         CASE WHEN p_with_address AND s.ok THEN e.province::text END
    FROM public.employees e
   CROSS JOIN LATERAL (
     SELECT p_user IS NOT NULL AND e.detachment_id IS NOT NULL
        AND (SELECT count(*) FROM public.employees h WHERE h.user_id = p_user OR p_user = ANY (h.linked_user_ids)) = 1
        AND EXISTS (
       SELECT 1 FROM public.detachment_supervisors ds
         JOIN public.employees se ON se.id = ds.employee_id
        WHERE ds.detachment_id = e.detachment_id AND (se.user_id = p_user OR p_user = ANY (se.linked_user_ids))
     ) AS ok
   ) s
   WHERE e.id = p_employee
$$;

COMMENT ON FUNCTION public.doc201_employee_gate_for_user(uuid, uuid, boolean) IS
  'One guard''s gate row (id, full_name, detachment_id, status) plus in_scope = the user is held by exactly ONE employee row (user_id or linked_user_ids; a duplicate holder has no scope, like getAccessibleDetachmentIds) and that employee is assigned (detachment_supervisors) to THAT row''s detachment, computed in the same statement; street / barangay / city / province are returned only when p_with_address AND in_scope, else NULL. No row when the guard does not exist. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.doc201_employee_gate_for_user(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_employee_gate_for_user(uuid, uuid, boolean) TO service_role;

-- Postcondition: read the effect back
DO $verify$
DECLARE
  v_sig text := 'public.doc201_renewal_address_waiting_among(uuid[])';
BEGIN
  IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is executable by a session role', v_sig;
  END IF;
  IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is not executable by service_role', v_sig;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sig::regprocedure
              AND (p.prosecdef OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=public, pg_temp%'))) THEN
    RAISE EXCEPTION '% must be SECURITY INVOKER with a pinned search_path', v_sig;
  END IF;
  v_sig := 'public.doc201_file_renewal_with_address(jsonb, jsonb)';
  IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is executable by a session role', v_sig;
  END IF;
  IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is not executable by service_role', v_sig;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sig::regprocedure
              AND (p.prosecdef OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=public, pg_temp%')
                   OR p.prosrc NOT LIKE '%doc201_address_changed%')) THEN
    RAISE EXCEPTION '% must be SECURITY INVOKER, pinned, and carry the address compare-and-swap', v_sig;
  END IF;
  v_sig := 'public.doc201_employee_gate_for_user(uuid, uuid, boolean)';
  IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is executable by a session role', v_sig;
  END IF;
  IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION '% is not executable by service_role', v_sig;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sig::regprocedure
              AND (p.prosecdef OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=public, pg_temp%'))) THEN
    RAISE EXCEPTION '% must be SECURITY INVOKER with a pinned search_path', v_sig;
  END IF;
END
$verify$;
