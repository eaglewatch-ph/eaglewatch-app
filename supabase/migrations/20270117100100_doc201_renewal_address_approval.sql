-- replay-ok: the only NOT FOUND assertion is the postcondition for the trigger this same file creates, so it holds on every replay (from zero and on production).
-- Approver address check on a 201 renewal (NBI / barangay / police clearance, LESP licence): F5, the database side (PR 1 of 2).
-- Spec: the F5 approver-address-check design and plan (private archive). INERT at merge: nothing calls these functions until the app side (PR 2)
-- ships, so no approval row exists, the publish trigger publishes nothing, and doc201_renewal_address_waiting() returns the same rows as before.
--
-- WHAT IT ADDS
--   * schema doc201_private (NOT in supabase/config.toml `schemas`, so PostgREST cannot reach it): the internal helpers. USAGE for service_role only.
--   * public.doc201_renewal_address_approval (T1): ONE row per submission, the approver's check (matches | corrected), who / when / bulk, and for a
--     correction the on-file address the approver saw (old_*) and the address typed (new_*). A row is PRIVATE (published_at NULL) while its claim is in
--     flight and is PUBLISHED, with its one audit row, when the winning doc201_apply_renewal commits (AFTER UPDATE OF applied_claim_id trigger), or at
--     insert for the recovery and the already-current close, whose own transaction is the whole approval. Closed to every session role (RLS, no policy).
--   * public.doc201_renewal_attempt_cancel (T2): tombstones of claim ids that may never claim (no PII). The revert leaves one whenever the attempt did not
--     apply, so a delayed or redelivered claim of a reverted attempt is refused.
--   * doc201_renewal_claim_approve_checked (#4), _recover_approved_checked (#5), doc201_close_already_current_checked (#6): winning the transition and
--     recording the check are ONE transaction. doc201_renewal_revert_claim_checked (#7) undoes a claim AND its private row and tombstones the attempt.
--     doc201_renewal_decide_correction (#8) saves a corrected address after the approval, by the rules of doc201_renewal_decide_address.
--     _address_approval_owned (#9) / _labels (#10) / _recovery (#11) read the published, still-valid rows; doc201_renewal_address_waiting (#12) gets
--     a second source (undecided corrections), so the ONE waiting rule covers both.
--   Every function is SECURITY INVOKER (no DEFINER anywhere here) with a pinned search_path; the ones that lock or write also pin lock_timeout 10s and
--   statement_timeout 30s. EXECUTE: service_role only.
--
-- LOCK ORDER (takes K only through the existing closer (#6); the employee row FOR SHARE in recovery, the close and the publish, FOR NO KEY UPDATE only in
--   decide (#8); never a FOR UPDATE; canonical order
--   K -> employees KEY SHARE -> records -> employees (licence) -> doc201_renewal_submissions -> hard-copy advisory, then T1 / T2 after the submission):
--   #4 claim      employees KEY SHARE -> submission FOR NO KEY UPDATE -> tombstone read (its OWN later statement: a fresh READ COMMITTED snapshot) -> claim
--                 UPDATE -> plain reads -> T1 stale-private DELETE + INSERT.  No K, no record lock.
--   #5 recovery   employees FOR SHARE (up front: it publishes at insert, so its address read waits for an uncommitted HR edit) -> submission FOR NO KEY
--                 UPDATE -> events read -> guarded UPDATE -> T1 INSERT (published) -> audit_log INSERT.
--   #6 close      NOTHING before the existing closer (K -> employee KEY SHARE -> record -> licence employee FOR SHARE -> submission ...); only after it
--                 returns ok: employees FOR SHARE (the same edge as the publish below: submission -> employee FOR SHARE) -> address read -> T1 INSERT
--                 (published) -> audit_log INSERT. A refusal raises and rolls the close back.
--   #7 revert     submission FOR NO KEY UPDATE -> (applied or a published row of this attempt: stop) -> T1 DELETE (this attempt) -> T2 INSERT.  No K, no employee or record lock.
--   publish (inside doc201_apply_renewal): apply's own order (record -> employee -> submission UPDATE, which fires the trigger) -> T1 UPDATE ->
--                 employees row FOR SHARE (on EVERY address document, not only the licence: HR's uncommitted address UPDATE holds the row, so the
--                 FOR SHARE waits for it and the read after it sees the COMMITTED address; HR's next update waits for this transaction to commit, so
--                 "the address matched" cannot be overtaken by a later edit before the publish commits) -> address fingerprint read -> audit_log
--                 INSERT -> hard-copy advisory. A changed address raises doc201_address_changed_before_apply: apply rolls back, the claim stays
--                 private and revertible, nothing is published or audited. (The claim's own address read stays a plain read: an approver's check
--                 is "the address I saw", and the publish is what proves it still holds at the instant the approval commits.)
--                 THE NEW EDGE: submission (already updated by apply, the trigger runs inside that UPDATE) -> employees FOR SHARE. FOR SHARE conflicts
--                 only with FOR NO KEY UPDATE / FOR UPDATE, so against the sequences above:
--                   * the closer (K -> employee KEY SHARE -> record -> licence employee FOR SHARE -> submission), the claim (employee KEY SHARE ->
--                     submission) and the recovery (employee FOR SHARE -> submission): they hold at most KEY SHARE or FOR SHARE on the employee, which
--                     never conflicts with FOR SHARE; no wait. (But FOR SHARE, unlike KEY SHARE, DOES conflict with an apply's employee UPDATE: see the
--                     recovery residual below.)
--                   * decide (employees KEY SHARE -> published T1 row -> employees FOR NO KEY UPDATE): it conflicts and waits for this publish, but
--                     publish runs only for a PRIVATE row and decide locks only a PUBLISHED one (one T1 row per submission), so decide holds
--                     nothing publish waits for.
--                   * HR's address UPDATE (employee FOR NO KEY UPDATE, then it commits; it takes no submission or T1 lock): the edge's whole purpose;
--                     publish waits behind it, it waits for nothing of ours.
--                   * the licence CAS and licence write of ANOTHER apply of the same employee (employee FOR NO KEY UPDATE -> ITS OWN submission): a
--                     different submission row, so it waits for this publish or the reverse, never both.
--                   * the import's licence write (employees FOR NO KEY UPDATE -> submission) and HR's employee delete (employee FOR UPDATE ->
--                     cascade into submission) take the employee BEFORE a submission this apply holds, the inverse of this edge. Two transactions
--                     can deadlock only when the import confirms THIS submission or the delete cascades into it while its apply is in flight; the
--                     delete case already existed through the apply's event INSERT (employee KEY SHARE after the submission UPDATE). Postgres
--                     detects it (40P01) and aborts ONE side: an aborted apply publishes nothing and leaves the claim private and revertible, an
--                     aborted import / delete shows its fixed retry text (the "accepted residual" of 20270105100000). Arm j proves the wait.
--                   * RESIDUAL, recovery vs a licence apply WITHOUT prev_license: such an apply updates the submission (claim consume) BEFORE its
--                     employee UPDATE (it takes its early employee FOR NO KEY UPDATE only when prev_license is a JSON object), while the recovery now
--                     holds the employee FOR SHARE and waits for that submission; the apply's employee UPDATE conflicts with FOR SHARE (it did not with
--                     the old KEY SHARE) and waits for the recovery: a cycle, Postgres aborts ONE side (40P01). The only caller
--                     (app/dashboard/admin/deployment/expiring-files/renewals/actions.ts) always sends prev_license for a licence, so it takes the employee
--                     first and the edge is unreachable from the app; an aborted recovery changes nothing and is retried, an aborted apply leaves the claim
--                     private and revertible.
--   #8 decide     employees KEY SHARE (first, so an employee delete never cascades into a check row Decide holds) -> T1 row FOR UPDATE (PUBLISHED rows
--                 only: a provisional row is never locked, so apply's publish never waits behind Decide while Decide waits for the employee) ->
--                 shared option_list advisory -> employees FOR NO KEY UPDATE -> employees UPDATE.
--
-- DEPLOY. Additive. Applies automatically after the owner's "merge" of this PR. Until PR 2 ships nothing calls it; address-document approvals still
-- take today's path. The trigger fires on EVERY doc201_apply_renewal from now on and does nothing when no T1 row carries that claim id (proved by
-- supabase/tests/doc201_renewal_address_approval.test.sql). BACKOUT while unused (zero T1 rows, PR 2 not deployed): DROP TRIGGER
-- doc201_renewal_address_check_publish; DROP FUNCTION the twelve new functions; restore doc201_renewal_address_waiting from 20270108100200; DROP TABLE
-- T1 and T2; DROP SCHEMA doc201_private. After real checks exist NEVER drop them and never restore an unchecked approve path (see the plan, Backout).
--
-- STUCK CLAIM RUNBOOK. A claim that stays approved with nothing applied is repaired by calling doc201_renewal_revert_claim_checked(<submission>,
-- <claim id>), never by a hand UPDATE: it deletes that attempt's private row (a typed address included) and tombstones the attempt.

-- 1. Schema ------------------------------------------------------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS doc201_private;
REVOKE ALL ON SCHEMA doc201_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA doc201_private TO service_role;
COMMENT ON SCHEMA doc201_private IS
  'Internal helpers of the approver address check (doc201_renewal_address_approval). Not an API schema: not in supabase/config.toml schemas, USAGE for service_role only.';

-- 2. Tables ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.doc201_renewal_address_approval (
  submission_id        uuid PRIMARY KEY REFERENCES public.doc201_renewal_submissions(id) ON DELETE CASCADE,
  approver_check       text NOT NULL CHECK (approver_check IN ('matches', 'corrected')),
  transition           text NOT NULL CHECK (transition IN ('claim', 'recover', 'close')),
  checked_by           uuid NOT NULL REFERENCES auth.users(id),
  checked_at           timestamptz NOT NULL,
  published_at         timestamptz,
  via_bulk             boolean NOT NULL,
  attempt_id           uuid NOT NULL,
  -- sha256 of (submission, attempt, the cleaned on-file address the approver compared against). A match stores no address, so this is what publish
  -- re-checks against the employee row (a claim) and what every replay predicate compares to tell expected address A from B (claim, recovery, close)
  address_fingerprint  text,
  -- a CLOSE only: the two hard-copy dates the close was called with (the closer passes both to doc201_carry_on_close, where a difference flags the paper).
  -- The close's replay predicate compares them, so a retry with another date pair is already_decided, as the claim's is for its expiry. NULL for claim / recover.
  close_effective_expiry date,
  close_current_expiry   date,
  -- the on-file address the approver saw (cleaned): UNBOUNDED, an old value may exceed today's limits
  old_street           text,
  old_barangay         text,
  old_city             text,
  old_province         text,
  -- the address typed (bounded like a proposal: street 200, the rest 100)
  new_street           text,
  new_barangay         text,
  new_city             text,
  new_province         text,
  -- the decision on a correction (apply or keep the old address)
  address_decision     text CHECK (address_decision IN ('applied', 'kept_old')),
  address_decided_by   uuid REFERENCES auth.users(id),
  address_decided_at   timestamptz,
  address_decision_op  uuid,
  -- the decided pair: the address replaced and the address saved
  from_street          text,
  from_barangay        text,
  from_city            text,
  from_province        text,
  to_street            text,
  to_barangay          text,
  to_city              text,
  to_province          text,
  CONSTRAINT dra_appr_matches_no_address CHECK (approver_check <> 'matches'
    OR (num_nonnulls(old_street, old_barangay, old_city, old_province, new_street, new_barangay, new_city, new_province) = 0
        AND address_decision IS NULL)),
  CONSTRAINT dra_appr_corrected_needs_city CHECK (approver_check <> 'corrected'
    OR (new_city IS NOT NULL AND btrim(regexp_replace(new_city, '[[:space:]]+', ' ', 'g')) <> '' AND NOT via_bulk)),
  CONSTRAINT dra_appr_decision_all_or_none CHECK (num_nonnulls(address_decision, address_decided_by, address_decided_at, address_decision_op) IN (0, 4)),
  CONSTRAINT dra_appr_decision_needs_published CHECK (address_decision IS NULL OR published_at IS NOT NULL),
  CONSTRAINT dra_appr_final_transitions_published CHECK (transition = 'claim' OR published_at IS NOT NULL),
  CONSTRAINT dra_appr_pair_only_applied CHECK (address_decision IS NOT DISTINCT FROM 'applied'
    OR num_nonnulls(from_street, from_barangay, from_city, from_province, to_street, to_barangay, to_city, to_province) = 0),
  CONSTRAINT dra_appr_street_len CHECK (char_length(new_street) <= 200 AND char_length(to_street) <= 200),
  CONSTRAINT dra_appr_other_len CHECK (char_length(new_barangay) <= 100 AND char_length(new_city) <= 100 AND char_length(new_province) <= 100
    AND char_length(to_barangay) <= 100 AND char_length(to_city) <= 100 AND char_length(to_province) <= 100)
);

-- the waiting list reads only published, undecided corrections
CREATE INDEX IF NOT EXISTS dra_appr_undecided_idx
  ON public.doc201_renewal_address_approval (submission_id)
  WHERE approver_check = 'corrected' AND address_decision IS NULL AND published_at IS NOT NULL;

ALTER TABLE public.doc201_renewal_address_approval ENABLE ROW LEVEL SECURITY;
-- No policy on purpose: no session role may read or write it. Every access is the service-role client or the service-role functions below.
-- table-grant-ok: doc201_renewal_address_approval — service-role only (holds a home address); session roles have no policy and no grant.
REVOKE ALL ON TABLE public.doc201_renewal_address_approval FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.doc201_renewal_address_approval TO service_role;

COMMENT ON TABLE public.doc201_renewal_address_approval IS
  'The approver''s address check on a renewal of an address document (matches, or corrected with the address typed), one row per submission. Private (published_at NULL) until the winning doc201_apply_renewal commits; published rows whose submission decided_by / decided_at equal checked_by / checked_at are "owned" (doc201_renewal_address_approval_owned). Holds a home address: closed to every session role (RLS, no policy, no grant); service role and the doc201_renewal_* functions only. Not in any publication.';

CREATE TABLE IF NOT EXISTS public.doc201_renewal_attempt_cancel (
  attempt_id    uuid PRIMARY KEY,
  submission_id uuid NOT NULL REFERENCES public.doc201_renewal_submissions(id) ON DELETE CASCADE,
  cancelled_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.doc201_renewal_attempt_cancel ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: doc201_renewal_attempt_cancel — service-role only (no personal data, but no session role has a reason to touch it); no policy, no grant.
REVOKE ALL ON TABLE public.doc201_renewal_attempt_cancel FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.doc201_renewal_attempt_cancel TO service_role;

COMMENT ON TABLE public.doc201_renewal_attempt_cancel IS
  'Tombstones of claim attempts that may never claim: doc201_renewal_revert_claim_checked writes one whenever the attempt did not apply, so a delayed or redelivered claim of that attempt answers cancelled. Never pruned (one tiny row per reverted attempt, no personal data). Service role only.';

-- 3. Validation (#1) ---------------------------------------------------------------------------------------------------------------------
-- Pure. Every refusal is a CONSTANT message with SQLSTATE 22023 and no DETAIL / HINT: a CHECK violation would echo the failing row (an address).
CREATE OR REPLACE FUNCTION doc201_private.address_check_validate(p_check jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key     text;
  v_kind    text;
  v_exp     jsonb := '{}'::jsonb;
  v_typ     jsonb := '{}'::jsonb;
  v_val     text;
  v_bulk    boolean;
BEGIN
  IF jsonb_typeof(p_check) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_check -> 'check') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  v_kind := p_check ->> 'check';
  IF v_kind NOT IN ('matches', 'corrected') THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  -- via_bulk: required, a JSON boolean (the string "true" is a type error, not a truthy value)
  IF NOT (p_check ? 'via_bulk') THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_check -> 'via_bulk') <> 'boolean' THEN
    RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
  END IF;
  v_bulk := (p_check ->> 'via_bulk')::boolean;
  -- the on-file address the approver saw: every key present, a string or null
  FOREACH v_key IN ARRAY ARRAY['street', 'barangay', 'city', 'province'] LOOP
    IF NOT (p_check ? ('expected_' || v_key)) THEN
      RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(p_check -> ('expected_' || v_key)) NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
    END IF;
    v_exp := v_exp || jsonb_build_object(v_key, NULLIF(public._option_clean_text(p_check ->> ('expected_' || v_key)), ''));
  END LOOP;

  IF v_kind = 'matches' THEN
    -- typed keys on a "matches" are refused when they carry text (a null / absent key is the plain "nothing typed")
    FOREACH v_key IN ARRAY ARRAY['street', 'barangay', 'city', 'province'] LOOP
      IF p_check ? v_key AND jsonb_typeof(p_check -> v_key) NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
      END IF;
      IF NULLIF(public._option_clean_text(p_check ->> v_key), '') IS NOT NULL THEN
        RAISE EXCEPTION 'doc201_address_unexpected_typed' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  ELSE
    IF v_bulk THEN
      RAISE EXCEPTION 'doc201_address_bulk_corrected' USING ERRCODE = '22023';
    END IF;
    FOREACH v_key IN ARRAY ARRAY['street', 'barangay', 'city', 'province'] LOOP
      IF NOT (p_check ? v_key) THEN
        RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
      END IF;
      IF jsonb_typeof(p_check -> v_key) NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'doc201_address_bad_type' USING ERRCODE = '22023';
      END IF;
      v_val := NULLIF(public._option_clean_text(p_check ->> v_key), '');
      IF v_val ~ '[\x01-\x1f\x7f-\x9f]' THEN
        RAISE EXCEPTION 'doc201_address_bad_chars' USING ERRCODE = '22023';
      END IF;
      v_typ := v_typ || jsonb_build_object(v_key, v_val);
    END LOOP;
    IF v_typ ->> 'city' IS NULL THEN
      RAISE EXCEPTION 'doc201_address_city_required' USING ERRCODE = '22023';
    END IF;
    IF char_length(v_typ ->> 'street') > 200 OR char_length(v_typ ->> 'barangay') > 100
       OR char_length(v_typ ->> 'city') > 100 OR char_length(v_typ ->> 'province') > 100 THEN
      RAISE EXCEPTION 'doc201_address_too_long' USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'check', v_kind, 'via_bulk', v_bulk, 'expected', v_exp, 'typed', v_typ,
    -- the exact columns the row stores: a "matches" stores no address at all (the on-file baseline is only compared)
    'image', jsonb_build_object(
      'approver_check', v_kind, 'via_bulk', v_bulk,
      'old_street', CASE WHEN v_kind = 'corrected' THEN v_exp -> 'street' END,
      'old_barangay', CASE WHEN v_kind = 'corrected' THEN v_exp -> 'barangay' END,
      'old_city', CASE WHEN v_kind = 'corrected' THEN v_exp -> 'city' END,
      'old_province', CASE WHEN v_kind = 'corrected' THEN v_exp -> 'province' END,
      'new_street', CASE WHEN v_kind = 'corrected' THEN v_typ -> 'street' END,
      'new_barangay', CASE WHEN v_kind = 'corrected' THEN v_typ -> 'barangay' END,
      'new_city', CASE WHEN v_kind = 'corrected' THEN v_typ -> 'city' END,
      'new_province', CASE WHEN v_kind = 'corrected' THEN v_typ -> 'province' END));
END;
$$;

COMMENT ON FUNCTION doc201_private.address_check_validate(jsonb) IS
  'Pure validation of the approver''s check object {check matches|corrected, via_bulk (a JSON boolean), expected_street / _barangay / _city / _province (each present; string or null), and for corrected street / barangay / city / province (each present; string or null)}. Refuses with CONSTANT messages, SQLSTATE 22023, no DETAIL / HINT (a CHECK violation would echo the address): doc201_address_bad_check, _bad_type, _unexpected_typed, _bulk_corrected, _city_required, _bad_chars, _too_long. Returns the cleaned {check, via_bulk, expected, typed, image}; image is exactly the columns the row stores (a matches stores no address). Service role only.';

-- 4. Store (#2): the plain INSERT of the check row (+ its audit when published) -----------------------------------------------------------
CREATE OR REPLACE FUNCTION doc201_private.address_check_store(
  p_submission uuid, p_actor uuid, p_attempt uuid, p_transition text, p_norm jsonb, p_publish boolean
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
  v_employee uuid;
  v_cur      record;
  v_exp      jsonb := p_norm -> 'expected';
  v_typ      jsonb := p_norm -> 'typed';
  v_have     boolean;
  v_row      public.doc201_renewal_address_approval%ROWTYPE;
  v_key      text;
  v_roles    text[];
  v_email    text;
  v_role     text;
BEGIN
  IF p_submission IS NULL OR p_actor IS NULL OR p_attempt IS NULL OR p_norm IS NULL OR p_publish IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  IF p_transition IS NULL OR p_transition NOT IN ('claim', 'recover', 'close') THEN
    RAISE EXCEPTION 'doc201_address_bad_check' USING ERRCODE = '22023';
  END IF;
  SELECT s.employee_id, dt.key INTO v_employee, v_key
    FROM public.doc201_renewal_submissions s LEFT JOIN public.document_types dt ON dt.id = s.document_type_id WHERE s.id = p_submission;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'no_submission';
  END IF;
  -- (0) only an address document carries the check (a correction on any other type must never reach the employee's address). The twin of
  -- ADDRESS_DOC_KEYS in lib/doc201/renewal-address.ts: keep the two in sync (the licence upload key lesc is stored as document type security_license);
  -- doc201_renewal_address_approval_owned repeats the list.
  IF v_key IS NULL OR v_key NOT IN ('nbi_clearance', 'barangay_clearance', 'police_clearance', 'security_license') THEN
    RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'not_address_document';
  END IF;

  -- (1) a submission whose upload proposed a different address is the F4 flow, never an approver check
  IF EXISTS (SELECT 1 FROM public.doc201_renewal_address a WHERE a.submission_id = p_submission AND a.address_check = 'different') THEN
    RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'has_proposal';
  END IF;

  -- (2) the on-file address (cleaned) must still be the one the approver saw. A claim reads it plain (an approver's check is "the address I saw"; its
  -- publish is the proof at commit, see address_check_publish). A row published AT INSERT (recovery, close) has no later publish, so this read is its
  -- only address check: the employee row is locked FOR SHARE first (an HR address UPDATE still uncommitted holds the row, so this waits for it and the
  -- read after it sees the COMMITTED address; a later HR edit waits until this transaction commits). Recovery already holds it (it takes it up front);
  -- the close takes it here, after the closer's submission lock: the same edge as the publish ("THE NEW EDGE" in the migration header).
  IF p_publish THEN
    PERFORM 1 FROM public.employees e WHERE e.id = v_employee FOR SHARE;
  END IF;
  SELECT NULLIF(public._option_clean_text(e.street), '') AS street, NULLIF(public._option_clean_text(e.barangay), '') AS barangay,
         NULLIF(public._option_clean_text(e.city), '') AS city, NULLIF(public._option_clean_text(e.province), '') AS province
    INTO v_cur FROM public.employees e WHERE e.id = v_employee;
  IF NOT FOUND
     OR v_cur.street   IS DISTINCT FROM (v_exp ->> 'street')
     OR v_cur.barangay IS DISTINCT FROM (v_exp ->> 'barangay')
     OR v_cur.city     IS DISTINCT FROM (v_exp ->> 'city')
     OR v_cur.province IS DISTINCT FROM (v_exp ->> 'province') THEN
    RAISE EXCEPTION 'doc201_address_changed' USING ERRCODE = 'P0001';
  END IF;

  -- (3) "matches" needs something on file; a correction must differ from what is on file (exact, after whitespace collapse)
  IF p_norm ->> 'check' = 'matches' THEN
    IF num_nonnulls(v_cur.street, v_cur.barangay, v_cur.city, v_cur.province) = 0 THEN
      RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'none_on_file';
    END IF;
  ELSIF v_cur.street   IS NOT DISTINCT FROM (v_typ ->> 'street')
    AND v_cur.barangay IS NOT DISTINCT FROM (v_typ ->> 'barangay')
    AND v_cur.city     IS NOT DISTINCT FROM (v_typ ->> 'city')
    AND v_cur.province IS NOT DISTINCT FROM (v_typ ->> 'province') THEN
    RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'same_as_on_file';
  END IF;

  -- (4) an existing row: PUBLISHED on a submission being decided now -> refused; PRIVATE (a dead earlier attempt whose claim no longer exists, e.g.
  -- a hand-repaired stuck claim) -> deleted
  SELECT a.published_at IS NOT NULL INTO v_have FROM public.doc201_renewal_address_approval a WHERE a.submission_id = p_submission;
  IF FOUND THEN
    IF v_have THEN
      RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'already_published';
    END IF;
    DELETE FROM public.doc201_renewal_address_approval WHERE submission_id = p_submission AND published_at IS NULL;
  END IF;

  -- (5) the plain INSERT; the CHECKs cannot fire here (validation and steps 1-3 guarantee it) and no handler re-raises one with its DETAIL
  INSERT INTO public.doc201_renewal_address_approval
    (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id, address_fingerprint,
     old_street, old_barangay, old_city, old_province, new_street, new_barangay, new_city, new_province)
  VALUES
    (p_submission, p_norm ->> 'check', p_transition, p_actor, now(), CASE WHEN p_publish THEN now() END, (p_norm ->> 'via_bulk')::boolean, p_attempt,
     encode(sha256(convert_to(jsonb_build_array(p_submission, p_attempt, v_cur.street, v_cur.barangay, v_cur.city, v_cur.province)::text, 'UTF8')), 'hex'),
     p_norm -> 'image' ->> 'old_street', p_norm -> 'image' ->> 'old_barangay', p_norm -> 'image' ->> 'old_city', p_norm -> 'image' ->> 'old_province',
     p_norm -> 'image' ->> 'new_street', p_norm -> 'image' ->> 'new_barangay', p_norm -> 'image' ->> 'new_city', p_norm -> 'image' ->> 'new_province')
  RETURNING * INTO v_row;
  IF NOT FOUND OR v_row.submission_id IS DISTINCT FROM p_submission THEN
    RAISE EXCEPTION 'doc201_address_check_refused' USING ERRCODE = 'P0001', HINT = 'not_recorded';
  END IF;

  -- (6) published at insert: the one audit row. Actor email and role come from profiles ONLY (service_role holds no grant on auth.users).
  IF p_publish THEN
    SELECT p.roles, lower(p.email) INTO v_roles, v_email FROM public.profiles p WHERE p.id = p_actor;
    -- mirror of auditActorRole() in lib/audit-log.ts (and of 20270116100000)
    v_role := CASE
      WHEN 'super_admin' = ANY (COALESCE(v_roles, '{}'::text[])) THEN 'super_admin'
      WHEN COALESCE(array_length(v_roles, 1), 0) = 0 THEN 'anonymous'
      WHEN 'department_manager' = ANY (v_roles) THEN 'department_manager'
      WHEN public.has_admin_tier_role(v_roles) THEN 'admin'
      WHEN 'supervisor' = ANY (v_roles) THEN 'supervisor'
      WHEN 'sa' = ANY (v_roles) THEN 'sa'
      WHEN 'guard' = ANY (v_roles) THEN 'guard'
      ELSE 'anonymous'
    END;
    INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    VALUES (clock_timestamp(), p_actor, v_email, v_role, 'doc201_renewal.address_check', 'doc201_renewal_submissions', p_submission::text, NULL, NULL,
            jsonb_build_object('submissionId', p_submission, 'employeeId', v_employee, 'check', v_row.approver_check, 'viaBulk', v_row.via_bulk));
  END IF;
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

COMMENT ON FUNCTION doc201_private.address_check_store(uuid, uuid, uuid, text, jsonb, boolean) IS
  'Records the approver''s check row for a transition that has JUST been won (the caller holds its locks; a row published at insert also locks the employee FOR SHARE before its address read, a claim takes none). Raises doc201_address_check_refused (P0001, HINT no_submission | not_address_document | has_proposal | none_on_file | same_as_on_file | already_published) or doc201_address_changed (the on-file address is no longer the one the approver saw) so the caller''s whole transition rolls back. A private row of a dead earlier attempt is replaced. p_publish true (recovery, close) stamps published_at and writes the one doc201_renewal.address_check audit row (actor email from profiles only; role mirrors auditActorRole(); no address text). A matches stores no address. Service role only.';

-- 5. Publish (#3) and its trigger (#3t) ----------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION doc201_private.address_check_publish(p_submission uuid, p_attempt uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_row   public.doc201_renewal_address_approval%ROWTYPE;
  v_emp   uuid;
  v_cur   record;
  v_roles text[];
  v_email text;
  v_role  text;
BEGIN
  -- only a PRIVATE row of THIS attempt: a repeat, a recovery / close row (published at insert) and a row of another attempt are all misses
  UPDATE public.doc201_renewal_address_approval a
     SET published_at = now()
   WHERE a.submission_id = p_submission AND a.attempt_id = p_attempt AND a.published_at IS NULL
  RETURNING a.* INTO v_row;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  SELECT s.employee_id INTO v_emp FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  -- the on-file address must still be the one the approver compared against: HR may have edited it during the file copy. The employee row is locked
  -- FOR SHARE first (apply takes the employee row for the licence only, so on an NBI / police / barangay renewal nothing else would make this wait):
  -- an HR address UPDATE that is still uncommitted holds the row, so this waits for it and the read below sees the COMMITTED address, and a later
  -- HR edit waits until this transaction commits. Lock-order argument: the migration header, "THE NEW EDGE". A deleted employee row (NOT FOUND) is a refusal.
  -- A "matches" stores no address, so the claim's fingerprint is the only baseline; a missing fingerprint never publishes. Raising rolls the whole
  -- apply back (this runs inside its transaction): the claim stays private and revertible, nothing is audited.
  PERFORM 1 FROM public.employees e WHERE e.id = v_emp FOR SHARE;
  SELECT NULLIF(public._option_clean_text(e.street), '') AS street, NULLIF(public._option_clean_text(e.barangay), '') AS barangay,
         NULLIF(public._option_clean_text(e.city), '') AS city, NULLIF(public._option_clean_text(e.province), '') AS province
    INTO v_cur FROM public.employees e WHERE e.id = v_emp;
  IF NOT FOUND
     OR v_row.address_fingerprint IS DISTINCT FROM
        encode(sha256(convert_to(jsonb_build_array(p_submission, p_attempt, v_cur.street, v_cur.barangay, v_cur.city, v_cur.province)::text, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'doc201_address_changed_before_apply' USING ERRCODE = 'P0001';
  END IF;
  SELECT p.roles, lower(p.email) INTO v_roles, v_email FROM public.profiles p WHERE p.id = v_row.checked_by;
  v_role := CASE
    WHEN 'super_admin' = ANY (COALESCE(v_roles, '{}'::text[])) THEN 'super_admin'
    WHEN COALESCE(array_length(v_roles, 1), 0) = 0 THEN 'anonymous'
    WHEN 'department_manager' = ANY (v_roles) THEN 'department_manager'
    WHEN public.has_admin_tier_role(v_roles) THEN 'admin'
    WHEN 'supervisor' = ANY (v_roles) THEN 'supervisor'
    WHEN 'sa' = ANY (v_roles) THEN 'sa'
    WHEN 'guard' = ANY (v_roles) THEN 'guard'
    ELSE 'anonymous'
  END;
  INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  VALUES (clock_timestamp(), v_row.checked_by, v_email, v_role, 'doc201_renewal.address_check', 'doc201_renewal_submissions', p_submission::text, NULL, NULL,
          jsonb_build_object('submissionId', p_submission, 'employeeId', v_emp, 'check', v_row.approver_check, 'viaBulk', v_row.via_bulk));
  RETURN true;
END;
$$;

COMMENT ON FUNCTION doc201_private.address_check_publish(uuid, uuid) IS
  'Publishes the PRIVATE check row of the given claim attempt (published_at = now()) and writes its ONE doc201_renewal.address_check audit row; true only when it published now, false for a repeat or when no such private row exists. RAISES doc201_address_changed_before_apply (P0001) when the employee''s on-file address no longer matches the claim''s fingerprint (the surrounding apply rolls back; nothing is published or audited). It locks the employee row FOR SHARE before reading the address, so an HR address edit still in flight is waited for and a later one waits for the publish. Called by the publish trigger inside doc201_apply_renewal''s own transaction. Service role only.';

CREATE OR REPLACE FUNCTION doc201_private.address_check_publish_trg()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
BEGIN
  PERFORM doc201_private.address_check_publish(NEW.id, NEW.applied_claim_id);
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION doc201_private.address_check_publish_trg() IS
  'Trigger function of doc201_renewal_address_check_publish: when a submission''s applied_claim_id is set (the winning doc201_apply_renewal consumes the claim), publishes the approver''s private check row of that attempt in the same transaction. A no-op when no such row exists (every non-address renewal).';

-- trigger-rls-ok: fires only when applied_claim_id changes; doc201_renewal_submissions has RLS with a SELECT policy only (20260726120001 lines 38-45: no write policy for anon / authenticated), so only roles that bypass RLS (service_role, the owner-run doc201_apply_renewal) can change a row and so fire it; pgTAP proves an authenticated UPDATE changes nothing and publishes nothing
CREATE OR REPLACE TRIGGER doc201_renewal_address_check_publish
  AFTER UPDATE OF applied_claim_id ON public.doc201_renewal_submissions
  FOR EACH ROW
  WHEN (NEW.applied_claim_id IS NOT NULL AND NEW.applied_claim_id IS DISTINCT FROM OLD.applied_claim_id)
  EXECUTE FUNCTION doc201_private.address_check_publish_trg();

-- 6. Owned (#9), labels (#10), recovery read (#11) -------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_address_approval_owned(p_submission uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.doc201_renewal_address_approval a
      JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
      JOIN public.document_types dt ON dt.id = s.document_type_id
     WHERE a.submission_id = p_submission
       -- the twin of ADDRESS_DOC_KEYS in lib/doc201/renewal-address.ts (see address_check_store): only an address document can own a check
       AND dt.key IN ('nbi_clearance', 'barangay_clearance', 'police_clearance', 'security_license')
       AND a.published_at IS NOT NULL
       AND s.status IN ('approved', 'confirmed_by_import')
       AND a.checked_by = s.decided_by
       AND a.checked_at = s.decided_at)
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_approval_owned(uuid) IS
  'True when the submission has a PUBLISHED approver-check row that is still its approval: status approved or confirmed_by_import and checked_by = decided_by AND checked_at = decided_at (every transition stamps both with the same now(); apply leaves decided_at alone; an import close leaves decided_by unset and a revert clears both, so an abandoned or superseded row is never owned), and the submission is an address document (nbi / barangay / police clearance, security_license). The ONE predicate behind History labels, the waiting list and Decide. Service role only.';

CREATE OR REPLACE FUNCTION public.doc201_renewal_address_approval_labels(p_ids uuid[])
RETURNS TABLE (submission_id uuid, approver_check text, checked_at timestamptz, via_bulk boolean, address_decision text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT a.submission_id, a.approver_check, a.checked_at, a.via_bulk, a.address_decision
    FROM public.doc201_renewal_address_approval a
   WHERE a.submission_id = ANY (p_ids)
     AND public.doc201_renewal_address_approval_owned(a.submission_id)
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_approval_labels(uuid[]) IS
  'History labels for the given submissions: check kind, date, bulk flag and decision of the OWNED approver-check rows only. No address column, no checker id (the name is the submission''s decided_by). A NULL or empty array returns nothing. Service role only.';

CREATE OR REPLACE FUNCTION public.doc201_renewal_address_approval_recovery(p_submission uuid)
RETURNS TABLE (owned boolean, approver_check text, address_decision text, address_decided_by uuid, address_decision_op uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT o.owned,
         CASE WHEN o.owned THEN a.approver_check END,
         CASE WHEN o.owned THEN a.address_decision END,
         CASE WHEN o.owned THEN a.address_decided_by END,
         CASE WHEN o.owned THEN a.address_decision_op END
    FROM (SELECT public.doc201_renewal_address_approval_owned(p_submission) AS owned) o
    LEFT JOIN public.doc201_renewal_address_approval a ON a.submission_id = p_submission
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_approval_recovery(uuid) IS
  'Server-only lost-response read for a correction decision: always one row; owned false (and every other column NULL) for no row, a provisional row or an abandoned one; otherwise the check kind, the decision, who decided and the per-call op id the decider passed, so the app attributes a lost response to THIS call only when actor, op and decision all match. Returns no address text; never put it in a list payload. Service role only.';

-- 7. The waiting rule, replaced: a second source (#12) -------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_address_waiting(p_limit int DEFAULT NULL, p_offset int DEFAULT 0)
RETURNS TABLE (submission_id uuid, total_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH w AS (
    SELECT a.submission_id AS sid, s.decided_at
      FROM public.doc201_renewal_address a
      JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
     WHERE a.address_check = 'different'
       AND a.address_decision IS NULL
       AND (s.status = 'confirmed_by_import'
            OR (s.status = 'approved'
                AND EXISTS (SELECT 1 FROM public.employee_document_events e WHERE e.submission_id = a.submission_id)))
    UNION ALL
    SELECT t.submission_id AS sid, s.decided_at
      FROM public.doc201_renewal_address_approval t
      JOIN public.doc201_renewal_submissions s ON s.id = t.submission_id
     WHERE t.approver_check = 'corrected'
       AND t.address_decision IS NULL
       AND t.published_at IS NOT NULL
       AND public.doc201_renewal_address_approval_owned(t.submission_id)
       AND (s.status = 'confirmed_by_import'
            OR (s.status = 'approved'
                AND EXISTS (SELECT 1 FROM public.employee_document_events e WHERE e.submission_id = t.submission_id)))
  )
  SELECT w.sid AS submission_id, count(*) OVER () AS total_count
    FROM w
   ORDER BY w.decided_at DESC NULLS LAST, w.sid
   LIMIT p_limit OFFSET COALESCE(p_offset, 0)
$$;

COMMENT ON FUNCTION public.doc201_renewal_address_waiting(int, int) IS
  'Submission ids whose address can be decided now and has not been, from TWO sources: (1) a proposal (doc201_renewal_address.address_check = different) with no decision, and (2) an approver''s correction (doc201_renewal_address_approval, published, owned, undecided), each when the submission is confirmed_by_import, or approved with a durable employee_document_events row. The one implementation of the rule; the decide functions, the Decided list, its count and the Decide button use it. Ordered decided_at DESC NULLS LAST, then id (deterministic, so pages never overlap); total_count = every waiting row before limit / offset (count(*) OVER ()). NULL limit = all. Service role only.';

COMMENT ON FUNCTION public.doc201_renewal_address_waiting_among(uuid[]) IS
  'Which of the given submission ids are waiting for an address decision NOW: exactly the rows doc201_renewal_address_waiting() returns (proposals AND approver corrections; the one implementation of the rule; this filters it), restricted to p_ids, in one atomic read. A NULL or empty array returns nothing. Ids only. SECURITY INVOKER, service role only.';

-- 8. The checked claim (#4) ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_claim_approve_checked(
  p_submission uuid, p_actor uuid, p_claim_id uuid, p_expiry date, p_check jsonb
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
  v_norm     jsonb;
  v_employee uuid;
  v_s        record;
  v_rows     int;
BEGIN
  IF p_submission IS NULL OR p_actor IS NULL OR p_claim_id IS NULL OR p_expiry IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  v_norm := doc201_private.address_check_validate(p_check);

  SELECT s.employee_id INTO v_employee FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- 1. employee FOR KEY SHARE (HR's employee delete either waits for this transaction or goes first); never a stronger employee lock
  PERFORM 1 FROM public.employees e WHERE e.id = v_employee FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- 2. the submission row, in its OWN statement
  SELECT s.status, s.claim_id, s.applied_claim_id, s.decided_by, s.approved_expiry INTO v_s
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission FOR NO KEY UPDATE;
  -- 3. the tombstone, in a SEPARATE later statement: a plpgsql statement takes a fresh READ COMMITTED snapshot, so a revert that committed while
  -- step 2 waited for the row is seen here (a single statement that locks AND reads the tombstone would use the snapshot from before the wait)
  IF EXISTS (SELECT 1 FROM public.doc201_renewal_attempt_cancel c WHERE c.attempt_id = p_claim_id) THEN
    RETURN jsonb_build_object('status', 'cancelled');
  END IF;
  -- 3b. a pending submission whose apply already committed (a durable event row: the legacy lost-response state, which only the recovery may approve)
  -- must not be claimed again: a second apply would rewrite the record and append a second event (a plain read; the row is held)
  IF v_s.status = 'pending' AND EXISTS (SELECT 1 FROM public.employee_document_events ev WHERE ev.submission_id = p_submission) THEN
    RETURN jsonb_build_object('status', 'already_applied');
  END IF;
  -- 4. the guarded claim: the same statement as the app's plain claim
  UPDATE public.doc201_renewal_submissions s
     SET status = 'approved', claim_id = p_claim_id, approved_expiry = p_expiry, decided_by = p_actor, decided_at = now(), updated_at = now()
   WHERE s.id = p_submission AND s.status = 'pending';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    -- a redelivery of the SAME attempt: the submission carries this claim id (or applied it), this actor decided it with this expiry, and the stored check equals the input
    IF (v_s.claim_id = p_claim_id OR v_s.applied_claim_id = p_claim_id) AND v_s.decided_by IS NOT DISTINCT FROM p_actor
       AND v_s.approved_expiry IS NOT DISTINCT FROM p_expiry
       AND EXISTS (SELECT 1 FROM public.doc201_renewal_address_approval a
                    WHERE a.submission_id = p_submission AND a.attempt_id = p_claim_id AND a.transition = 'claim'
                      AND a.checked_by = p_actor AND to_jsonb(a) @> (v_norm -> 'image')
                      -- a "matches" image carries no address, so the expected address is compared through the claim's fingerprint (same normalised
                      -- fields, same salt and encoding as address_check_store): a retry asserting a match against ANOTHER address is not a replay
                      AND a.address_fingerprint IS NOT DISTINCT FROM
                          encode(sha256(convert_to(jsonb_build_array(p_submission, p_claim_id, v_norm -> 'expected' ->> 'street', v_norm -> 'expected' ->> 'barangay',
                                                                     v_norm -> 'expected' ->> 'city', v_norm -> 'expected' ->> 'province')::text, 'UTF8')), 'hex')) THEN
      RETURN jsonb_build_object('status', 'ok', 'replay', true);
    END IF;
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  -- 5. the check row, PRIVATE until apply commits; a refusal raises and rolls the claim back
  PERFORM doc201_private.address_check_store(p_submission, p_actor, p_claim_id, 'claim', v_norm, false);
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) IS
  'The approval claim (pending -> approved, claim_id, approved_expiry, decided_by, decided_at) AND the approver''s PRIVATE check row in ONE transaction. Returns {status}: ok, ok + replay (an identical redelivery of the same attempt, actor, expiry and check, expected address included; a changed expiry or expected address is already_decided), already_decided, already_applied (a pending submission whose apply already committed: it has an employee_document_events row, so only the recovery may approve it; nothing written), cancelled (a tombstone exists for p_claim_id: nothing written), not_found. Raises doc201_address_changed (the on-file address is no longer the one the approver saw) or doc201_address_check_refused (has_proposal, none_on_file, same_as_on_file, already_published) so the claim rolls back; validation errors are 22023 constants. The row is published, with its audit row, only when the winning doc201_apply_renewal commits. Lock order: employee KEY SHARE, submission, tombstone read (a later statement), claim, check row. SECURITY INVOKER, service role only.';

-- 9. The checked recovery (#5) --------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_recover_approved_checked(
  p_submission uuid, p_actor uuid, p_attempt uuid, p_expiry date, p_check jsonb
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
  v_norm     jsonb;
  v_employee uuid;
  v_s        record;
  v_ev_exp   date;
BEGIN
  IF p_submission IS NULL OR p_actor IS NULL OR p_attempt IS NULL OR p_expiry IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  v_norm := doc201_private.address_check_validate(p_check);

  SELECT s.employee_id INTO v_employee FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- employee FOR SHARE up front (not KEY SHARE): the recovery publishes at insert, so its address read must wait for an uncommitted HR address edit
  -- (address_check_store). Taken BEFORE the submission, never after it: the import's licence write locks employee -> submission.
  PERFORM 1 FROM public.employees e WHERE e.id = v_employee FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  SELECT s.status, s.decided_by, s.proposed_expiry INTO v_s FROM public.doc201_renewal_submissions s WHERE s.id = p_submission FOR NO KEY UPDATE;
  IF v_s.status <> 'pending' THEN
    IF v_s.decided_by IS NOT DISTINCT FROM p_actor
       AND EXISTS (SELECT 1 FROM public.doc201_renewal_address_approval a
                    WHERE a.submission_id = p_submission AND a.attempt_id = p_attempt AND a.transition = 'recover'
                      AND a.checked_by = p_actor AND to_jsonb(a) @> (v_norm -> 'image')
                      -- a "matches" image carries no address: the stored fingerprint is what tells the expected address A from B (see the claim)
                      AND a.address_fingerprint IS NOT DISTINCT FROM
                          encode(sha256(convert_to(jsonb_build_array(p_submission, p_attempt, v_norm -> 'expected' ->> 'street', v_norm -> 'expected' ->> 'barangay',
                                                                     v_norm -> 'expected' ->> 'city', v_norm -> 'expected' ->> 'province')::text, 'UTF8')), 'hex')) THEN
      RETURN jsonb_build_object('status', 'ok', 'replay', true);
    END IF;
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  -- the durable proof that an apply committed (a plain read; the row is held, so the status cannot move)
  -- and the truth of the applied expiry: the event's new_expiry, else the submission's own proposed_expiry read under the lock held above, as the app's
  -- recovery derives it (applied.new_expiry ?? sub.proposed_expiry). The caller's p_expiry is never recorded (a stale or wrong request cannot set the date).
  SELECT ev.new_expiry INTO v_ev_exp FROM public.employee_document_events ev WHERE ev.submission_id = p_submission ORDER BY ev.created_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'no_event');
  END IF;
  UPDATE public.doc201_renewal_submissions s
     SET status = 'approved', approved_expiry = COALESCE(v_ev_exp, v_s.proposed_expiry), decided_by = p_actor, decided_at = now(), updated_at = now()
   WHERE s.id = p_submission AND s.status = 'pending';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  -- published at insert, with its audit row: this transaction is the whole approval
  PERFORM doc201_private.address_check_store(p_submission, p_actor, p_attempt, 'recover', v_norm, true);
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_recover_approved_checked(uuid, uuid, uuid, date, jsonb) IS
  'The lost-response recovery (an apply already committed: a durable employee_document_events row exists) AND the approver''s check in ONE transaction: pending -> approved with approved_expiry taken from the event (the submission''s proposed_expiry when the event has none; p_expiry is required but never recorded), a PUBLISHED check row and its one audit row. Returns {status}: ok, ok + replay (identical redelivery of the same attempt), already_decided, no_event (nothing changes), not_found. Raises doc201_address_changed / doc201_address_check_refused like doc201_renewal_claim_approve_checked, rolling the approval back. The replay compares the stored address fingerprint too (a retry asserting a match against ANOTHER address is already_decided). Lock order: employee FOR SHARE (so an uncommitted HR address edit is waited for), submission, events read, update, check row, audit. SECURITY INVOKER, service role only.';

-- 10. The checked already-current close (#6) -----------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_close_already_current_checked(
  p_submission_id uuid, p_actor uuid, p_attempt uuid, p_effective_expiry date, p_current_expiry date, p_check jsonb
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
  v_norm jsonb;
  v_res  jsonb;
BEGIN
  IF p_submission_id IS NULL OR p_actor IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  v_norm := doc201_private.address_check_validate(p_check);
  -- NOTHING is locked before the existing closer: its first lock is the marker advisory lock K, then the employee KEY SHARE, the record, the submission
  v_res := public.doc201_close_submission_already_current(p_submission_id, p_actor, p_effective_expiry, p_current_expiry);
  IF v_res ->> 'status' = 'ok' THEN
    -- a refusal raises and rolls the close back with it
    PERFORM doc201_private.address_check_store(p_submission_id, p_actor, p_attempt, 'close', v_norm, true);
    UPDATE public.doc201_renewal_address_approval a SET close_effective_expiry = p_effective_expiry, close_current_expiry = p_current_expiry
     WHERE a.submission_id = p_submission_id;
    RETURN v_res;
  END IF;
  IF v_res ->> 'status' = 'already_decided' THEN
    IF EXISTS (SELECT 1
                 FROM public.doc201_renewal_address_approval a
                 JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
                WHERE a.submission_id = p_submission_id AND a.attempt_id = p_attempt AND a.transition = 'close'
                  AND a.checked_by = p_actor AND s.decided_by IS NOT DISTINCT FROM p_actor AND s.status = 'confirmed_by_import'
                  -- the same date pair the winning close passed (the closer answered already_decided without reading either)
                  AND a.close_effective_expiry IS NOT DISTINCT FROM p_effective_expiry AND a.close_current_expiry IS NOT DISTINCT FROM p_current_expiry
                  AND to_jsonb(a) @> (v_norm -> 'image')
                  -- a "matches" image carries no address: the stored fingerprint tells the expected address A from B (see the claim)
                  AND a.address_fingerprint IS NOT DISTINCT FROM
                      encode(sha256(convert_to(jsonb_build_array(p_submission_id, p_attempt, v_norm -> 'expected' ->> 'street', v_norm -> 'expected' ->> 'barangay',
                                                                 v_norm -> 'expected' ->> 'city', v_norm -> 'expected' ->> 'province')::text, 'UTF8')), 'hex')) THEN
      RETURN jsonb_build_object('status', 'ok', 'replay', true, 'outcome', 'already_current');
    END IF;
  END IF;
  RETURN v_res;
END;
$$;

COMMENT ON FUNCTION public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb) IS
  'doc201_close_submission_already_current (called unchanged: its body is not modified) AND the approver''s check in ONE transaction. Returns the closer''s own result ({status ok | already_decided | no_longer_holds | changed | not_found | invalid, outcome, carry}); after ok a PUBLISHED check row and its one audit row are recorded; ok + replay + outcome when the closer answered already_decided and the owned row matches this attempt, actor, check (the expected address included, through the stored fingerprint) and the two expiry dates stored on the row (a changed date is already_decided). Raises doc201_address_changed / doc201_address_check_refused, rolling the close back. Takes NO lock before the closer; after it the store locks the employee row FOR SHARE (after the closer''s submission lock) before its address read. SECURITY INVOKER, service role only.';

-- 11. The checked revert (#7) ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_revert_claim_checked(p_submission uuid, p_claim_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_s     record;
  v_state text;
BEGIN
  IF p_submission IS NULL OR p_claim_id IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  SELECT s.status, s.claim_id, s.applied_claim_id INTO v_s
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  -- this attempt is COMPLETED: apply consumed it, or a recovery / close of this attempt published its row at insert. Nothing is touched, no
  -- tombstone, the published row (and the approval it belongs to) stays
  IF v_s.applied_claim_id IS NOT DISTINCT FROM p_claim_id
     OR EXISTS (SELECT 1 FROM public.doc201_renewal_address_approval a
                 WHERE a.submission_id = p_submission AND a.attempt_id = p_claim_id AND a.published_at IS NOT NULL) THEN
    RETURN jsonb_build_object('status', 'applied');
  END IF;
  IF v_s.status = 'approved' AND v_s.claim_id IS NOT DISTINCT FROM p_claim_id THEN
    UPDATE public.doc201_renewal_submissions s
       SET status = 'pending', claim_id = NULL, approved_expiry = NULL, decided_by = NULL, decided_at = NULL, updated_at = now()
     WHERE s.id = p_submission AND s.status = 'approved' AND s.claim_id = p_claim_id;
    v_state := 'reverted';
  ELSE
    v_state := 'cancelled';
  END IF;
  DELETE FROM public.doc201_renewal_address_approval a WHERE a.submission_id = p_submission AND a.attempt_id = p_claim_id;
  INSERT INTO public.doc201_renewal_attempt_cancel (attempt_id, submission_id) VALUES (p_claim_id, p_submission) ON CONFLICT (attempt_id) DO NOTHING;
  RETURN jsonb_build_object('status', v_state);
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_revert_claim_checked(uuid, uuid) IS
  'Undoes ONE claim attempt: locks the submission first, then either (reverted) puts a still-approved claim of this attempt back to pending AND deletes this attempt''s check row, or (cancelled) finds no live claim of this attempt and still deletes any row of this attempt; both leave a tombstone so a late or redelivered doc201_renewal_claim_approve_checked of that attempt answers cancelled. applied (applied_claim_id = p_claim_id: apply already consumed it, or a PUBLISHED row of this attempt exists: a completed recovery or close) touches NOTHING and writes no tombstone. A repeat answers cancelled. Also the HAND-REPAIR tool for a stuck claim: call it with the stuck claim id (never a hand UPDATE), so the private row, a typed address included, is deleted and the attempt tombstoned. SECURITY INVOKER, service role only.';

-- 12. Decide a correction (#8): the rules of doc201_renewal_decide_address, applied to the approver's typed address -------------------
CREATE OR REPLACE FUNCTION public.doc201_renewal_decide_correction(
  p_submission        uuid,
  p_actor             uuid,
  p_op                uuid,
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
  v_from   record;
  v_emp    uuid;
  v_street text;
  v_brgy   text;
  v_city   text;
  v_prov   text;
  v_key    text;
  v_canon  text;
BEGIN
  IF p_submission IS NULL OR p_actor IS NULL OR p_op IS NULL THEN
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

  -- Lock order: the employee FOR KEY SHARE first (HR's employee delete either finishes first or waits for this transaction BEFORE it cascades
  -- employees -> submissions -> check row; taking the check row first would be a cycle with that delete), then the check row, PUBLISHED rows only (a
  -- provisional row is never locked: apply's publish would otherwise wait behind this function, which waits for the employee apply holds), then the
  -- shared option-list lock, then the employee row (upgraded to NO KEY UPDATE). The employee id comes from a plain read; a vanished employee (or
  -- submission) leaves no check row, which the locking read below then reports as no_approval_row.
  SELECT s.employee_id INTO v_emp FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF FOUND THEN
    PERFORM 1 FROM public.employees e WHERE e.id = v_emp FOR KEY SHARE;
  END IF;
  SELECT a.approver_check, a.address_decision, s.employee_id INTO v_a
    FROM public.doc201_renewal_address_approval a
    JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
   WHERE a.submission_id = p_submission AND a.published_at IS NOT NULL
     FOR UPDATE OF a;
  IF NOT FOUND THEN
    -- a provisional row exists (plain read, no lock): not decidable yet; no row at all: nothing to decide
    IF EXISTS (SELECT 1 FROM public.doc201_renewal_address_approval a WHERE a.submission_id = p_submission) THEN
      RETURN jsonb_build_object('status', 'not_decidable');
    END IF;
    RETURN jsonb_build_object('status', 'no_approval_row');
  END IF;
  IF v_a.approver_check <> 'corrected' THEN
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
    PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
    v_key := lower(v_city);
    SELECT v.label INTO v_canon FROM public.option_list_values v WHERE v.list_key = 'city' AND lower(v.label) = v_key;
    IF NOT FOUND THEN
      SELECT o.label INTO v_canon FROM public.option_list_aliases al JOIN public.option_list_values o ON o.id = al.option_id
       WHERE al.list_key = 'city' AND al.alias_norm = v_key;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'city_not_listed');
      END IF;
    END IF;
    IF v_canon ~ '[\x01-\x1f\x7f-\x9f]' OR char_length(v_canon) > 100 THEN
      RETURN jsonb_build_object('status', 'city_not_listed');
    END IF;

    -- the address being replaced, read FOR NO KEY UPDATE (the mode the UPDATE below takes anyway), for the decided from_* pair
    SELECT NULLIF(public._option_clean_text(e.street), '') AS street, NULLIF(public._option_clean_text(e.barangay), '') AS barangay,
           NULLIF(public._option_clean_text(e.city), '') AS city, NULLIF(public._option_clean_text(e.province), '') AS province
      INTO v_from FROM public.employees e WHERE e.id = v_a.employee_id FOR NO KEY UPDATE;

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

    UPDATE public.doc201_renewal_address_approval
       SET address_decision = 'applied', address_decided_by = p_actor, address_decided_at = now(), address_decision_op = p_op,
           from_street = v_from.street, from_barangay = v_from.barangay, from_city = v_from.city, from_province = v_from.province,
           to_street = v_saved.street, to_barangay = v_saved.barangay, to_city = v_saved.city, to_province = v_saved.province
     WHERE submission_id = p_submission;
    RETURN jsonb_build_object('status', 'applied', 'employee_id', v_a.employee_id,
      'saved', jsonb_build_object('street', v_saved.street, 'barangay', v_saved.barangay, 'city', v_saved.city, 'province', v_saved.province));
  END IF;

  UPDATE public.doc201_renewal_address_approval
     SET address_decision = 'kept_old', address_decided_by = p_actor, address_decided_at = now(), address_decision_op = p_op
   WHERE submission_id = p_submission;
  RETURN jsonb_build_object('status', 'kept_old', 'employee_id', v_a.employee_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_decide_correction(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text) IS
  'The decision on an approver''s CORRECTION (a typed address, saved after the approval), in ONE transaction, by the rules of doc201_renewal_decide_address (a deliberate copy: that live function is not refactored here). p_op is a per-call id stored with the decision so a lost response can be attributed to the call that made it (doc201_renewal_address_approval_recovery). applied: compare-and-swap on the p_expected_* address the decider saw, the city resolved to its option-list label (never inserted), the home pin cleared on a real change; stamps decision, actor, op and the decided pair from_* (the address replaced) / to_* (the address saved); the typed new_* is never rewritten. kept_old stamps only the decision. Returns {status}: no_approval_row (no row), not_decidable (a provisional row, or not in doc201_renewal_address_waiting()), nothing_to_decide (a matches), already_decided / already_decided_other, city_not_listed, changed, applied (+ employee_id + saved), kept_old. A NULL actor / op, a bad decision, a blank / over-long / control-character address for applied: 22023 constants. Lock order: employee KEY SHARE, published check row, shared option_list advisory, employee (NO KEY UPDATE). SECURITY INVOKER, service role only.';

-- 13. Privileges: service role only; restated, not assumed -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION doc201_private.address_check_validate(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION doc201_private.address_check_validate(jsonb) TO service_role;
REVOKE ALL ON FUNCTION doc201_private.address_check_store(uuid, uuid, uuid, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION doc201_private.address_check_store(uuid, uuid, uuid, text, jsonb, boolean) TO service_role;
REVOKE ALL ON FUNCTION doc201_private.address_check_publish(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION doc201_private.address_check_publish(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION doc201_private.address_check_publish_trg() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION doc201_private.address_check_publish_trg() TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_recover_approved_checked(uuid, uuid, uuid, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_recover_approved_checked(uuid, uuid, uuid, date, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_revert_claim_checked(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_revert_claim_checked(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_decide_correction(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_decide_correction(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_address_approval_owned(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_approval_owned(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_address_approval_labels(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_approval_labels(uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_address_approval_recovery(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_approval_recovery(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.doc201_renewal_address_waiting(int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_address_waiting(int, int) TO service_role;

NOTIFY pgrst, 'reload schema';

-- 14. Postcondition: read the effect back --------------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_svc   oid := (SELECT oid FROM pg_roles WHERE rolname = 'service_role');
  v_tab   text;
  v_rel   regclass;
  v_owner oid;
  v_priv  text;
  v_sig   text;
  v_cfg   text[];
  v_timed text[] := ARRAY[
    'doc201_private.address_check_store(uuid, uuid, uuid, text, jsonb, boolean)',
    'doc201_private.address_check_publish(uuid, uuid)',
    'doc201_private.address_check_publish_trg()',
    'public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb)',
    'public.doc201_renewal_recover_approved_checked(uuid, uuid, uuid, date, jsonb)',
    'public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb)',
    'public.doc201_renewal_revert_claim_checked(uuid, uuid)',
    'public.doc201_renewal_decide_correction(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text)'];
  v_all   text[];
  v_def   text;
  v_trg   record;
BEGIN
  FOREACH v_tab IN ARRAY ARRAY['public.doc201_renewal_address_approval', 'public.doc201_renewal_attempt_cancel'] LOOP
    v_rel := v_tab::regclass;
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = v_rel) THEN
      RAISE EXCEPTION '%: row level security is off', v_tab;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_rel) THEN
      RAISE EXCEPTION '%: a policy exists (the table must admit no session role)', v_tab;
    END IF;
    SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = v_rel;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                WHERE c.oid = v_rel AND a.grantee NOT IN (v_owner, v_svc)) THEN
      RAISE EXCEPTION '%: a table privilege is granted to a role other than the owner and service_role', v_tab;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                WHERE t.attrelid = v_rel AND t.attacl IS NOT NULL AND a.grantee NOT IN (v_owner, v_svc)) THEN
      RAISE EXCEPTION '%: a column privilege is granted to a role other than the owner and service_role', v_tab;
    END IF;
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF NOT has_table_privilege('service_role', v_rel, v_priv) THEN
        RAISE EXCEPTION '%: service_role lost its table privilege (%)', v_tab, v_priv;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE schemaname = 'public' AND tablename = split_part(v_tab, '.', 2)) THEN
      RAISE EXCEPTION '%: the table is in a publication', v_tab;
    END IF;
  END LOOP;

  -- the schema: service_role only
  IF has_schema_privilege('anon', 'doc201_private', 'USAGE') OR has_schema_privilege('authenticated', 'doc201_private', 'USAGE')
     OR has_schema_privilege('public', 'doc201_private', 'USAGE') OR NOT has_schema_privilege('service_role', 'doc201_private', 'USAGE') THEN
    RAISE EXCEPTION 'doc201_private: USAGE must be held by service_role only';
  END IF;

  v_all := v_timed || ARRAY[
    'doc201_private.address_check_validate(jsonb)',
    'public.doc201_renewal_address_approval_owned(uuid)',
    'public.doc201_renewal_address_approval_labels(uuid[])',
    'public.doc201_renewal_address_approval_recovery(uuid)',
    'public.doc201_renewal_address_waiting(int, int)'];
  FOREACH v_sig IN ARRAY v_all LOOP
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_sig::regprocedure) THEN
      RAISE EXCEPTION '% is SECURITY DEFINER (every function here must be INVOKER)', v_sig;
    END IF;
    SELECT p.proconfig INTO v_cfg FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
    IF v_cfg IS NULL OR NOT ('search_path=public, pg_temp' = ANY (v_cfg)) THEN
      RAISE EXCEPTION '% does not pin search_path = public, pg_temp', v_sig;
    END IF;
    IF v_sig = ANY (v_timed) AND NOT ('lock_timeout=10s' = ANY (v_cfg) AND 'statement_timeout=30s' = ANY (v_cfg)) THEN
      RAISE EXCEPTION '% does not pin lock_timeout 10s and statement_timeout 30s', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', v_sig::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION '% is executable by a session role', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION '% is not executable by service_role', v_sig;
    END IF;
  END LOOP;

  -- the trigger: exists, AFTER UPDATE OF applied_claim_id, FOR EACH ROW, with the WHEN clause
  SELECT t.tgname, pg_get_triggerdef(t.oid) AS def INTO v_trg
    FROM pg_trigger t WHERE t.tgrelid = 'public.doc201_renewal_submissions'::regclass AND t.tgname = 'doc201_renewal_address_check_publish' AND NOT t.tgisinternal;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the publish trigger doc201_renewal_address_check_publish does not exist';
  END IF;
  v_def := v_trg.def;
  IF v_def NOT LIKE '%AFTER UPDATE OF applied_claim_id ON public.doc201_renewal_submissions FOR EACH ROW WHEN%'
     OR v_def NOT LIKE '%applied_claim_id IS NOT NULL%' OR lower(v_def) NOT LIKE '%is distinct from old.applied_claim_id%' THEN
    RAISE EXCEPTION 'the publish trigger has the wrong definition: %', v_def;
  END IF;
END
$verify$;
