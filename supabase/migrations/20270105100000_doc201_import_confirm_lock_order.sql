-- doc201_apply_import_writes: renewal confirmations take the record locks FIRST (#2560 item 1).
--
-- WHAT. Two functions. (A) doc201_clear_renewal_marker, NEW (#2621, review item R1-B2): see the block at the end of this file.
--       (B) one function restated whole from 20261115100000 (its latest definition): doc201_apply_import_writes. Only the marked
-- "doc201-import-lock-order" blocks, one DECLARE line, the result key and the COMMENT differ; every SET (search_path = public,
-- statement_timeout = 120s), SECURITY DEFINER, and the REVOKE / GRANT are carried.
--   1. Step 2's lock statement covers, in ONE ORDER BY r.id FOR NO KEY UPDATE statement, the recordWrites keys (as before) UNION the
--      record of each confirm submission derived from the submission's (employee, document type) UNION any record whose marker
--      already points at a confirm submission.
--   2. Step 5 keeps today's order (submission UPDATE, marker clear, carries) but the marker clear is
--      UPDATE ... WHERE id IN (SELECT ... WHERE pending_renewal_id = ANY(confirm ids) FOR NO KEY UPDATE SKIP LOCKED): rows locked in
--      step 2 are ours and are never skipped, a row another transaction holds is skipped and never waited on.
--   3. The result gains markersSkipped (rows still pointing at a confirm submission after the clear; 0 on the normal path) and
--      confirmedIds (the ids of the call's confirm list that stand confirmed_by_import; [] without a confirm list).
--      app/dashboard/admin/deployment/expiring-files/import/actions.ts logs a constant message with the count when it is > 0.
--
-- WHY. The confirmation-only chunk (lib/doc201/commit-writes.ts) used to take submission -> record (step 5 UPDATEd the submission, then
-- cleared markers on records it never locked), the inverse of doc201_close_submission_already_current (record NO KEY UPDATE ->
-- submission, 20261109150100) and of the canonical writer order record (id order) -> employee (id order) -> submission -> hard-copy
-- advisory (doc201_apply_renewal). Two concurrent transactions on one submission deadlocked (40P01). Step 3 (employee locks) is
-- unchanged on purpose: widening it to the confirm submissions' employees adds waits on up to 200 employees for no benefit, since the
-- carry's generation read is serially equivalent. doc201_carry_on_close / doc201_carry_rows lock only the submission (FOR SHARE) and the
-- hard-copy advisory key (checked 2026-11-27), so no record or employee lock is missed by steps 2 and 3.
--
-- ACCEPTED RESIDUALS.
--   * A skipped marker (a row another transaction held at the instant of the clear) is NOT self-healing: performRenewalSubmit refuses
--     any non-null pending_renewal_id, and the 14-day cap only applies to the posting verdict. The caller therefore replays the same
--     confirmation call once when markersSkipped > 0, with its confirm list cut to confirmedIds (step 2 then waits for and locks the
--     marked row before any submission lock, and step 5 clears it; those submissions are no longer pending, so nothing is confirmed or
--     carried twice) and logs the count only if a marker is still skipped after the replay. A submission that was not confirmed (rejected
--     after staging) is not in confirmedIds, so a reopen between the two calls is not confirmed by the replay; it is confirmed when Finish
--     replays the plan, as on any replay.
--   * A record created after step 2 (a stub inserted by reopen's stampPendingMarker, a separate committed transaction) is not locked
--     here; a reopen stamp that waits on step 2 lands after this commit. Same class as #2619 (renewal marker ownership).
--   * doc201_close_submission_already_current keeps its four-field stub rule; safe because it holds the record lock (noted in #2619).
--   * HR delete (deleteEmployee, a single PostgREST DELETE: employee row, then the FK cascade onto employee_document_records) takes
--     employee -> record, the inverse of doc201_manual_license_write with source_record (record FOR SHARE -> employee) and of this
--     import (records -> employees). Accepted, not reordered (reordering means a SECURITY DEFINER delete RPC re-implementing every
--     gate of deleteEmployee): one side gets 40P01, nothing is half-written, and both callers show a fixed retry text. Proven by the
--     e4 arms of scripts/sql-arms/20270105100000-doc201-import-confirm-lock-order.mjs.
--
-- BACKOUT. Re-run the CREATE OR REPLACE FUNCTION public.doc201_apply_import_writes block of 20261115100000 (the prior definition,
-- prosrc md5 6acf829a898d0881bfa7ea4c6cf2ca27 as that file defines it) with its COMMENT; the REVOKE / GRANT here are the same as there.
--
-- RELEASE (also doc201_clear_renewal_marker: new, nothing to diff; verify its ACL is service_role only and proconfig = {search_path=public}): owner's explicit go needed before this reaches prod. Before applying, read prod's md5(prosrc) / proconfig / ACL of
-- doc201_apply_import_writes: md5 6acf829a... means prod still holds the 20261115100000 body this file restates; anything else, stop
-- and diff. Apply with apply_migration (never db push), dry run first inside begin; ... rollback;, then verify the EFFECT:
-- pg_proc.prosrc contains 'doc201-import-lock-order' and 'SKIP LOCKED', proconfig = {search_path=public, statement_timeout=120s},
-- EXECUTE for service_role only. Migration first, then merge (the old caller ignores the new result key).

CREATE OR REPLACE FUNCTION public.doc201_apply_import_writes(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  -- doc201-license-writer: begin
  v_prev_writer text;
  -- doc201-license-writer: end
  v_batch     uuid        := (p->>'batchId')::uuid;
  v_claimed   timestamptz := (p->>'claimedAt')::timestamptz;
  v_user      uuid        := (p->>'userId')::uuid;
  v_lesc      uuid        := NULLIF(p->>'lescTypeId', '')::uuid;
  v_status    text;
  v_plan_set  boolean;
  v_started   timestamptz;
  v_applied   int := 0;
  v_already   int := 0;
  v_skipped   int := 0;
  v_missing   int := 0;
  v_events    int := 0;
  v_confirmed int := 0;
  v_markers_skipped int := 0;
  n_applied int; n_already int; n_skipped int; n_missing int; n_events int;
  -- doc201-carry: begin
  v_conf_ids  uuid[];
  v_conf_id   uuid;
  v_import_confirmed uuid[] := '{}'::uuid[];   -- the ids of p.confirmSubmissionIds that stand confirmed_by_import after step 5 (this call's or an earlier one's)
  v_confirm_all uuid[];   -- every id of p.confirmSubmissionIds (the ones this call is asked to close, pending or not)
  -- doc201-carry: end
BEGIN
  -- 1. Fence + serialize. The row lock makes any two calls for one batch (a stale attempt past its lease and its
  --    takeover) run one after the other, so the NOT EXISTS event dedupe below cannot race. A batch that is no
  --    longer in preview is the "already committed" case; everything else that fails the claim is "claim lost":
  --    no row, no staged plan (Discard clears it together with the claim stamp), or a different claim stamp.
  SELECT b.status, b.commit_plan IS NOT NULL, b.commit_started_at
    INTO v_status, v_plan_set, v_started
    FROM public.doc201_import_batches b
   WHERE b.id = v_batch
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;
  IF v_status <> 'preview' THEN
    RAISE EXCEPTION 'doc201_batch_committed' USING ERRCODE = 'P0001';
  END IF;
  IF NOT v_plan_set OR v_started IS DISTINCT FROM v_claimed THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Record writes. Lock the target rows first (consistent id order; NO KEY UPDATE is what an UPDATE of a
  --    non-key column takes, and it does not block FK inserts that reference the row) so that what is classified
  --    below is still true when it is written, even against a concurrent admin edit.
  -- doc201-import-lock-order: begin
  --    The SAME statement also locks the records of the submissions step 5 confirms (#2560), so every record lock of the call is taken
  --    here, in id order, BEFORE any submission lock: record -> employee -> submission -> hard-copy advisory, the writers' canonical
  --    order (doc201_apply_renewal, doc201_close_submission_already_current). Step 5 used to lock the submission first and then wait
  --    for a record the closer already held while the closer waited for that submission: a lock cycle (40P01). Three sources, all
  --    in ONE ORDER BY r.id statement: (a) the recordWrites keys; (b) the record of each confirm submission, DERIVED FROM THE
  --    SUBMISSION (employee, document type), not from the marker, which can be stamped between statements; (c) any record whose
  --    marker already points at a confirm submission (a hand type change can leave it on another type). The submissions are read here
  --    without a lock (a plain snapshot read); they are locked in step 5, after the records and employees.
  v_confirm_all := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(
                           CASE WHEN jsonb_typeof(p->'confirmSubmissionIds') = 'array' THEN p->'confirmSubmissionIds' ELSE '[]'::jsonb END) x);
  PERFORM 1
     FROM public.employee_document_records r
    WHERE (r.employee_id, r.document_type_id) IN (
            SELECT (w->>'employeeId')::uuid, (w->>'documentTypeId')::uuid
              FROM jsonb_array_elements(COALESCE(p->'recordWrites', '[]'::jsonb)) w)
       OR (r.employee_id, r.document_type_id) IN (
            SELECT s.employee_id, s.document_type_id
              FROM public.doc201_renewal_submissions s
             WHERE s.id = ANY (v_confirm_all))
       OR r.pending_renewal_id = ANY (v_confirm_all)
    ORDER BY r.id
      FOR NO KEY UPDATE;
  -- doc201-import-lock-order: end

  --    Outcomes:
  --      insert, no row            -> applied (row created)
  --      insert, row holds target  -> already (nothing written; it is our own earlier write)
  --      insert, row holds other   -> skipped (created or changed by someone else since staging; left as is)
  --      update, prevExpiry KEY ABSENT (plan staged by an older deploy): unconditional UPDATE -> applied, or
  --                                   missing when no row matched (not counted as skipped, like the old path)
  --      update, row holds target  -> already (re-applies the patch, see the function comment)
  --      update, row holds prev    -> applied
  --      update, anything else / no row -> skipped
  --    The bound event is written for applied and already (and for a legacy update even when no row matched,
  --    exactly as the old commit did), at most once per (batch, employee, type).
  WITH w AS (
    SELECT (e->>'employeeId')::uuid        AS emp,
           (e->>'documentTypeId')::uuid    AS typ,
           (e->>'expiry')::date            AS expiry,
           e->>'op'                        AS op,
           CASE WHEN jsonb_typeof(e->'remindedThresholds') = 'array'
                THEN ARRAY(SELECT jsonb_array_elements_text(e->'remindedThresholds'))::int[]
                ELSE '{}'::int[] END       AS rt,
           (e ? 'prevExpiry')              AS has_prev,
           (e->>'prevExpiry')::date        AS prev,
           CASE WHEN jsonb_typeof(e->'event') = 'object' THEN e->'event' END AS ev
      FROM jsonb_array_elements(COALESCE(p->'recordWrites', '[]'::jsonb)) e
  ),
  ins AS (
    INSERT INTO public.employee_document_records
      (employee_id, document_type_id, expiry_date, reminded_thresholds, created_by, updated_by)
    SELECT w.emp, w.typ, w.expiry, w.rt, v_user, v_user FROM w WHERE w.op = 'insert'
    ON CONFLICT (employee_id, document_type_id) DO NOTHING
    RETURNING employee_id, document_type_id
  ),
  cur AS (
    SELECT w.*, (r.id IS NOT NULL) AS has_row, r.expiry_date AS cur_exp
      FROM w
      LEFT JOIN public.employee_document_records r ON r.employee_id = w.emp AND r.document_type_id = w.typ
  ),
  cls AS (
    SELECT cur.*,
           CASE
             WHEN cur.op = 'insert' THEN
               CASE WHEN EXISTS (SELECT 1 FROM ins WHERE ins.employee_id = cur.emp AND ins.document_type_id = cur.typ) THEN 'applied'
                    WHEN cur.has_row AND cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
                    ELSE 'skipped' END
             WHEN NOT cur.has_row THEN CASE WHEN cur.has_prev THEN 'skipped' ELSE 'missing' END
             WHEN NOT cur.has_prev THEN 'applied'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.prev THEN 'applied'
             ELSE 'skipped'
           END AS outcome
      FROM cur
  ),
  upd AS (
    UPDATE public.employee_document_records r
       SET expiry_date = cls.expiry, reminded_thresholds = cls.rt, updated_by = v_user, updated_at = now()
      FROM cls
     WHERE cls.op = 'update' AND cls.outcome IN ('applied', 'already')
       AND r.employee_id = cls.emp AND r.document_type_id = cls.typ
    RETURNING r.id
  ),
  evs AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (cls.emp, cls.typ)
           v_batch, cls.emp, cls.typ, cls.ev->>'kind', (cls.ev->>'oldExpiry')::date, (cls.ev->>'newExpiry')::date
      FROM cls
     WHERE cls.ev IS NOT NULL AND cls.outcome <> 'skipped'
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = cls.emp AND x.document_type_id = cls.typ)
    RETURNING id
  )
  SELECT count(*) FILTER (WHERE outcome = 'applied'),
         count(*) FILTER (WHERE outcome = 'already'),
         count(*) FILTER (WHERE outcome = 'skipped'),
         count(*) FILTER (WHERE outcome = 'missing'),
         (SELECT count(*) FROM evs)
    INTO n_applied, n_already, n_skipped, n_missing, n_events
    FROM cls;
  v_applied := v_applied + n_applied; v_already := v_already + n_already; v_skipped := v_skipped + n_skipped; v_missing := v_missing + n_missing;
  v_events := v_events + n_events;

  -- 3. Licence writes (employees.license_expiry_date; the licence is not an employee_document_records row).
  --    Same outcomes, keyed by employee id. The bound event's type is its own documentTypeId, else the
  --    batch's LESC type (lescTypeId); an event with neither cannot be stored and is dropped.
  PERFORM 1
     FROM public.employees em
    WHERE em.id IN (SELECT (w->>'employeeId')::uuid FROM jsonb_array_elements(COALESCE(p->'licenseWrites', '[]'::jsonb)) w)
    ORDER BY em.id
      FOR NO KEY UPDATE;

  -- doc201-license-writer: begin
  -- Label the next statement for employees_record_license_change; restored right after. No RETURN, EXIT or handler in between: an
  -- error aborts the statement and the (sub)transaction, which rolls the label back with it.
  v_prev_writer := current_setting('doc201.license_writer', true);
  PERFORM set_config('doc201.license_writer', 'import', true);
  -- doc201-license-writer: end
  WITH w AS (
    SELECT (e->>'employeeId')::uuid        AS emp,
           (e->>'expiry')::date            AS expiry,
           (e ? 'prevExpiry')              AS has_prev,
           (e->>'prevExpiry')::date        AS prev,
           CASE WHEN jsonb_typeof(e->'event') = 'object' THEN e->'event' END AS ev
      FROM jsonb_array_elements(COALESCE(p->'licenseWrites', '[]'::jsonb)) e
  ),
  cur AS (
    SELECT w.*, (em.id IS NOT NULL) AS has_row, em.license_expiry_date AS cur_exp
      FROM w LEFT JOIN public.employees em ON em.id = w.emp
  ),
  cls AS (
    SELECT cur.*,
           CASE
             WHEN NOT cur.has_row THEN CASE WHEN cur.has_prev THEN 'skipped' ELSE 'missing' END
             WHEN NOT cur.has_prev THEN 'applied'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.prev THEN 'applied'
             ELSE 'skipped'
           END AS outcome
      FROM cur
  ),
  upd AS (
    UPDATE public.employees em
       SET license_expiry_date = cls.expiry
      FROM cls
     WHERE cls.outcome IN ('applied', 'already') AND em.id = cls.emp
    RETURNING em.id
  ),
  evs AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (cls.emp, COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc))
           v_batch, cls.emp, COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc),
           cls.ev->>'kind', (cls.ev->>'oldExpiry')::date, (cls.ev->>'newExpiry')::date
      FROM cls
     WHERE cls.ev IS NOT NULL AND cls.outcome <> 'skipped'
       AND COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc) IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = cls.emp
                          AND x.document_type_id = COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc))
    RETURNING id
  )
  SELECT count(*) FILTER (WHERE outcome = 'applied'),
         count(*) FILTER (WHERE outcome = 'already'),
         count(*) FILTER (WHERE outcome = 'skipped'),
         count(*) FILTER (WHERE outcome = 'missing'),
         (SELECT count(*) FROM evs)
    INTO n_applied, n_already, n_skipped, n_missing, n_events
    FROM cls;
  -- doc201-license-writer: begin
  PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
  -- doc201-license-writer: end
  v_applied := v_applied + n_applied; v_already := v_already + n_already; v_skipped := v_skipped + n_skipped; v_missing := v_missing + n_missing;
  v_events := v_events + n_events;

  -- 4. Unbound events: plan events with no write for their key (a newly_expired on an unchanged date).
  --    Idempotent per (batch, employee, type).
  WITH ev AS (
    SELECT (e->>'employeeId')::uuid AS emp, (e->>'documentTypeId')::uuid AS typ, e->>'kind' AS kind,
           (e->>'oldExpiry')::date AS old_expiry, (e->>'newExpiry')::date AS new_expiry
      FROM jsonb_array_elements(COALESCE(p->'events', '[]'::jsonb)) e
  ),
  ins AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (ev.emp, ev.typ) v_batch, ev.emp, ev.typ, ev.kind, ev.old_expiry, ev.new_expiry
      FROM ev
     WHERE NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = ev.emp AND x.document_type_id = ev.typ)
    RETURNING id
  )
  SELECT count(*) INTO n_events FROM ins;
  v_events := v_events + n_events;

  -- 5. Renewal confirmations, under the same fence: HR's file confirmed these pending submissions - close them
  --    and clear their markers on the records. The same two statements the old commit ran.
  IF jsonb_typeof(p->'confirmSubmissionIds') = 'array' AND jsonb_array_length(p->'confirmSubmissionIds') > 0 THEN
    WITH conf AS (
      UPDATE public.doc201_renewal_submissions s
         SET status = 'confirmed_by_import', decided_at = now(), updated_at = now()
       WHERE s.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x)
         AND s.status = 'pending'
      RETURNING s.id
    )
    -- doc201-carry: begin
    SELECT count(*), array_agg(conf.id ORDER BY conf.id) INTO v_confirmed, v_conf_ids FROM conf;
    -- doc201-carry: was     SELECT count(*) INTO v_confirmed FROM conf;
    -- doc201-carry: end
    -- doc201-import-lock-order: begin
    -- The marker clear never WAITS for a record lock (a wait here is the submission -> record half of the cycle). Rows locked in step 2
    -- are ours and are never skipped; a row another transaction holds at this instant is skipped and keeps its marker, counted below
    -- as markersSkipped and logged by the caller. Was:
    --   UPDATE public.employee_document_records r SET pending_renewal_id = NULL
    --    WHERE r.pending_renewal_id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x);
    UPDATE public.employee_document_records r
       SET pending_renewal_id = NULL
     WHERE r.id IN (SELECT m.id FROM public.employee_document_records m
                     WHERE m.pending_renewal_id = ANY (v_confirm_all)
                       FOR NO KEY UPDATE SKIP LOCKED);
    SELECT count(*) INTO v_markers_skipped FROM public.employee_document_records r WHERE r.pending_renewal_id = ANY (v_confirm_all);
    -- Returned so the caller's replay of a skipped marker can be scoped to what the import confirmed (a rejected submission HR reopens
    -- between the two calls is pending again, and a replay of the whole list would confirm it).
    v_import_confirmed := ARRAY(SELECT s.id FROM public.doc201_renewal_submissions s
                                 WHERE s.id = ANY (v_confirm_all) AND s.status = 'confirmed_by_import' ORDER BY s.id);
    -- doc201-import-lock-order: end
    -- doc201-carry: begin
    -- R6-2 / R9-1 / R8-2: the closed submissions' hard-copy commitments follow the paper to the record's current generation (the one the
    -- writes above, or an earlier call of this commit, minted -- or the unchanged one when the date did not move), flagged
    -- version_check = mismatch when the record's expiry is not the submission's proposed expiry. Only the submissions THIS call closed:
    -- a replay finds none pending, so a re-commit of the same file adds nothing. Id order = a consistent advisory-lock order.
    FOREACH v_conf_id IN ARRAY COALESCE(v_conf_ids, '{}'::uuid[]) LOOP
      PERFORM public.doc201_carry_on_close(v_conf_id);
    END LOOP;
    -- doc201-carry: end
  END IF;

  RETURN jsonb_build_object(
    'applied', v_applied, 'already', v_already, 'skipped', v_skipped, 'missing', v_missing,
    'eventsInserted', v_events, 'confirmed', v_confirmed, 'markersSkipped', v_markers_skipped,
    'confirmedIds', to_jsonb(v_import_confirmed));
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_import_writes(jsonb) IS
  'Atomic writer for one chunk of a 201 import commit (see 20261031090000): record writes, licence writes and their '
  'history events in ONE transaction, fenced on the batch claim. p = {batchId, claimedAt, userId, lescTypeId, '
  'recordWrites[], licenseWrites[], events[], confirmSubmissionIds[]}; each write carries {employeeId, documentTypeId, '
  'expiry, op, remindedThresholds, prevExpiry (key ABSENT = legacy unconditional update), event{kind,oldExpiry,newExpiry}}. '
  'Raises doc201_claim_lost (no staged plan, wrong claim stamp, missing batch) or doc201_batch_committed (status <> preview). '
  'Returns {applied, already, skipped, missing, eventsInserted, confirmed, markersSkipped, confirmedIds}. '
  'THE ALREADY RULE - do not "fix" it: a row that holds the planned target counts as OUR earlier write (applied by an '
  'attempt that died or was replayed), so it keeps or gets its event and an update is re-stamped with the same patch, '
  'exactly as the old commit''s expiryStillMatches filter did. Only a row holding NEITHER the old nor the target value '
  'is skipped, and a skipped row never gets an event from this call. Events are never deleted by the commit: a stored '
  'event proves its write landed, and the write and its event are one transaction, so an admin edit after a crash can '
  'no longer separate them. Legacy plans (no prevExpiry key) stay unconditional and write their event even when no row '
  'matched. Service role only.'
  ' Carry (20261109150100 section 4b): every submission this call closes as confirmed_by_import has its hard-copy commitments carried to the record''s current generation after the writes (doc201_carry_on_close), flagged version_check = mismatch when the record''s expiry differs from the submission''s proposed expiry; a replay carries nothing twice.'
  ' Lock order (20270105100000, #2560): every record this call touches - the recordWrites keys, the record of each confirm submission (derived from the submission) and any record whose marker points at one - is locked in ONE ORDER BY id statement before the employees and the submissions; the marker clear takes FOR NO KEY UPDATE SKIP LOCKED and never waits, so a row another transaction holds keeps its stale marker and is returned as markersSkipped (the caller logs the count).';

REVOKE ALL ON FUNCTION public.doc201_apply_import_writes(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_import_writes(jsonb) TO service_role;

-- ---- (A) doc201_clear_renewal_marker: the reject/withdraw cleanup, refused while the submission is pending (#2621 R1-B2) ----------
-- WHY. rejectRenewal commits the status change BEFORE it cleans up, and reopenRenewal can move the same submission back to pending
-- and re-stamp its own id as the marker in between. The old cleanup (two PostgREST statements) matched only the marker id, so a
-- cleanup (first pass or retry) that ran after a reopen deleted the reopened stub or cleared its marker. A client call cannot
-- filter on another table's column, hence this function: it checks the submission's status under a row lock.
-- LOCK ORDER (canonical, record -> submission): the record is locked FOR NO KEY UPDATE first, then the submission FOR SHARE with
-- the status test. A reopen's claim UPDATE in flight makes the FOR SHARE wait, and READ COMMITTED re-tests status on the committed
-- row, so the cleanup becomes a no-op; a reopen that claims after our lock waits until we finish and its stampPendingMarker then
-- re-stamps or re-creates the stub (it already handles a record deleted under it). The record's five user-entered columns are
-- re-checked by the DELETE itself (a proof save that fills the stub first keeps the record; only the marker is cleared).
-- RETURNS the number of records deleted or cleared (0 = nothing to do: no record carries the marker, or the submission is pending
-- or gone). Service role only (the caller is lib/doc201/renewal-server.ts with the admin client).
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
  v_n integer;
BEGIN
  -- employee and document type of a submission never change: a plain read is enough
  SELECT s.employee_id, s.document_type_id INTO v_emp, v_type
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT r.id INTO v_rec
    FROM public.employee_document_records r
   WHERE r.employee_id = v_emp AND r.document_type_id = v_type AND r.pending_renewal_id = p_submission
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM 1 FROM public.doc201_renewal_submissions s WHERE s.id = p_submission AND s.status <> 'pending' FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;

  DELETE FROM public.employee_document_records r
   WHERE r.id = v_rec AND r.pending_renewal_id = p_submission
     AND r.expiry_date IS NULL AND r.file_path IS NULL AND r.document_number IS NULL AND r.issue_date IS NULL AND r.remarks IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN RETURN v_n; END IF;

  UPDATE public.employee_document_records r SET pending_renewal_id = NULL
   WHERE r.id = v_rec AND r.pending_renewal_id = p_submission;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.doc201_clear_renewal_marker(uuid) IS
  'Reject/withdraw cleanup for one renewal submission (#2621 R1-B2): deletes the record when it is a bare stub carrying this '
  'submission''s marker (the five user-entered columns all NULL), else clears the marker; does NOTHING while the submission is '
  'pending (a reopen won the race) or gone. Locks the record (FOR NO KEY UPDATE) then the submission (FOR SHARE). Returns rows '
  'deleted or cleared. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_clear_renewal_marker(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_clear_renewal_marker(uuid) TO service_role;
