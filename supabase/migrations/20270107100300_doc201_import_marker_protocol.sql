-- doc201_apply_import_writes: step 5 becomes doc201_import_confirm_step; the import takes the renewal marker locks first (#2619 PR-1 of 3, also #2629).
--
-- WHAT. One function restated whole from 20270105100000 (its latest definition). Only the marked "doc201-marker" blocks differ (the unused v_conf_ids /
-- v_conf_id declarations stay so every other byte is the prior body); SECURITY DEFINER, SET search_path = public, SET statement_timeout = '120s', the
-- license-writer label and the REVOKE / GRANT are carried. (1) doc201_import_marker_locks right after the batch fence. (2) Step 2's lock statement also
-- covers p.clearMarkerSubmissionIds. (3) Step 5 is one call to doc201_import_confirm_step (20270107100200). (4) The result adds skippedMarkerIds and
-- fenceSkipped and KEEPS confirmedIds / markersSkipped (the deployed caller reads them, so the old app on this body is safe).
-- WHY. #2629 (a rejected submission's skipped marker was dropped by the retry), an approved submission's marker cleared mid-copy, and a replay confirming
-- a submission HR reopened after staging. See 20270107100000 / 20270107100200.
--
-- PRIOR BODY (PRE-CHECK on production before applying; the live-db guard cannot read a file over 300 lines: owner applies it with a typed go, dry run first
-- inside begin; ... rollback;, never db push): select md5(prosrc) from pg_proc where oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure;
--   -- must equal 42d4674c99f652a7cc803eaf3206d7f1 (the function body of 20270105100000_doc201_import_confirm_lock_order.sql; the parity test computes it
--   -- from that file). A mismatch = STOP. Effect: prosrc contains 'doc201_import_confirm_step', proconfig {search_path=public, statement_timeout=120s},
--   -- EXECUTE for service_role only. Needs 20270107100000 and 20270107100200 first.
-- BACKOUT: newest-first only (plan 5.5): re-run the 20270105100000 import block; the helpers stay, unused.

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
  -- doc201-marker: begin
  v_skipped_ids uuid[] := '{}'::uuid[];   -- skippedMarkerIds of step 5 (doc201_import_confirm_step)
  v_fence_skipped int := 0;
  v_cs jsonb;
  -- doc201-marker: end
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
  -- doc201-marker: begin

  -- K(employee, type) for every listed submission (confirm and clear-only), ascending, BEFORE any record / employee / submission lock of this
  -- transaction (rule M: nothing that holds a row lock ever waits for K). Only the batch row above is held. #2619.
  PERFORM public.doc201_import_marker_locks(p);
  -- doc201-marker: end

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
  -- doc201-marker: begin
  -- a clear-only call (p.clearMarkerSubmissionIds, the #2629 replay) locks the same three sources for its ids; step 5 receives its own copy of the lists
  v_confirm_all := v_confirm_all || ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(
                           CASE WHEN jsonb_typeof(p->'clearMarkerSubmissionIds') = 'array' THEN p->'clearMarkerSubmissionIds' ELSE '[]'::jsonb END) x);
  -- doc201-marker: end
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

  -- doc201-marker: begin
  -- 5. Renewal confirmations: moved whole into doc201_import_confirm_step (20270107100200), which adds the staging fence, the status-aware marker
  --    clear and the clear-only mode. Same transaction, same locks (K and the records were taken above), same carry.
  v_cs := public.doc201_import_confirm_step(p);
  v_confirmed := (v_cs->>'confirmed')::int;
  v_markers_skipped := (v_cs->>'markersSkipped')::int;
  v_import_confirmed := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(v_cs->'confirmedIds') x);
  v_skipped_ids := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(v_cs->'skippedMarkerIds') x);
  v_fence_skipped := (v_cs->>'fenceSkipped')::int;
  -- doc201-marker: end

  RETURN jsonb_build_object(
    'applied', v_applied, 'already', v_already, 'skipped', v_skipped, 'missing', v_missing,
    'eventsInserted', v_events, 'confirmed', v_confirmed, 'markersSkipped', v_markers_skipped,
    -- doc201-marker: begin
    'confirmedIds', to_jsonb(v_import_confirmed), 'skippedMarkerIds', to_jsonb(v_skipped_ids), 'fenceSkipped', v_fence_skipped);
    -- doc201-marker: was     'confirmedIds', to_jsonb(v_import_confirmed));
    -- doc201-marker: end
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_import_writes(jsonb) IS
  'Atomic writer for one chunk of a 201 import commit (see 20261031090000): record writes, licence writes and their '
  'history events in ONE transaction, fenced on the batch claim. p = {batchId, claimedAt, userId, lescTypeId, '
  'recordWrites[], licenseWrites[], events[], confirmSubmissionIds[]}; each write carries {employeeId, documentTypeId, '
  'expiry, op, remindedThresholds, prevExpiry (key ABSENT = legacy unconditional update), event{kind,oldExpiry,newExpiry}}. '
  'Raises doc201_claim_lost (no staged plan, wrong claim stamp, missing batch) or doc201_batch_committed (status <> preview). '
  'Returns {applied, already, skipped, missing, eventsInserted, confirmed, markersSkipped, confirmedIds, skippedMarkerIds, fenceSkipped}. '
  'THE ALREADY RULE - do not "fix" it: a row that holds the planned target counts as OUR earlier write (applied by an '
  'attempt that died or was replayed), so it keeps or gets its event and an update is re-stamped with the same patch, '
  'exactly as the old commit''s expiryStillMatches filter did. Only a row holding NEITHER the old nor the target value '
  'is skipped, and a skipped row never gets an event from this call. Events are never deleted by the commit: a stored '
  'event proves its write landed, and the write and its event are one transaction, so an admin edit after a crash can '
  'no longer separate them. Legacy plans (no prevExpiry key) stay unconditional and write their event even when no row '
  'matched. Service role only.'
  ' Carry (20261109150100 section 4b): every submission this call closes as confirmed_by_import has its hard-copy commitments carried to the record''s current generation after the writes (doc201_carry_on_close), flagged version_check = mismatch when the record''s expiry differs from the submission''s proposed expiry; a replay carries nothing twice.'
  ' Lock order (20270105100000, #2560): every record this call touches - the recordWrites keys, the record of each confirm submission (derived from the submission) and any record whose marker points at one - is locked in ONE ORDER BY id statement before the employees and the submissions; the marker clear takes FOR NO KEY UPDATE SKIP LOCKED and never waits, so a row another transaction holds keeps its stale marker and is returned as markersSkipped (the caller logs the count).'
  ' Marker protocol (20270107100300, #2619): takes the marker lock K for every listed submission before any other lock (doc201_import_marker_locks); step 5 is doc201_import_confirm_step: confirmSubmissionFences ({id: updated_at}) skips a submission that moved since staging (fenceSkipped), a pending or approved submission keeps its marker, clearMarkerSubmissionIds is a clear-only replay, and skippedMarkerIds names the clear-eligible markers still in place. confirmedIds keeps its meaning for the deployed caller.';

REVOKE ALL ON FUNCTION public.doc201_apply_import_writes(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_import_writes(jsonb) TO service_role;
