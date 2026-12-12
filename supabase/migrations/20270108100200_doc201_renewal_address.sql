-- Address check on a 201 renewal (NBI / barangay / police clearance, LESP licence): F4a, the review side.
-- Spec: the Expiring-files address-check design (private archive). Inert at merge: nothing writes this table until the upload side ships (F4b).
--
-- WHAT IT ADDS
--   * public.doc201_renewal_address: one row per renewal submission that carries an address answer. The uploader says the new document shows
--     the address on file ('same') or a different one ('different', with the proposed street / barangay / city / province). It is a SIDE
--     table, born closed (RLS on, no policy, no session grant, service role only): it holds a home address, and a column revoke on
--     doc201_renewal_submissions (table-wide SELECT to authenticated) could not hide a new column. v_doc201_renewal_submissions is untouched.
--   * doc201_renewal_address_waiting(p_limit, p_offset): the ONE implementation of "this proposal may be decided now and has not been": the
--     address_check is 'different', no decision is stamped, and the submission is confirmed_by_import, or approved AND has a durable
--     employee_document_events row (an 'approved' status alone is also the provisional claim that revertClaimToPending can still undo).
--   * doc201_renewal_decide_address(...): the approver's decision ('applied' | 'kept_old') in ONE transaction. 'applied' writes the four
--     address columns of the employee with a compare-and-swap on what the reviewer saw, after a READ-ONLY check that the city is already
--     in the managed city list (the employees BEFORE trigger would otherwise insert a free-text city into option_list_values, which every
--     signed-in user can read), then stamps the decision with now(). Returns a status; nothing is raised for an expected outcome.
--   * doc201_file_renewal_with_address(p_submission, p_address): the submit insert and the address row in ONE transaction, with an EXPLICIT
--     column list so NOT NULL DEFAULT columns (status, submitted_at, created_at, updated_at) apply. No EXCEPTION block: a unique-index
--     refusal keeps its SQLSTATE 23505 for the caller's existing branch. First CALLED by the upload side (F4b).
--   All three are SECURITY INVOKER and service-role only (the employees column guards and the option-list triggers run for service_role).
--   Both writers validate blank / length / type THEMSELVES and raise CONSTANT messages, so a CHECK violation (whose error would echo the
--   failing row, address included) never fires on user input.
--
-- DEPLOY. Additive. Migration first, then the code: F4a's code reads this table on every approval (a missing table would block approvals),
-- so this file is applied before F4a's code is merged (the owner's go), and F4b only after the effect is verified. BACKOUT (F4b first, never
-- F4a alone once proposals exist): DROP FUNCTION the three functions, DROP TABLE public.doc201_renewal_address.

-- 1. Table ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.doc201_renewal_address (
  submission_id        uuid PRIMARY KEY REFERENCES public.doc201_renewal_submissions(id) ON DELETE CASCADE,
  address_check        text NOT NULL CHECK (address_check IN ('same', 'different')),
  proposed_street      text,
  proposed_barangay    text,
  proposed_city        text,
  proposed_province    text,
  -- hex sha256 of the normalised address on file AT UPLOAD (computed in the app; the address itself is not stored here for 'same')
  address_on_file_hash text NOT NULL CHECK (address_on_file_hash ~ '^[0-9a-f]{64}$'),
  address_decision     text CHECK (address_decision IN ('applied', 'kept_old')),
  address_decided_by   uuid REFERENCES auth.users(id),
  address_decided_at   timestamptz,
  CONSTRAINT dra_decision_all_or_none CHECK (num_nonnulls(address_decision, address_decided_by, address_decided_at) IN (0, 3)),
  CONSTRAINT dra_decision_needs_different CHECK (address_decision IS NULL OR address_check = 'different'),
  CONSTRAINT dra_same_has_no_proposal CHECK (address_check <> 'same'
    OR num_nonnulls(proposed_street, proposed_barangay, proposed_city, proposed_province) = 0),
  CONSTRAINT dra_different_needs_city CHECK (address_check <> 'different'
    OR (proposed_city IS NOT NULL AND btrim(regexp_replace(proposed_city, '[[:space:]]+', ' ', 'g')) <> '')),
  CONSTRAINT dra_street_len CHECK (char_length(proposed_street) <= 200),
  CONSTRAINT dra_other_len CHECK (char_length(proposed_barangay) <= 100 AND char_length(proposed_city) <= 100
    AND char_length(proposed_province) <= 100)
);

-- The "waiting" list reads only undecided proposals.
CREATE INDEX IF NOT EXISTS dra_undecided_idx
  ON public.doc201_renewal_address (submission_id)
  WHERE address_check = 'different' AND address_decision IS NULL;

ALTER TABLE public.doc201_renewal_address ENABLE ROW LEVEL SECURITY;
-- No policy on purpose: no session role may read or write it. Every access is the service-role client or the three service-role functions below.
-- table-grant-ok: doc201_renewal_address — service-role only (holds a home address); session roles have no policy and no grant.
REVOKE ALL ON TABLE public.doc201_renewal_address FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.doc201_renewal_address TO service_role;

COMMENT ON TABLE public.doc201_renewal_address IS
  'The address answer filed with a renewal (NBI, barangay, police clearance, LESP licence): same as on file, or a proposed different address awaiting the approver''s decision. Holds a home address: closed to every session role (RLS, no policy, no grant); service role and the doc201_renewal_* address functions only. Not in any publication.';

-- 2. The single "may be decided and has not been" rule ----------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_address_waiting(p_limit int DEFAULT NULL, p_offset int DEFAULT 0)
RETURNS TABLE (submission_id uuid, total_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT a.submission_id, count(*) OVER () AS total_count
    FROM public.doc201_renewal_address a
    JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
   WHERE a.address_check = 'different'
     AND a.address_decision IS NULL
     AND (s.status = 'confirmed_by_import'
          OR (s.status = 'approved'
              AND EXISTS (SELECT 1 FROM public.employee_document_events e WHERE e.submission_id = a.submission_id)))
   ORDER BY s.decided_at DESC NULLS LAST, a.submission_id
   LIMIT p_limit OFFSET COALESCE(p_offset, 0)
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_waiting(int, int) IS
  'Submission ids whose proposed address (address_check = different) can be decided now and has no decision: status confirmed_by_import, or approved with a durable employee_document_events row. The one implementation of the rule; doc201_renewal_decide_address, the Decided list, its count and the Decide button use it. Ordered decided_at DESC NULLS LAST, then id (deterministic, so pages never overlap); total_count = every waiting row before limit / offset (count(*) OVER ()), so one call gives a page and the total (an offset past the end returns no rows, hence no total). NULL limit = all. Service role only.';

-- 3. The approver's decision ------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_decide_address(
  p_submission        uuid,
  p_actor             uuid,
  p_decision          text,
  p_street            text,
  p_barangay          text,
  p_city              text,
  p_province          text,
  p_expected_street   text,
  p_expected_barangay text,
  p_expected_city     text,
  p_expected_province text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_a      record;
  v_saved  record;
  v_street text;
  v_brgy   text;
  v_city   text;
  v_prov   text;
  v_key    text;
  v_canon  text;
BEGIN
  -- Input validation FIRST and by this function, with constant messages: a CHECK violation would echo the failing row (the address).
  IF p_submission IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('applied', 'kept_old') THEN
    RAISE EXCEPTION 'doc201_address_bad_decision' USING ERRCODE = '22023';
  END IF;
  IF p_decision = 'applied' THEN
    v_street := NULLIF(public._option_clean_text(p_street), '');
    v_brgy   := NULLIF(public._option_clean_text(p_barangay), '');
    v_city   := NULLIF(public._option_clean_text(p_city), '');
    v_prov   := NULLIF(public._option_clean_text(p_province), '');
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

  -- Lock order: the address row first (nothing else locks it but the submit insert and this function), then the shared option-list lock,
  -- then the employee row (the employees statement trigger takes the same shared lock before row locks). No submission / record locks.
  SELECT a.address_check, a.address_decision, s.employee_id INTO v_a
    FROM public.doc201_renewal_address a
    JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
   WHERE a.submission_id = p_submission
     FOR UPDATE OF a;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'no_address_row');
  END IF;
  IF v_a.address_check <> 'different' THEN
    RETURN jsonb_build_object('status', 'nothing_to_decide');
  END IF;
  IF v_a.address_decision IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', CASE WHEN v_a.address_decision = p_decision THEN 'already_decided' ELSE 'already_decided_other' END,
      'decision', v_a.address_decision);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.doc201_renewal_address_waiting() w WHERE w.submission_id = p_submission) THEN
    RETURN jsonb_build_object('status', 'not_decidable');
  END IF;

  IF p_decision = 'applied' THEN
    -- Taken BEFORE the city check, like the employees statement trigger, so a rename / delete of a city cannot land between the check and the
    -- trigger's resolver.
    PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
    -- READ-ONLY city check, the same cleaning and matching as _option_list_resolve (label, then alias) but never an INSERT.
    v_key := lower(v_city);
    SELECT v.label INTO v_canon FROM public.option_list_values v WHERE v.list_key = 'city' AND lower(v.label) = v_key;
    IF NOT FOUND THEN
      SELECT o.label INTO v_canon FROM public.option_list_aliases al JOIN public.option_list_values o ON o.id = al.option_id
       WHERE al.list_key = 'city' AND al.alias_norm = v_key;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'city_not_listed');
      END IF;
    END IF;
    -- The label that gets WRITTEN (an alias resolves to a label up to 300 characters that may hold control characters) must pass the same rules
    -- as the submitted city. A constant answer, nothing written, the decision unstamped, no text echoed.
    IF v_canon ~ '[\x01-\x1f\x7f-\x9f]' OR char_length(v_canon) > 100 THEN
      RETURN jsonb_build_object('status', 'city_not_listed');
    END IF;

    -- The ONE conditional write: only if the employee still holds what the reviewer saw. Compared CLEANED to cleaned (whitespace collapsed, blank =
    -- NULL, the same form the app's loader returns), so a stored '' or double space never makes a row undecidable; a real change still misses.
    -- The home pin (latitude / longitude / precision / time) is cleared in the same statement when the street, barangay or city really changes, as
    -- HR's own save forces a re-geocode: the Fit distance must never keep using the previous home. The province is not part of the geocode query.
    UPDATE public.employees e
       SET street = v_street, barangay = v_brgy, city = v_canon, province = v_prov,
           latitude          = CASE WHEN (NULLIF(public._option_clean_text(e.street), '') IS DISTINCT FROM v_street OR NULLIF(public._option_clean_text(e.barangay), '') IS DISTINCT FROM v_brgy OR NULLIF(public._option_clean_text(e.city), '') IS DISTINCT FROM v_canon) THEN NULL ELSE e.latitude END,
           longitude         = CASE WHEN (NULLIF(public._option_clean_text(e.street), '') IS DISTINCT FROM v_street OR NULLIF(public._option_clean_text(e.barangay), '') IS DISTINCT FROM v_brgy OR NULLIF(public._option_clean_text(e.city), '') IS DISTINCT FROM v_canon) THEN NULL ELSE e.longitude END,
           geocode_precision = CASE WHEN (NULLIF(public._option_clean_text(e.street), '') IS DISTINCT FROM v_street OR NULLIF(public._option_clean_text(e.barangay), '') IS DISTINCT FROM v_brgy OR NULLIF(public._option_clean_text(e.city), '') IS DISTINCT FROM v_canon) THEN NULL ELSE e.geocode_precision END,
           geocoded_at       = CASE WHEN (NULLIF(public._option_clean_text(e.street), '') IS DISTINCT FROM v_street OR NULLIF(public._option_clean_text(e.barangay), '') IS DISTINCT FROM v_brgy OR NULLIF(public._option_clean_text(e.city), '') IS DISTINCT FROM v_canon) THEN NULL ELSE e.geocoded_at END
     WHERE e.id = v_a.employee_id
       AND NULLIF(public._option_clean_text(e.street), '')   IS NOT DISTINCT FROM NULLIF(public._option_clean_text(p_expected_street), '')
       AND NULLIF(public._option_clean_text(e.barangay), '') IS NOT DISTINCT FROM NULLIF(public._option_clean_text(p_expected_barangay), '')
       AND NULLIF(public._option_clean_text(e.city), '')     IS NOT DISTINCT FROM NULLIF(public._option_clean_text(p_expected_city), '')
       AND NULLIF(public._option_clean_text(e.province), '') IS NOT DISTINCT FROM NULLIF(public._option_clean_text(p_expected_province), '')
    RETURNING e.street, e.barangay, e.city, e.province INTO v_saved;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 'changed');
    END IF;
  END IF;

  UPDATE public.doc201_renewal_address
     SET address_decision = p_decision, address_decided_by = p_actor, address_decided_at = now()
   WHERE submission_id = p_submission;

  IF p_decision = 'applied' THEN
    RETURN jsonb_build_object('status', 'applied', 'employee_id', v_a.employee_id,
      'saved', jsonb_build_object('street', v_saved.street, 'barangay', v_saved.barangay, 'city', v_saved.city, 'province', v_saved.province));
  END IF;
  RETURN jsonb_build_object('status', 'kept_old', 'employee_id', v_a.employee_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text) IS
  'The approver''s address decision for a renewal proposal, in ONE transaction. p_decision applied | kept_old (anything else, a NULL actor, a blank / over-long / missing city for applied: constant-message errors 22023, never a CHECK that would echo the address). Returns {status}: no_address_row, nothing_to_decide (address_check same), already_decided / already_decided_other (+ decision; nothing written), not_decidable (not in doc201_renewal_address_waiting()), city_not_listed (applied: the city is not an option-list label or alias, or the label it resolves to is over 100 characters or holds a control character; nothing inserted), changed (applied: the employee''s street / barangay / city / province no longer equal p_expected_*; decision NOT stamped), applied (+ employee_id + the saved canonical address), kept_old. Stamps decision / actor / now(). Lock order: address row, shared option_list advisory lock, employee row. SECURITY INVOKER, service role only.';

-- 4. Submit: parent row + address row in one transaction --------------------------------------------------------------------------------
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
BEGIN
  IF jsonb_typeof(p_submission) IS DISTINCT FROM 'object' OR jsonb_typeof(p_address) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_submission -> 'id') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'doc201_address_bad_payload' USING ERRCODE = '22023';
  END IF;
  -- every address value is a JSON string or null (a number / object / array is refused before it can be cast)
  FOREACH v_key IN ARRAY ARRAY['address_check', 'proposed_street', 'proposed_barangay', 'proposed_city', 'proposed_province', 'address_on_file_hash'] LOOP
    IF jsonb_typeof(p_address -> v_key) IS NOT NULL AND jsonb_typeof(p_address -> v_key) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
    END IF;
  END LOOP;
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
  'Files a renewal submission and its address answer in ONE transaction (the upload side calls it for address documents; non-address documents keep the plain insert). p_submission carries the 13 columns the app inserts plus the 9 hard-copy promise columns (anything else, status included, is ignored); p_address = {address_check same|different, proposed_street / _barangay / _city / _province, address_on_file_hash}. Validates blank / length / type itself (constant-message 22023 errors, never echoing input). A unique-index refusal (uq_drs_pending, uq_drs_file_path) or the promise CHECK propagates with its own SQLSTATE. Returns {status: ok, submission_id}. SECURITY INVOKER, service role only.';

-- 5. Privileges: service role only on all three; restated, not assumed -----------------------------------------------------------------
REVOKE ALL ON FUNCTION public.doc201_renewal_address_waiting(int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_waiting(int, int) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_file_renewal_with_address(jsonb, jsonb) TO service_role;

-- 6. Postcondition: read the effect back --------------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_rel   regclass := 'public.doc201_renewal_address'::regclass;
  v_owner oid;
  v_svc   oid := (SELECT oid FROM pg_roles WHERE rolname = 'service_role');
  v_sig   text;
  v_priv  text;
BEGIN
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = v_rel) THEN
    RAISE EXCEPTION 'doc201_renewal_address: row level security is off';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_rel) THEN
    RAISE EXCEPTION 'doc201_renewal_address: a policy exists (the table must admit no session role)';
  END IF;
  SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = v_rel;
  -- table privileges: only the owner and service_role may appear (PUBLIC = grantee 0 included)
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
              WHERE c.oid = v_rel AND a.grantee NOT IN (v_owner, v_svc)) THEN
    RAISE EXCEPTION 'doc201_renewal_address: a table privilege is granted to a role other than the owner and service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
              WHERE t.attrelid = v_rel AND t.attacl IS NOT NULL AND a.grantee NOT IN (v_owner, v_svc)) THEN
    RAISE EXCEPTION 'doc201_renewal_address: a column privilege is granted to a role other than the owner and service_role';
  END IF;
  -- one privilege at a time: a comma list is true when ANY one is held, so a partial grant would pass
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT has_table_privilege('service_role', v_rel, v_priv) THEN
      RAISE EXCEPTION 'doc201_renewal_address: service_role lost its table privileges (%)', v_priv;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE schemaname = 'public' AND tablename = 'doc201_renewal_address') THEN
    RAISE EXCEPTION 'doc201_renewal_address: the table is in a publication';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY[
    'public.doc201_renewal_address_waiting(int, int)',
    'public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text)',
    'public.doc201_file_renewal_with_address(jsonb, jsonb)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION '% is executable by a session role', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION '% is not executable by service_role', v_sig;
    END IF;
  END LOOP;
  -- the decide / file functions run as service_role and call the shared option-list cleaner
  IF NOT has_function_privilege('service_role', 'public._option_clean_text(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute public._option_clean_text(text)';
  END IF;
END
$verify$;
