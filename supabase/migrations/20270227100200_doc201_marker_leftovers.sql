-- Renewal marker leftovers (continues #2619): four leftovers of the renewal marker protocol, one file.
--
-- WHAT. In this order: (1) a guard that refuses to apply when the widened index below would be violated by data already there;
-- (2) uq_drs_pending (same name) now also covers an approved submission that holds a live claim; (3) doc201_renewal_submissions.rev, a
-- database-kept row revision (column + BEFORE INSERT OR UPDATE trigger); (4) doc201_manual_record_write restated with ONE change, in its
-- delete branch; (3b) v_doc201_renewal_submissions restated with rev appended (nothing else changes); (5) doc201_renewal_claim_approve_checked restated with ONE change,
-- an optional expected_rev in p_check; (5b) doc201_close_submission_already_current restated with ONE change, an optional fifth argument p_expected_rev (the old
-- four-argument function is dropped, DO-wrapped, and the new signature re-granted); (5c) doc201_close_already_current_checked restated with ONE change, the same
-- optional expected_rev in p_check handed to (5b); (6) doc201_stamp_renewal_marker restated with ONE change, the takeover of a provably stale foreign marker.
--
-- WHY.
--   Delete (4): deleting a document record whose renewal marker (pending_renewal_id) names a pending or approved submission left that
--   submission pending with no marker: the import never confirms it, the guard keeps being nudged, Renewals lists it with the record gone.
--   The delete branch now locks the record first, then classifies: a marker whose submission is pending, or approved with a live claim,
--   refuses the delete (P0001, MESSAGE = the sentence the screen shows, DETAIL = doc201_pending_renewal for the new app); a STALE marker
--   (the submission is rejected / withdrawn / confirmed_by_import, or approved with no claim: a completed approval's late-stamp leftover,
--   which approve and reject both answer already-decided, so nobody could clear it) does not block it; a missing record keeps the
--   already-gone answer (row null, events 0).
--   Index (2): the old predicate (status = 'pending') admitted a second submission for the same (employee, type) while the first was
--   mid-approval (approved, claim_id set, scan copy running); the first's apply then wiped the second's marker, or its revert after an unsuccessful copy
--   to pending collided with the second. The widened predicate keeps that slot taken for as long as a claim is live.
--   rev (3): the app's undo writes (the submit compensation deletes, the reopen revert) matched on id + status only and could act on a
--   LATER state of the row. rev is 1 on every insert and OLD.rev + 1 on every UPDATE by any writer (SQL or app; a caller-set value is
--   ignored), so a writer can fence on the version it created or read. The approval claim is bound to the loaded rev too (plain claim:
--   .eq('rev', ...); checked claim: p_check.expected_rev, optional, a present non-number fails closed with 22023; a rev miss on a still
--   pending row answers the distinct status rev_changed, a decided row keeps already_decided). The already-current closers (5b, 5c) take the same
--   optional revision: a reject + reopen after the approver's check leaves the row pending with the same marker and expiry, so without it the close
--   would confirm the reopened revision; a pending row at another revision answers rev_changed and nothing is written or carried.
--   View (3b): the Renewals queue read rev in a separate, later statement than the fields it displays, so an edit committed in between attached a NEWER
--   revision to older data and the approval then cleared the revision check. rev is now a view column, read in the same statement as the displayed fields.
--
--   Stamp (6): a stamp answered marker_taken for ANY foreign marker, also one whose submission is already rejected (its cleanup delayed). A
--   submission whose compensation then lost its rev fence (the promise was edited) stayed pending without a marker, and nothing restamps it. The stamp
--   now reads the foreign marker's submission FOR SHARE under the marker lock and takes the marker over only when that submission is neither pending
--   nor approved with a live claim (rejected / withdrawn / confirmed_by_import, approved with no claim, or gone: the same staleness the delete
--   branch above uses); a pending or claimed one still answers marker_taken.
--
-- LOCK ORDER. Stamp (6): K(emp, type) -> employee KEY SHARE -> record FOR NO KEY UPDATE -> own submission FOR SHARE -> the foreign marker's
-- submission FOR SHARE (record -> submission, the canonical order; K keeps two stamps for the same record apart). Otherwise nothing new: the delete branch takes the record row (FOR UPDATE, the first lock its DELETE already took), then reads the
-- submission FOR SHARE (record -> submission, the canonical order of doc201_marker_release_row and the stamp), so a reopen that is still
-- uncommitted makes the delete wait and then see the row live, never classify it stale from a status that is about to change; the checked claim keeps employee KEY SHARE,
-- submission, tombstone read, claim, check row. The rev trigger takes no lock. The index swap holds ACCESS EXCLUSIVE on the table until
-- commit (lock_timeout 5s; the table is small).
--
-- DEPLOY ORDER. The app reads and writes rev (and selects it from the view): this file must be live BEFORE the new app deploys (PostgREST rejects an unknown column), so it
-- is applied on the owner's go BEFORE the merge. The OLD app never reads or writes rev and is unaffected by the column, the trigger and the
-- wider index; its checked claim sends no expected_rev (today's behaviour); its delete of a marked record now reads the P0001 message verbatim.
--
-- PRE-CHECK on production before applying (read-only; owner go for this migration, never db push):
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure;
--   -- must equal 87dffee1fd9df5bcfee59b756fc611ec (the body of 20261115100000_doc201_license_changes_and_manual_proof.sql). A mismatch = STOP.
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_renewal_claim_approve_checked(uuid,uuid,uuid,date,jsonb)'::regprocedure;
--   -- must equal 9c9f6cf1aa832c93323faab37738cf61 (the body of 20270117100100_doc201_renewal_address_approval.sql). A mismatch = STOP.
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_close_submission_already_current(uuid,uuid,date,date)'::regprocedure;
--   -- must equal 791d99c253af3323ceab57bb4617b96a (the body of 20270107100100_doc201_closer_marker_lock.sql). A mismatch = STOP.
--   select md5(prosrc) from pg_proc where oid = 'public.doc201_close_already_current_checked(uuid,uuid,uuid,date,date,jsonb)'::regprocedure;
--   -- must equal cd95c7c466cf9943fd4ad6f5c8bbeab3 (the body of 20270117100100_doc201_renewal_address_approval.sql). A mismatch = STOP.
--   select pg_get_viewdef('public.v_doc201_renewal_submissions'::regclass) like '%claim_id%' and pg_get_viewdef('public.v_doc201_renewal_submissions'::regclass) not like '%rev%';
--   -- must be true (the 20270202100000 definition, no rev yet); and select reloptions from pg_class where oid = 'public.v_doc201_renewal_submissions'::regclass must read {security_invoker=true}.
--   select count(*) from public.doc201_renewal_submissions;                      -- table size for the index swap (expected small)
--   select count(*) from (select 1 from public.doc201_renewal_submissions
--     where status = 'pending' or (status = 'approved' and claim_id is not null)
--     group by employee_id, document_type_id having count(*) > 1) x;            -- must be 0 (the guard below also refuses on its own)
--   select count(*) from public.employee_document_records r join public.doc201_renewal_submissions s on s.id = r.pending_renewal_id
--     where s.status not in ('pending', 'approved');                             -- stale markers (informational: they do not block a delete)
--   select count(*) from public.employee_document_records r join public.doc201_renewal_submissions s on s.id = r.pending_renewal_id
--     where s.status = 'approved' and s.claim_id is null;                        -- approved-without-claim markers (informational: stale, they do not block a delete)
--   select indexdef from pg_indexes where indexname = 'uq_drs_pending';        -- must read WHERE (status = 'pending'::text) before the swap
--   select prosrc like '%doc201-marker-leftovers%' from pg_proc where oid = 'public.doc201_stamp_renewal_marker(uuid,uuid)'::regprocedure;
--   -- must be false before the swap (the 20270121100300 body, no takeover yet).
--
-- EXPECTED EFFECT (read-only postcheck): pg_indexes.indexdef of uq_drs_pending carries the OR predicate; information_schema.columns shows
-- rev bigint NOT NULL default 1; trg_drs_rev exists and is enabled (tgtype BEFORE, INSERT + UPDATE, row level); the trigger function has
-- no EXECUTE for PUBLIC / anon / authenticated; doc201_manual_record_write prosrc contains 'doc201_pending_renewal' and its proconfig
-- ({search_path=public, lock_timeout=10s, statement_timeout=30s}), SECURITY DEFINER and EXECUTE grants (service_role only) are unchanged;
-- doc201_renewal_claim_approve_checked prosrc contains 'expected_rev', proconfig {search_path=public, pg_temp, lock_timeout=10s,
-- statement_timeout=30s}, SECURITY INVOKER and EXECUTE grants (service_role only) are unchanged; doc201_stamp_renewal_marker prosrc contains
-- 'doc201-marker-leftovers', proconfig {search_path=public, lock_timeout=10s, statement_timeout=30s}, SECURITY DEFINER and EXECUTE grants
-- (service_role only) are unchanged; v_doc201_renewal_submissions has rev as its last column, reloptions {security_invoker=true} and the same grants
-- (SELECT for authenticated and service_role, nothing for anon); doc201_close_submission_already_current now exists ONLY as (uuid,uuid,date,date,bigint)
-- (the four-argument one is gone), prosrc contains 'p_expected_rev', proconfig {search_path=public, lock_timeout=10s, statement_timeout=30s},
-- SECURITY DEFINER, EXECUTE for service_role only; doc201_close_already_current_checked prosrc contains 'expected_rev', proconfig {search_path=public,
-- pg_temp, lock_timeout=10s, statement_timeout=30s}, SECURITY INVOKER, EXECUTE for service_role only.
--
-- BACKOUT, in THIS ORDER (plpgsql is late-bound: dropping rev under the new checked-claim body breaks every address-document approval with
-- 42703): (1) revert the app; (2) restore the 20270117100100 body of doc201_renewal_claim_approve_checked (and, if wanted, the 20261115100000
-- body of doc201_manual_record_write and the 20270121100300 body of doc201_stamp_renewal_marker; for the closers: DO-wrapped DROP FUNCTION of the
-- five-argument doc201_close_submission_already_current, then re-run the closer block of 20270107100100 and the checked-closer block of 20270117100100, and
-- recreate v_doc201_renewal_submissions WITHOUT rev: DO-wrapped DROP VIEW, then 20270202100000 with security_invoker and the grants, since CREATE OR REPLACE
-- cannot drop a column and the view must stop selecting rev BEFORE the column goes); (3) DO-wrapped DROP TRIGGER trg_drs_rev, DROP FUNCTION doc201_renewal_submissions_rev(), then ALTER
-- TABLE ... DROP COLUMN rev. The index swaps back independently (DROP INDEX uq_drs_pending, recreate WHERE status = 'pending').

SET LOCAL lock_timeout = '5s';

-- 1. Apply-time guard: refuse (nothing applied) when the widened index would not build.
DO $guard$
DECLARE
  v_pairs bigint;
BEGIN
  SELECT count(*) INTO v_pairs FROM (
    SELECT 1 FROM public.doc201_renewal_submissions
     WHERE status = 'pending' OR (status = 'approved' AND claim_id IS NOT NULL)
     GROUP BY employee_id, document_type_id
    HAVING count(*) > 1
  ) x;
  IF v_pairs > 0 THEN
    RAISE EXCEPTION 'doc201_marker_leftovers: % (employee, document type) pair(s) hold more than one pending or claimed submission; repair them first', v_pairs;
  END IF;
END
$guard$;

-- 2. The index swap, in this transaction. The DROP is DO-wrapped (a top-level DROP asks for a confirmation that never reaches the owner).
DO $swap$
BEGIN
  DROP INDEX IF EXISTS public.uq_drs_pending;
END
$swap$;

CREATE UNIQUE INDEX uq_drs_pending
  ON public.doc201_renewal_submissions (employee_id, document_type_id)
  WHERE status = 'pending' OR (status = 'approved' AND claim_id IS NOT NULL);

-- 3. rev: a constant default (metadata only, no table rewrite) + the trigger that owns it.
ALTER TABLE public.doc201_renewal_submissions ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 1;

COMMENT ON COLUMN public.doc201_renewal_submissions.rev IS
  'Row revision kept by trg_drs_rev: 1 on insert, OLD.rev + 1 on every UPDATE by any writer (a caller-set value is ignored). Writers fence an undo on the revision they created or read (submit compensation deletes: status pending AND rev = 1; reopen / revert: the rev they read; the approval claim: the loaded rev).';

CREATE OR REPLACE FUNCTION public.doc201_renewal_submissions_rev()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.rev := 1;
  ELSE
    NEW.rev := OLD.rev + 1;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_submissions_rev() IS
  'Trigger function of trg_drs_rev: forces rev = 1 on INSERT and rev = OLD.rev + 1 on every UPDATE of doc201_renewal_submissions. Trigger-only: no EXECUTE for PUBLIC, anon or authenticated.';
REVOKE ALL ON FUNCTION public.doc201_renewal_submissions_rev() FROM PUBLIC, anon, authenticated;

DO $trg$
BEGIN
  DROP TRIGGER IF EXISTS trg_drs_rev ON public.doc201_renewal_submissions;
END
$trg$;

CREATE TRIGGER trg_drs_rev
  BEFORE INSERT OR UPDATE ON public.doc201_renewal_submissions
  FOR EACH ROW EXECUTE FUNCTION public.doc201_renewal_submissions_rev();

-- 3b. v_doc201_renewal_submissions: rev APPENDED (the last definition is 20270202100000, restated verbatim). The Renewals queue reads the revision in the SAME
-- statement as the fields it shows, so the revision it later sends back (expectedRev) identifies the data the reviewer actually saw. security_invoker stays on
-- (the base table's RLS still applies to the caller); CREATE OR REPLACE keeps the grants (SELECT for authenticated and service_role, nothing for anon).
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
    r.issue_date,
    r.hard_copy_promise_id,
    r.hard_copy_promised_by,
    r.hard_copy_promise_made_at,
    r.hard_copy_promise_kind,
    r.hard_copy_collected_on,
    r.hard_copy_promiser_role,
    COALESCE(r.approved_expiry, r.proposed_expiry) AS recorded_expiry,
    r.claim_id,
    -- doc201-marker-leftovers: begin
    r.rev
    -- doc201-marker-leftovers: end
   FROM doc201_renewal_submissions r
     JOIN employees e ON e.id = r.employee_id
     LEFT JOIN detachments d ON d.id = r.detachment_id
     JOIN document_types dt ON dt.id = r.document_type_id;

-- 4. doc201_manual_record_write: the latest body (20261115100000) byte for byte, plus ONE block marked
-- "-- doc201-marker-leftovers: begin" ... "end" in its DECLARE and ONE in its delete branch. SET lines, SECURITY DEFINER, COMMENT, REVOKE / GRANT carried.

CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  -- doc201-license-writer: begin
  v_prev_writer text;
  -- doc201-license-writer: end
  -- doc201-license-proof: begin
  v_cur_gen    uuid;
  v_lesc_scan  boolean;
  -- doc201-license-proof: end
  v_op      text   := p->>'op';
  v_ids     uuid[] := COALESCE(ARRAY(SELECT jsonb_array_elements_text(p->'doc201_type_ids'))::uuid[], '{}'::uuid[]);
  v_row     jsonb  := COALESCE(p->'row', '{}'::jsonb);
  v_prev    jsonb  := COALESCE(p->'prev', '{}'::jsonb);
  v_has_file boolean := COALESCE(p->'row', '{}'::jsonb) ? 'file_path';
  v_has_b   boolean := false;
  -- doc201-marker-leftovers: begin
  v_del_marker uuid;
  v_del_status text;
  v_del_claim uuid;
  -- doc201-marker-leftovers: end
  v_b_emp   uuid;
  v_b_typ   uuid;
  v_b_exp   date;
  -- BEGIN doc201-issue-cas
  v_cas_issue boolean := v_prev ? 'issue_date';
  v_b_issue date  := (v_prev->>'issue_date')::date;
  -- END doc201-issue-cas
  -- doc201-generation: begin
  -- Generation CAS (T1): p.prev.generation (a uuid string) makes the update compare-and-swap on the record's version token; the key
  -- absent or JSON null = no check (the currently deployed app). v_new_gen is minted once for every statement of this call.
  v_cas_gen boolean := COALESCE(jsonb_typeof(v_prev->'generation') = 'string', false);
  v_b_gen   uuid    := CASE WHEN jsonb_typeof(v_prev->'generation') = 'string' THEN (v_prev->>'generation')::uuid END;
  v_new_gen uuid    := gen_random_uuid();
  -- Security License scan stamp: the licence token the scan is for (NULL = no stamp to write). See the pre-mint block below.
  v_lgen    uuid;
  v_lgen_ex date;
  -- doc201-generation: end
  v_has_a   boolean := false;
  v_a_id    uuid;
  v_a_emp   uuid;
  v_a_typ   uuid;
  v_a_exp   date;
  v_a_upd   timestamptz;
  v_a_file  text;
  v_plan    jsonb  := '[]'::jsonb;
  v_ev      jsonb;
  v_stamp   timestamptz;
  v_events  int    := 0;
  -- BEGIN doc201-event-issue-date
  -- The issue date the user typed or changed IN THIS FORM (never a database comparison): the dialog freezes issue_date_original when it
  -- opens and sends it; the row's issue date counts only when it is non-NULL and differs from that original (Add form: JSON null).
  -- Key absent (old app, any other caller) => NULL. A delete sends no row => NULL.
  v_new_issue  date  := CASE WHEN v_op IN ('insert', 'update')
                              AND p ? 'issue_date_original'
                              AND (v_row->>'issue_date') IS NOT NULL
                              AND (v_row->>'issue_date')::date IS DISTINCT FROM (p->>'issue_date_original')::date
                             THEN (v_row->>'issue_date')::date END;
  -- END doc201-event-issue-date
  -- BEGIN doc201-license-sync
  v_lesc_id    uuid;
  v_cur_lic    date;
  v_lic_synced boolean := false;
  -- END doc201-license-sync
BEGIN
  IF v_op IS NULL OR v_op NOT IN ('insert', 'update', 'delete') THEN
    RAISE EXCEPTION 'doc201_manual_record_write: invalid op' USING ERRCODE = '22023';
  END IF;

  -- BEGIN doc201-license-sync
  -- The Security License type is resolved HERE, never taken from the caller (D1). The licence is employees.license_expiry_date,
  -- not a record-backed 201 type: it is dropped from v_ids so the record-event plan below can never write a second event for it (D4).
  SELECT dt.id INTO v_lesc_id FROM public.document_types dt WHERE dt.key = 'security_license';
  IF v_op = 'update' AND v_lesc_id IS NOT NULL
     AND (v_prev->>'document_type_id')::uuid IS DISTINCT FROM (v_row->>'document_type_id')::uuid
     AND (v_lesc_id = (v_prev->>'document_type_id')::uuid OR v_lesc_id = (v_row->>'document_type_id')::uuid) THEN
    RAISE EXCEPTION 'doc201_lesc_type_change' USING ERRCODE = '22023';   -- D5: the app refuses first; defence in depth
  END IF;
  v_ids := array_remove(v_ids, v_lesc_id);

  -- END doc201-license-sync
  -- doc201-generation: begin
  -- A Security License hand save that writes a scan: the scan is stamped with the licence token IN THE RECORD STATEMENT BELOW (no second
  -- record UPDATE, so no extra audit row). When the licence expiry is about to change (the same predicate the licence sync below applies,
  -- read here without a lock) the token is the one this call mints (v_new_gen) and the sync writes it explicitly; otherwise it is the
  -- employee's CURRENT token. A race that makes the prediction wrong leaves the scan reading "old", never a false current.
  IF v_op IN ('insert', 'update') AND v_has_file AND (v_row->>'file_path') IS NOT NULL AND v_lesc_id IS NOT NULL
     AND (v_row->>'document_type_id')::uuid = v_lesc_id THEN
    SELECT em.license_expiry_date, em.license_generation INTO v_lgen_ex, v_lgen
      FROM public.employees em
     WHERE em.id = COALESCE((p->>'employee_id')::uuid, (v_prev->>'employee_id')::uuid);
    IF jsonb_typeof(p->'prev_license') = 'object'
       AND (v_row->>'expiry_date') IS NOT NULL
       AND (v_row->>'expiry_date')::date IS DISTINCT FROM (CASE WHEN v_op = 'update' THEN (v_prev->>'expiry_date')::date END)
       AND (v_row->>'expiry_date')::date IS DISTINCT FROM v_lgen_ex THEN
      v_lgen := v_new_gen;
    END IF;
  END IF;
  -- doc201-generation: end
  -- 1. The mutation. RETURNING ... INTO, its own statement; the event stamps are read afterwards (see ORDERING).
  IF v_op = 'insert' THEN
    INSERT INTO public.employee_document_records
      (employee_id, document_type_id, document_number, issue_date, expiry_date, remarks,
       -- doc201-generation: begin
       file_path, file_name, file_size, mime_type, created_by, updated_by, updated_at, generation, file_generation, file_license_generation)
       -- doc201-generation: was        file_path, file_name, file_size, mime_type, created_by, updated_by, updated_at)
       -- doc201-generation: end
    VALUES
      ((p->>'employee_id')::uuid,
       (v_row->>'document_type_id')::uuid,
       v_row->>'document_number',
       (v_row->>'issue_date')::date,
       (v_row->>'expiry_date')::date,
       v_row->>'remarks',
       CASE WHEN v_has_file THEN v_row->>'file_path' END,
       CASE WHEN v_has_file THEN v_row->>'file_name' END,
       CASE WHEN v_has_file THEN (v_row->>'file_size')::int END,
       CASE WHEN v_has_file THEN v_row->>'mime_type' END,
       (v_row->>'created_by')::uuid,
       (v_row->>'updated_by')::uuid,
       -- doc201-generation: begin
       now(),
       v_new_gen,
       CASE WHEN v_has_file AND (v_row->>'file_path') IS NOT NULL THEN v_new_gen END,
       v_lgen)
       -- doc201-generation: was        now())
       -- doc201-generation: end
    RETURNING id, employee_id, document_type_id, expiry_date, updated_at
      INTO v_a_id, v_a_emp, v_a_typ, v_a_exp, v_a_upd;
    v_has_a := FOUND;

  ELSIF v_op = 'update' THEN
    v_b_emp := (v_prev->>'employee_id')::uuid;
    v_b_typ := (v_prev->>'document_type_id')::uuid;
    v_b_exp := (v_prev->>'expiry_date')::date;
    UPDATE public.employee_document_records r
       SET document_type_id    = (v_row->>'document_type_id')::uuid,
           document_number     = v_row->>'document_number',
           issue_date          = (v_row->>'issue_date')::date,
           expiry_date         = (v_row->>'expiry_date')::date,
           remarks             = v_row->>'remarks',
           file_path           = CASE WHEN v_has_file THEN v_row->>'file_path' ELSE r.file_path END,
           file_name           = CASE WHEN v_has_file THEN v_row->>'file_name' ELSE r.file_name END,
           file_size           = CASE WHEN v_has_file THEN (v_row->>'file_size')::int ELSE r.file_size END,
           mime_type           = CASE WHEN v_has_file THEN v_row->>'mime_type' ELSE r.mime_type END,
           reminded_thresholds = CASE WHEN COALESCE((p->>'reset_reminders')::boolean, false)
                                      THEN '{}'::int[] ELSE r.reminded_thresholds END,
           guard_last_nudged_at = CASE WHEN r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid
                                       THEN NULL ELSE r.guard_last_nudged_at END,
           updated_by          = (v_row->>'updated_by')::uuid,
           -- doc201-generation: begin
           updated_at          = now(),
           -- The version moves exactly when trg_edr_generation would mint (expiry / type; issue date for undated types): the writer mints it
           -- itself so the scan it writes in the same statement can be stamped with the FINAL generation.
           generation          = CASE WHEN (r.expiry_date IS DISTINCT FROM (v_row->>'expiry_date')::date
                                      OR r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid
                                      OR (r.issue_date IS DISTINCT FROM (v_row->>'issue_date')::date
                                      AND NOT COALESCE((SELECT dt.requires_expiry FROM public.document_types dt
                                      WHERE dt.id = (v_row->>'document_type_id')::uuid), true)))
                                      THEN v_new_gen ELSE r.generation END,
           file_generation     = CASE WHEN NOT v_has_file THEN r.file_generation
                                      WHEN (v_row->>'file_path') IS NULL THEN NULL
                                      WHEN (r.expiry_date IS DISTINCT FROM (v_row->>'expiry_date')::date
                                      OR r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid
                                      OR (r.issue_date IS DISTINCT FROM (v_row->>'issue_date')::date
                                      AND NOT COALESCE((SELECT dt.requires_expiry FROM public.document_types dt
                                      WHERE dt.id = (v_row->>'document_type_id')::uuid), true)))
                                      THEN v_new_gen
                                      ELSE r.generation END,
           file_license_generation = CASE WHEN v_lgen IS NOT NULL THEN v_lgen ELSE r.file_license_generation END
           -- doc201-generation: was            updated_at          = now()
           -- doc201-generation: end
     WHERE r.id = (p->>'id')::uuid
       AND r.employee_id = v_b_emp
       AND r.document_type_id = v_b_typ
       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp
       -- BEGIN doc201-issue-cas
       AND (NOT v_cas_issue OR r.issue_date IS NOT DISTINCT FROM v_b_issue)
       -- END doc201-issue-cas
       -- doc201-generation: begin
       AND (NOT v_cas_gen OR r.generation IS NOT DISTINCT FROM v_b_gen)
       -- doc201-generation: end
       AND (r.document_type_id = (v_row->>'document_type_id')::uuid OR r.pending_renewal_id IS NULL)
    RETURNING r.id, r.employee_id, r.document_type_id, r.expiry_date, r.updated_at
      INTO v_a_id, v_a_emp, v_a_typ, v_a_exp, v_a_upd;
    v_has_a := FOUND;
    v_has_b := v_has_a;

  ELSE
    -- doc201-marker-leftovers: begin
    -- Lock first, then classify. A stamp that won the row lock first is seen as marked; a delete that wins first commits and the stamp then
    -- creates its own stub (which carries the marker). Lock order: the record row only, the same first lock the DELETE below took. A missing
    -- row keeps the already-gone answer. The submission is read FOR SHARE (record -> submission, as in doc201_marker_release_row and the stamp), so a reopen that has
    -- not committed yet makes this wait and then see the row pending. Live = pending, or approved with a claim; a marker whose submission is
    -- rejected / withdrawn / confirmed_by_import, approved with no claim, or gone, is stale and does not block the delete.
    SELECT r.pending_renewal_id INTO v_del_marker
      FROM public.employee_document_records r
     WHERE r.id = (p->>'id')::uuid
       FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('row', NULL, 'events', 0);
    END IF;
    IF v_del_marker IS NOT NULL THEN
      SELECT s.status, s.claim_id INTO v_del_status, v_del_claim
        FROM public.doc201_renewal_submissions s WHERE s.id = v_del_marker
         FOR SHARE;
      IF v_del_status = 'pending' OR (v_del_status = 'approved' AND v_del_claim IS NOT NULL) THEN
        RAISE EXCEPTION 'A renewal for this document is awaiting review — approve or reject it before deleting the document.'
          USING ERRCODE = 'P0001', DETAIL = 'doc201_pending_renewal';
      END IF;
    END IF;
    -- doc201-marker-leftovers: end
    DELETE FROM public.employee_document_records r
     WHERE r.id = (p->>'id')::uuid
    RETURNING r.id, r.employee_id, r.document_type_id, r.expiry_date, r.updated_at, r.file_path
      INTO v_a_id, v_b_emp, v_b_typ, v_b_exp, v_a_upd, v_a_file;
    v_has_b := FOUND;
  END IF;

  IF NOT v_has_a AND NOT v_has_b THEN
    RETURN jsonb_build_object('row', NULL, 'events', 0);
  END IF;

  -- 2. Which events that transition earns (mirror of planManualEditEvents). before = prev (update) / deleted row
  --    (delete) / none (insert); after = the updated or inserted row / none (delete).
  IF v_has_a AND v_has_b AND v_b_emp = v_a_emp AND v_b_typ = v_a_typ THEN
    IF v_a_typ = ANY (v_ids) AND v_b_exp IS DISTINCT FROM v_a_exp THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_a_emp, 'typ', v_a_typ, 'old', v_b_exp, 'new', v_a_exp));
    END IF;
  ELSE
    IF v_has_b AND v_b_exp IS NOT NULL AND v_b_typ = ANY (v_ids) THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_b_emp, 'typ', v_b_typ, 'old', v_b_exp, 'new', NULL));
    END IF;
    IF v_has_a AND v_a_exp IS NOT NULL AND v_a_typ = ANY (v_ids) THEN
      v_plan := v_plan || jsonb_build_array(jsonb_build_object(
        'emp', v_a_emp, 'typ', v_a_typ, 'old', NULL, 'new', v_a_exp));
    END IF;
  END IF;

  -- 3. Write them, before-side first. Each stamp is read in its own statement, after the mutation above.
  FOR v_ev IN
    SELECT t.e FROM jsonb_array_elements(v_plan) WITH ORDINALITY AS t(e, n) ORDER BY t.n
  LOOP
    SELECT greatest(clock_timestamp(), max(x.created_at) + interval '1 microsecond')
      INTO v_stamp
      FROM public.employee_document_events x
     WHERE x.employee_id = (v_ev->>'emp')::uuid
       AND x.document_type_id = (v_ev->>'typ')::uuid;

    -- BEGIN doc201-event-issue-date
    -- Only the after-side event (new NOT NULL) can carry it, and only when it is before that expiry; the before-side event of a type
    -- move and a delete have new NULL => NULL.
    INSERT INTO public.employee_document_events
      (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at)
    VALUES
      (NULL, NULL, (v_ev->>'emp')::uuid, (v_ev->>'typ')::uuid, 'manual_edit',
       (v_ev->>'old')::date, (v_ev->>'new')::date,
       CASE WHEN v_new_issue < (v_ev->>'new')::date THEN v_new_issue END, v_stamp);
    -- END doc201-event-issue-date
    v_events := v_events + 1;
  END LOOP;

  -- BEGIN doc201-license-sync
  -- 4. Licence sync (D1-D4). Lock order: the record row (mutation above), THEN the employee row, like the import and doc201_apply_renewal.
  --    Holds for the current callers' payload shapes, not for arbitrary payloads. A mismatch raises, so the record write rolls back too.
  IF v_op IN ('insert', 'update') AND v_has_a AND v_lesc_id IS NOT NULL AND v_a_typ = v_lesc_id
     AND (v_op = 'insert' OR (v_has_b AND v_b_typ = v_a_typ))
     AND v_a_exp IS NOT NULL
     AND v_a_exp IS DISTINCT FROM (CASE WHEN v_op = 'update' THEN v_b_exp END)
     AND jsonb_typeof(p->'prev_license') = 'object' THEN
    SELECT em.license_expiry_date INTO v_cur_lic
      FROM public.employees em
     WHERE em.id = v_a_emp
       FOR NO KEY UPDATE;
    IF v_a_exp IS DISTINCT FROM v_cur_lic THEN
      IF v_cur_lic IS DISTINCT FROM (p->'prev_license'->>'expiry_date')::date THEN
        RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';
      END IF;
      -- doc201-license-writer: begin
      -- Label the next statement for employees_record_license_change; restored right after. No RETURN, EXIT or handler in between: an
      -- error aborts the statement and the (sub)transaction, which rolls the label back with it.
      v_prev_writer := current_setting('doc201.license_writer', true);
      PERFORM set_config('doc201.license_writer', 'manual_record_write', true);
      -- doc201-license-writer: end
      -- doc201-generation: begin
      UPDATE public.employees SET license_expiry_date = v_a_exp,
                                  license_generation = CASE WHEN v_lgen = v_new_gen THEN v_new_gen ELSE gen_random_uuid() END
       WHERE id = v_a_emp;
      -- doc201-generation: was       UPDATE public.employees SET license_expiry_date = v_a_exp WHERE id = v_a_emp;
      -- doc201-generation: end
      -- doc201-license-writer: begin
      PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
      -- doc201-license-writer: end

      SELECT greatest(clock_timestamp(), max(x.created_at) + interval '1 microsecond')
        INTO v_stamp
        FROM public.employee_document_events x
       WHERE x.employee_id = v_a_emp
         AND x.document_type_id = v_lesc_id;

      -- BEGIN doc201-event-issue-date
      -- The single licence-sync event carries the form's issue date when it is before the new expiry.
      INSERT INTO public.employee_document_events
        (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at)
      VALUES
        (NULL, NULL, v_a_emp, v_lesc_id, 'manual_edit', v_cur_lic, v_a_exp,
         CASE WHEN v_new_issue < v_a_exp THEN v_new_issue END, v_stamp);
      -- END doc201-event-issue-date
      v_events := v_events + 1;
      v_lic_synced := true;
    END IF;
  END IF;

  -- END doc201-license-sync
  -- doc201-license-proof: begin
  -- Explicit evidence (R2-B1 / R2-B2): the record and the employee's licence are final here, so the helper records the proof only when
  -- they agree. v_lesc_scan = this call wrote a scan on a Security License record (the pre-mint condition, recomputed from variables that
  -- are visible here).
  --
  -- p.seen_license_generation (#1869 / #1871): the licence token the EDITOR saw when the dialog opened (a uuid string, or JSON null = no
  -- licence then). The app sends it only for a Security License save that writes a file, and only when it knows the token.
  --   key ABSENT (an old client, or the app did not know the token): today's call, unchanged (record expiry must equal the licence).
  --   key PRESENT, stale: the licence moved since the editor opened (an import, another admin, X -> Y -> X): the scan cannot be attributed
  --     to the licence the uploader saw, and the pre-mint above stamped it with the CURRENT token, so leaving it merely unproven would let
  --     it pass as the current licence's scan. Refuse the whole save (nothing is written; the app maps this to "reopen and retry").
  --   key PRESENT, matching, expiry-preserving save (the lagging record): proven against the EMPLOYEE's licence expiry (false).
  --   key PRESENT on an employee with NO licence and seen = JSON null: NULL = NULL, no raise; the helper finds no current token, no proof.
  --   When the licence sync ran in this call its own CAS on prev_license already guards the licence, the stamp is the token it minted, and
  --   the seen check is skipped.
  -- LOCK ORDER (R-13): record (mutation above) -> employee, like the licence sync and the scan-only writer. The import locks the employee
  -- FOR NO KEY UPDATE first (doc201_apply_import_writes, 20261109150100) and updates the records later, and the Security License record is
  -- not pre-locked there, so the deadlock window that already existed for the licence sync now covers every licence file save. A 40P01 is
  -- a definite refusal (nothing written; the app removes the uploaded object).
  IF v_has_a THEN
    v_lesc_scan := v_op IN ('insert', 'update') AND v_lesc_id IS NOT NULL AND v_a_typ = v_lesc_id
                   AND v_has_file AND (v_row->>'file_path') IS NOT NULL;
    IF v_lesc_scan AND p ? 'seen_license_generation' AND NOT v_lic_synced THEN
      SELECT em.license_generation INTO v_cur_gen FROM public.employees em WHERE em.id = v_a_emp FOR SHARE;
      IF (CASE WHEN jsonb_typeof(p->'seen_license_generation') = 'string' THEN (p->>'seen_license_generation')::uuid END)
         IS DISTINCT FROM v_cur_gen THEN
        RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';
      END IF;
      IF v_op = 'update' AND v_b_exp IS NOT DISTINCT FROM v_a_exp THEN
        PERFORM public.doc201_record_license_scan_proof(v_a_id, 'manual_record_write', false);
      ELSIF v_lgen IS NOT NULL THEN
        PERFORM public.doc201_record_license_scan_proof(v_a_id, 'manual_record_write', true);
      END IF;
    ELSIF v_lgen IS NOT NULL THEN
      PERFORM public.doc201_record_license_scan_proof(v_a_id, 'manual_record_write', true);
    END IF;
  END IF;
  -- doc201-license-proof: end
  IF v_op = 'delete' THEN
    RETURN jsonb_build_object(
      'row', jsonb_build_object('id', v_a_id, 'employee_id', v_b_emp, 'document_type_id', v_b_typ,
                                'expiry_date', v_b_exp, 'updated_at', v_a_upd, 'file_path', v_a_file),
      'events', v_events, 'license_synced', v_lic_synced);
  END IF;
  RETURN jsonb_build_object(
    'row', jsonb_build_object('id', v_a_id, 'employee_id', v_a_emp, 'document_type_id', v_a_typ,
                              'expiry_date', v_a_exp, 'updated_at', v_a_upd),
    'events', v_events, 'license_synced', v_lic_synced);
END;
$$;

COMMENT ON FUNCTION public.doc201_manual_record_write(jsonb) IS
    'Hand edit of one employee_document_records row (insert / update / delete) and its manual_edit history event(s) in ONE '
  'transaction (see 20261103120000). Event stamps are a per-employee+type high-water read AFTER the mutation, so history '
  'order follows the database''s serialization of the edits. p = {op, doc201_type_ids[], employee_id, id, prev{employee_id, '
  'document_type_id, expiry_date, issue_date?}, row{allowlisted columns}, reset_reminders}. An update is compare-and-swap on prev and '
  'returns {"row": null} when it no longer matches. An event insert that errors fails the call (never swallowed). Returns '
  '{row, events, license_synced}. Marker guard (20261104180000): an update that CHANGES the document type also misses (row null, nothing '
  'written) while the record holds a pending_renewal_id, so a renewal submission is never left on a record of another type; a '
  'same-type edit is unaffected. A type change also clears guard_last_nudged_at (a different document restarts the nudge '
  'cooldown). Licence sync (20261105140000): an insert, or a same-type update, of a Security License record (type resolved from '
  'document_types.key = security_license) whose new expiry is NOT NULL, differs from the record''s previous expiry, and arrives '
  'with p.prev_license = {expiry_date} (a JSON object; the key absent = no sync) also writes employees.license_expiry_date and ONE '
  'manual_edit event on the Security License type (old = the locked licence), unless the licence already holds that date. The '
  'record is mutated first, then the employee row is locked (FOR NO KEY UPDATE); a licence that is no longer prev_license.expiry_date '
  'RAISES doc201_license_changed (P0001), rolling the record back. A delete, a cleared date or a number-only edit never touches the '
  'licence. A type change into or out of Security License raises doc201_lesc_type_change (22023). Event issue date (20261107140000): '
  'p.issue_date_original (the issue date the form was opened with; JSON null for an Add form; the key absent = no provenance) lets the '
  'after-side event carry row.issue_date as new_issue_date when the user typed or changed it in this form and it is before the new '
  'expiry (the single licence-sync event for a Security License); a delete and the before-side event of a type move write NULL. Service '
  'role only; authorization stays in the app. Issue-date CAS (20261108140100): when p.prev has the key issue_date (a date or JSON null = expected NULL) the update also misses (row null, nothing written) unless the stored issue_date is NOT DISTINCT FROM it; the key absent keeps the previous predicate (old app, any other caller).'
  ' Generation (20261109150100): when p.prev has the key generation (a uuid string) the update also misses (row null, nothing written) unless the stored generation equals it; the key absent or JSON null = no check. The call mints one version token; an insert stores it as generation (and as file_generation when it writes a file); an update mints it exactly when the record''s expiry / type (issue date for an undated type) changes and stamps file_generation with the final generation when it writes a file; a Security License record that writes a file gets file_license_generation in the same statement (the minted token when the licence sync changes the licence, else the current license_generation).'
  ' Delete guard (20270227100200): a delete locks the record first, then refuses (P0001, MESSAGE = the sentence shown to the user, DETAIL = doc201_pending_renewal, nothing written) while the record''s pending_renewal_id names a submission that is pending or approved; a stale marker (submission rejected / withdrawn / confirmed_by_import) does not block; a missing id keeps the already-gone answer (row null, events 0).';

REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;

-- 5. doc201_renewal_claim_approve_checked: the latest body (20270117100100) plus the optional expected_rev in p_check (marked blocks). Signature, SET lines,
-- SECURITY INVOKER, COMMENT and the grants are carried.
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
  -- doc201-marker-leftovers: begin
  v_expected bigint;
  v_exp_num  numeric;
  -- doc201-marker-leftovers: end
BEGIN
  IF p_submission IS NULL OR p_actor IS NULL OR p_claim_id IS NULL OR p_expiry IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  v_norm := doc201_private.address_check_validate(p_check);
  -- doc201-marker-leftovers: begin
  -- Optional revision the approver loaded (p_check.expected_rev). Absent (an old app) = today's unfenced claim. PRESENT must be a whole JSON
  -- number in the bigint range, otherwise fail closed: never fall through to an unfenced claim.
  IF jsonb_typeof(p_check) = 'object' AND p_check ? 'expected_rev' THEN
    IF jsonb_typeof(p_check -> 'expected_rev') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'doc201_claim_bad_expected_rev' USING ERRCODE = '22023';
    END IF;
    v_exp_num := (p_check ->> 'expected_rev')::numeric;
    IF v_exp_num <> trunc(v_exp_num) OR v_exp_num < 1 OR v_exp_num > 9223372036854775807 THEN
      RAISE EXCEPTION 'doc201_claim_bad_expected_rev' USING ERRCODE = '22023';
    END IF;
    v_expected := v_exp_num::bigint;
  END IF;
  -- doc201-marker-leftovers: end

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
   WHERE s.id = p_submission AND s.status = 'pending'
     -- doc201-marker-leftovers: begin
     AND (v_expected IS NULL OR s.rev = v_expected)
     -- doc201-marker-leftovers: end
  ;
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
    -- doc201-marker-leftovers: begin
    -- The row is locked and still pending, so the only reason the guarded claim missed is the revision: it changed since the approver loaded it
    -- (a promise edit, a detachment merge, a reject + reopen). Not "already decided".
    IF v_s.status = 'pending' AND v_expected IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'rev_changed');
    END IF;
    -- doc201-marker-leftovers: end
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  -- 5. the check row, PRIVATE until apply commits; a refusal raises and rolls the claim back
  PERFORM doc201_private.address_check_store(p_submission, p_actor, p_claim_id, 'claim', v_norm, false);
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

COMMENT ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) IS
  'The approval claim (pending -> approved, claim_id, approved_expiry, decided_by, decided_at) AND the approver''s PRIVATE check row in ONE transaction. Returns {status}: ok, ok + replay (an identical redelivery of the same attempt, actor, expiry and check, expected address included; a changed expiry or expected address is already_decided), already_decided, already_applied (a pending submission whose apply already committed: it has an employee_document_events row, so only the recovery may approve it; nothing written), cancelled (a tombstone exists for p_claim_id: nothing written), not_found. Raises doc201_address_changed (the on-file address is no longer the one the approver saw) or doc201_address_check_refused (has_proposal, none_on_file, same_as_on_file, already_published) so the claim rolls back; validation errors are 22023 constants. The row is published, with its audit row, only when the winning doc201_apply_renewal commits. Lock order: employee KEY SHARE, submission, tombstone read (a later statement), claim, check row. Revision fence (20270227100200): p_check.expected_rev (optional; the revision the approver loaded) makes the claim also require rev = expected_rev; a key that is present but not a whole JSON number raises doc201_claim_bad_expected_rev (22023) instead of claiming unfenced; a miss on a still-pending row answers rev_changed (not already_decided). SECURITY INVOKER, service role only.';


REVOKE ALL ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_renewal_claim_approve_checked(uuid, uuid, uuid, date, jsonb) TO service_role;

-- 5b. doc201_close_submission_already_current: the latest body (20270107100100) plus an optional fifth argument p_expected_rev (marked blocks). The new
-- argument changes the signature, so the old four-argument function is dropped (DO-wrapped) and the new one created; every SET, SECURITY DEFINER, the COMMENT
-- and the REVOKE / GRANT are carried explicitly (hard rules h28 / h33). A call with four arguments (the old app) resolves to the new function with NULL.
DO $drop_close$
BEGIN
  DROP FUNCTION IF EXISTS public.doc201_close_submission_already_current(uuid, uuid, date, date);
END
$drop_close$;

CREATE OR REPLACE FUNCTION public.doc201_close_submission_already_current(
  p_submission_id    uuid,
  p_actor            uuid,
  p_effective_expiry date,
  p_current_expiry   date,
  -- doc201-marker-leftovers: begin
  p_expected_rev     bigint DEFAULT NULL
  -- doc201-marker-leftovers: end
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
  -- doc201-marker-leftovers: begin
  v_cur_rev    bigint;
  -- doc201-marker-leftovers: end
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
  -- doc201-marker-leftovers: begin
  SELECT s.status, s.rev INTO v_status, v_cur_rev FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;
  -- doc201-marker-leftovers: was   SELECT s.status INTO v_status FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;
  -- doc201-marker-leftovers: end
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_status <> 'pending' THEN
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;
  -- doc201-marker-leftovers: begin
  -- The revision the approver loaded (optional: NULL = today's unfenced close). A reject + reopen (or a promise edit, a detachment merge) after the
  -- approver's check leaves the row pending with the same marker and expiry, so only the revision tells that this is not the row they approved.
  IF p_expected_rev IS NOT NULL AND v_cur_rev IS DISTINCT FROM p_expected_rev THEN
    RETURN jsonb_build_object('status', 'rev_changed');
  END IF;
  -- doc201-marker-leftovers: end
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
   WHERE s.id = p_submission_id AND s.status = 'pending'
     -- doc201-marker-leftovers: begin
     AND (p_expected_rev IS NULL OR s.rev = p_expected_rev)
     -- doc201-marker-leftovers: end
  ;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    -- doc201-marker-leftovers: begin
    -- the fence (not a decision by someone else) is why the guarded claim missed when the row is still pending
    IF p_expected_rev IS NOT NULL AND EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id AND s.status = 'pending') THEN
      RETURN jsonb_build_object('status', 'rev_changed');
    END IF;
    -- doc201-marker-leftovers: end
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

COMMENT ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date, bigint) IS
  'The approval''s already_current branch as ONE transaction: marker lock K, employee FOR KEY SHARE, the record, then (#2619) the checks - a submission that is not pending is {status: already_decided}, a marker that is no longer this submission''s is {status: no_longer_holds}, a current expiry (the record''s; employees.license_expiry_date for security_license) that is not p_current_expiry is {status: changed}; the last two write and carry nothing. Then the claim (pending -> confirmed_by_import, decided_by = p_actor), the marker release (a bare five-column stub is deleted, any other record just loses its marker) and the carry of the submission''s hard-copy commitments to the record''s CURRENT generation, flagged version_check = mismatch when p_current_expiry differs from p_effective_expiry (the HR-corrected expiry, else the proposed one). With the optional p_expected_rev (the revision the approver loaded) a pending submission at any other revision answers {status: rev_changed} and nothing is written or carried; NULL = no fence. Returns {status ok|already_decided|rev_changed|no_longer_holds|changed|not_found|invalid, outcome, carry}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date, bigint) TO service_role;

-- 5c. doc201_close_already_current_checked: the latest body (20270117100100) plus the optional expected_rev of p_check, handed to the closer above (marked
-- blocks). Signature, SET lines, SECURITY INVOKER, COMMENT and the grants are carried.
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
  -- doc201-marker-leftovers: begin
  v_expected bigint;
  v_exp_num  numeric;
  -- doc201-marker-leftovers: end
BEGIN
  IF p_submission_id IS NULL OR p_actor IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'doc201_address_missing_argument' USING ERRCODE = '22023';
  END IF;
  v_norm := doc201_private.address_check_validate(p_check);
  -- doc201-marker-leftovers: begin
  -- Optional revision the approver loaded (p_check.expected_rev), the same contract as doc201_renewal_claim_approve_checked: absent = the unfenced
  -- close of today; PRESENT must be a whole JSON number in the bigint range, otherwise fail closed (never fall through to an unfenced close).
  IF jsonb_typeof(p_check) = 'object' AND p_check ? 'expected_rev' THEN
    IF jsonb_typeof(p_check -> 'expected_rev') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'doc201_claim_bad_expected_rev' USING ERRCODE = '22023';
    END IF;
    v_exp_num := (p_check ->> 'expected_rev')::numeric;
    IF v_exp_num <> trunc(v_exp_num) OR v_exp_num < 1 OR v_exp_num > 9223372036854775807 THEN
      RAISE EXCEPTION 'doc201_claim_bad_expected_rev' USING ERRCODE = '22023';
    END IF;
    v_expected := v_exp_num::bigint;
  END IF;
  -- doc201-marker-leftovers: end
  -- NOTHING is locked before the existing closer: its first lock is the marker advisory lock K, then the employee KEY SHARE, the record, the submission
  -- doc201-marker-leftovers: begin
  v_res := public.doc201_close_submission_already_current(p_submission_id, p_actor, p_effective_expiry, p_current_expiry, v_expected);
  -- doc201-marker-leftovers: was   v_res := public.doc201_close_submission_already_current(p_submission_id, p_actor, p_effective_expiry, p_current_expiry);
  -- doc201-marker-leftovers: end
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
                  -- the same date pair the winning close used (the closer answered already_decided without reading either)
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
  'doc201_close_submission_already_current (its body is carried; the optional expected_rev of p_check is handed to it, and a pending row at another revision answers {status: rev_changed} with nothing written) AND the approver''s check in ONE transaction. Returns the closer''s own result ({status ok | already_decided | no_longer_holds | changed | rev_changed | not_found | invalid, outcome, carry}); after ok a PUBLISHED check row and its one audit row are recorded; ok + replay + outcome when the closer answered already_decided and the owned row matches this attempt, actor, check (the expected address included, through the stored fingerprint) and the two expiry dates stored on the row (a changed date is already_decided). Raises doc201_address_changed / doc201_address_check_refused, rolling the close back. Takes NO lock before the closer; after it the store locks the employee row FOR SHARE (after the closer''s submission lock) before its address read. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_close_already_current_checked(uuid, uuid, uuid, date, date, jsonb) TO service_role;

-- 6. doc201_stamp_renewal_marker: the body of 20270121100300 plus ONE block (marked), the takeover of a provably stale foreign marker.
-- Signature, SECURITY DEFINER, SET lines, COMMENT, REVOKE / GRANT carried (hard rules h28 / h33).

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
  -- doc201-marker-leftovers: begin
  v_fstatus text;
  v_fclaim  uuid;
  -- doc201-marker-leftovers: end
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
  -- doc201-marker-leftovers: begin
  -- A foreign marker is taken over ONLY when it is provably stale: its submission is read FOR SHARE (record -> submission, the order used
  -- above and by doc201_marker_release_row) and is neither pending nor approved with a live claim (rejected / withdrawn / confirmed_by_import,
  -- approved with no claim, or gone). A pending or claimed submission keeps its marker: marker_taken as before.
  IF v_marker IS NOT NULL THEN
    SELECT s.status, s.claim_id INTO v_fstatus, v_fclaim
      FROM public.doc201_renewal_submissions s WHERE s.id = v_marker FOR SHARE;
    IF FOUND AND (v_fstatus = 'pending' OR (v_fstatus = 'approved' AND v_fclaim IS NOT NULL)) THEN
      RETURN 'marker_taken';
    END IF;
  END IF;
  -- doc201-marker-leftovers: end

  UPDATE public.employee_document_records r SET pending_renewal_id = p_submission WHERE r.id = v_rec;
  RETURN 'stamped';
END;
$$;

COMMENT ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) IS
  'Stamps a PENDING renewal submission''s marker on its (employee, type) record in one transaction (#2664): takes the marker lock K, the employee row (key share), the record (no key update), then reads the submission FOR SHARE and writes only while it is pending and the marker is free, its own, or a provably stale foreign one (its submission is not pending and not approved with a live claim; read FOR SHARE) (inserts a bare stub when no record exists). Outcomes: stamped / already_stamped / not_pending / marker_taken / not_found. Writes nothing for a decided submission and never overwrites a live submission''s marker. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_stamp_renewal_marker(uuid, uuid) TO service_role;
