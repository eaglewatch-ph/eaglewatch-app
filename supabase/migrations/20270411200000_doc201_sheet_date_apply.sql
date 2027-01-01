-- 201 files: one upload of HR's tracker sheet also loads the sheet's new expiry dates, before the originals are marked (#595).
--
-- WHAT. doc201_sheet_date_apply: ONE paper (guard x document) takes the sheet's expiry, in one transaction. The record write goes
-- through doc201_manual_record_write_as (version check + history; a record is created when the app has none), the reminder tiers the
-- new date has already crossed are stamped (a bulk load sends no flood of notices), a current 'received' receipt of the original is
-- carried to the new record version and the doc201_tracker_dates mark is written. It refuses, writing nothing, what the sheet must
-- never overwrite: anything after a newer upload was saved, a guard who has left, a date of an approved renewal, a pending
-- renewal, an "app is right" answer about the same two dates, and a date on or before the issue date. It does not close the To
-- check line: the sync that ends the upload does.
-- doc201_sheet_original_receive: the upload marks ONE original received through doc201_record_hard_copy, unless a newer upload was
-- saved after its preview (same rule as the dates, checked in the same transaction as the write), the guard has left, or a receipt
-- of this version has been undone.
-- doc201_sheet_upload_originals: one row per upload that has started recording originals. From then on the upload writes no date: a
-- signed date item that answered "held" stays replayable, and its hold can go away without the record version moving.
-- LOCKS, both functions: the sync's key, then this upload's key (shared for a date, exclusive for the first original), then rows.
--
-- ROLLOUT. Additive. It goes live BEFORE the code merges: the upload calls these functions.
--
-- PRE-CHECK (read-only). to_regprocedure of public.doc201_sheet_date_apply(uuid,text,uuid,date,date,integer[],uuid,uuid,bigint) and of
--   public.doc201_sheet_original_receive(uuid,text,date,text,uuid,date,uuid,uuid,bigint) is null; to_regprocedure of
--   public.doc201_record_hard_copy(uuid,text,text,date,text,uuid,bigint,bigint,uuid,date,uuid), and to_regclass of
--   public.doc201_sheet_checks, of public.doc201_sheet_check_syncs and of public.doc201_tracker_dates, is not null; to_regclass of
--   public.doc201_sheet_upload_originals is null.
-- EFFECT (read-only). Both functions are SECURITY DEFINER, search_path=public, EXECUTE for service_role only. The table has RLS on,
--   no policy, and no privilege but SELECT for service_role.
-- BACKOUT (roll the code back first). DROP FUNCTION public.doc201_sheet_date_apply(uuid, text, uuid, date, date, integer[], uuid, uuid, bigint);
--   DROP FUNCTION public.doc201_sheet_original_receive(uuid, text, date, text, uuid, date, uuid, uuid, bigint);
--   DROP TABLE public.doc201_sheet_upload_originals.

-- table-grant-ok: doc201_sheet_upload_originals — no session role holds any privilege and there is no policy: service_role may only read it, and only the SECURITY DEFINER functions below write it.
CREATE TABLE IF NOT EXISTS public.doc201_sheet_upload_originals (
  import_id  uuid        PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  actor      uuid
);

COMMENT ON TABLE public.doc201_sheet_upload_originals IS
  'One row per tracker sheet upload that has started recording originals (#595): that upload writes no more dates. Service role only; written by doc201_sheet_original_receive, read by doc201_sheet_date_apply.';

ALTER TABLE public.doc201_sheet_upload_originals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doc201_sheet_upload_originals FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc201_sheet_upload_originals TO service_role;

-- status: 'ok' | 'already' (the record holds the sheet date: a repeat of a call that landed) | 'stale' (the record or the guard moved
-- since the preview, or this upload has started recording originals) | 'superseded' (another upload synced since the preview) |
-- 'pending_renewal' | 'approved_renewal' | 'app_right' | 'before_issue' | 'not_allowed' (not a document the tracker sheet carries).
-- Only 'ok' writes, and only 'ok' answers 'generation', the record version it made.
-- p_expected_generation and p_expected_expiry are what the preview read, both null = no record. p_import_id is this upload;
-- p_seen_sync is the highest doc201_sheet_check_syncs.id at its preview (null = not read).
CREATE OR REPLACE FUNCTION public.doc201_sheet_date_apply(
  p_employee_id uuid, p_doc_key text, p_expected_generation uuid, p_expected_expiry date, p_sheet_expiry date,
  p_reminded_thresholds int[], p_actor uuid, p_import_id uuid, p_seen_sync bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_type     uuid;
  v_line     record;
  v_record   record;
  v_exists   boolean;
  v_approved date;
  v_receipt  record;
  v_status   text;
  v_row      jsonb;
  v_result   jsonb;
BEGIN
  -- an expected date without a version would switch the writer's version check off
  IF p_employee_id IS NULL OR p_doc_key IS NULL OR p_sheet_expiry IS NULL OR p_reminded_thresholds IS NULL OR p_actor IS NULL
     OR p_import_id IS NULL
     OR (p_expected_expiry IS NOT NULL AND p_expected_generation IS NULL) THEN
    RAISE EXCEPTION 'doc201_sheet_date_apply: invalid arguments' USING ERRCODE = '22023';
  END IF;
  -- the documents of the originals upload (ORIGINALS_DOC_KEYS)
  IF NOT (p_doc_key = ANY (ARRAY['drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance'])) THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;
  SELECT t.id INTO v_type FROM public.document_types t WHERE t.key = p_doc_key;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  -- the checks after a lock wait need a fresh snapshot per statement: a kept one would miss what committed during the wait
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'doc201_sheet_date_apply_isolation' USING ERRCODE = 'P0001';
  END IF;
  -- an older upload must not put its dates back over a newer one: the sync's own key, shared and taken before any row lock, then
  -- the sync's own rule. A sync either committed before this and is seen here, or waits for this write.
  PERFORM pg_advisory_xact_lock_shared(hashtext('ew_doc201_sheet_checks_sync'));
  -- A p_seen_sync above every sync was never read at a preview. The server signs the number it gives each preview (previewing again
  -- is a new upload, which is allowed); this is the second line: an impossible number is refused.
  IF p_seen_sync > COALESCE((SELECT max(s.id) FROM public.doc201_sheet_check_syncs s), 0)
     OR EXISTS (SELECT 1 FROM public.doc201_sheet_check_syncs s WHERE s.import_id <> p_import_id AND s.id > COALESCE(p_seen_sync, 0)) THEN
    RETURN jsonb_build_object('status', 'superseded');
  END IF;
  -- once this upload has started recording originals its dates are closed. The upload's key, shared, so its dates still run side
  -- by side; then the table, in its own statement: a first original that held the key has committed and is seen.
  PERFORM pg_advisory_xact_lock_shared(hashtext('ew_doc201_sheet_upload:' || p_import_id::text));
  IF EXISTS (SELECT 1 FROM public.doc201_sheet_upload_originals o WHERE o.import_id = p_import_id) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  -- locks: the open To check line (may not exist), the record (the writers' order: record first), this paper's renewals, the
  -- guard, then the hard-copy ledger
  SELECT c.decision, c.sheet_expiry, c.app_expiry INTO v_line
    FROM public.doc201_sheet_checks c
   WHERE c.employee_id = p_employee_id AND c.doc_key = p_doc_key AND c.closed_at IS NULL
     FOR UPDATE;
  SELECT r.id, r.document_number, r.issue_date, r.expiry_date, r.remarks, r.generation INTO v_record
    FROM public.employee_document_records r
   WHERE r.employee_id = p_employee_id AND r.document_type_id = v_type
     FOR UPDATE;
  v_exists := FOUND;

  IF v_record.expiry_date = p_sheet_expiry THEN
    RETURN jsonb_build_object('status', 'already');
  END IF;
  IF v_exists IS DISTINCT FROM (p_expected_generation IS NOT NULL)
     OR v_record.generation IS DISTINCT FROM p_expected_generation
     OR v_record.expiry_date IS DISTINCT FROM p_expected_expiry THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  -- a reopen or an approval's claim changes one of these rows, so it waits for this write
  PERFORM 1 FROM public.doc201_renewal_submissions s
    WHERE s.employee_id = p_employee_id AND s.document_type_id = v_type
    ORDER BY s.id
      FOR SHARE;
  -- the guard, FOR UPDATE: a new renewal's foreign key check takes KEY SHARE, so it has committed (and is seen below) or waits
  -- for this write; the status cannot change either. Some writers take the guard before the record or a renewal and would now
  -- wait on us while we wait on them: from here this call gives up (the item is sent again) before deadlock detection (1 s)
  -- can pick the other side.
  PERFORM set_config('lock_timeout', '500ms', true);
  SELECT e.status INTO v_status FROM public.employees e WHERE e.id = p_employee_id FOR UPDATE;
  -- the statuses the preview treats as left (EMPLOYEE_INACTIVE_STATUSES)
  IF NOT FOUND OR v_status = ANY (ARRAY['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s
              WHERE s.employee_id = p_employee_id AND s.document_type_id = v_type
                AND (s.status = 'pending' OR (s.status = 'approved' AND s.claim_id IS NOT NULL))) THEN
    RETURN jsonb_build_object('status', 'pending_renewal');
  END IF;
  -- the date HR approved (corrected, else as proposed) of the latest approval: kept, whether the sheet's is earlier or later
  SELECT COALESCE(s.approved_expiry, s.proposed_expiry) INTO v_approved
    FROM public.doc201_renewal_submissions s
   WHERE s.employee_id = p_employee_id AND s.document_type_id = v_type AND s.status = 'approved'
   ORDER BY s.decided_at DESC NULLS LAST, s.id DESC
   LIMIT 1;
  IF v_record.expiry_date = v_approved THEN
    RETURN jsonb_build_object('status', 'approved_renewal');
  END IF;
  IF v_line.decision = 'app_right' AND v_line.sheet_expiry = p_sheet_expiry
     AND v_line.app_expiry IS NOT DISTINCT FROM v_record.expiry_date THEN
    RETURN jsonb_build_object('status', 'app_right');
  END IF;
  -- the issue date is kept: a document must not come to expire on or before it
  IF v_record.issue_date >= p_sheet_expiry THEN
    RETURN jsonb_build_object('status', 'before_issue');
  END IF;

  -- the ledger's lock comes after the row locks; the receipt is read before the write moves the record version
  PERFORM public.doc201_hard_copy_lock(p_employee_id, p_doc_key);
  SELECT l.id, l.action, l.for_generation INTO v_receipt FROM public.doc201_hard_copy_latest(p_employee_id, p_doc_key) l;

  -- no file keys, so a scan is kept
  v_row := jsonb_build_object('document_type_id', v_type, 'document_number', v_record.document_number,
                              'issue_date', v_record.issue_date, 'expiry_date', p_sheet_expiry,
                              'remarks', v_record.remarks, 'updated_by', p_actor);
  BEGIN
    v_result := public.doc201_manual_record_write_as(jsonb_build_object(
      'op', CASE WHEN v_exists THEN 'update' ELSE 'insert' END,
      'id', v_record.id,
      'employee_id', p_employee_id,
      'doc201_type_ids', (SELECT COALESCE(jsonb_agg(t.id), '[]'::jsonb) FROM public.document_types t WHERE t.key = ANY (public.doc201_doc_keys())),
      'prev', jsonb_build_object('employee_id', p_employee_id, 'document_type_id', v_type,
                                 'expiry_date', v_record.expiry_date, 'generation', p_expected_generation),
      'row', CASE WHEN v_exists THEN v_row ELSE v_row || jsonb_build_object('created_by', p_actor) END
    ), p_actor);
  EXCEPTION WHEN unique_violation THEN
    IF v_exists THEN
      RAISE;
    END IF;
    -- someone else created the record since the preview
    RETURN jsonb_build_object('status', 'stale');
  END;
  IF jsonb_typeof(v_result->'row') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  -- not a column the version trigger watches: the version does not move again
  UPDATE public.employee_document_records d
     SET reminded_thresholds = p_reminded_thresholds
   WHERE d.employee_id = p_employee_id AND d.document_type_id = v_type
     AND d.reminded_thresholds IS DISTINCT FROM p_reminded_thresholds;

  -- a received original stays received: one new row bound to the new version (as doc201_carry_rows)
  IF v_receipt.action = 'received' AND v_receipt.for_generation = p_expected_generation THEN
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, received_on, note, carried_from_id, recorded_by)
    SELECT h.employee_id, h.document_type_id, h.doc_key, d.id, d.generation, h.action, h.received_on, h.note, h.id, h.recorded_by
      FROM public.doc201_hard_copy_receipts h
      JOIN public.employee_document_records d ON d.id = v_record.id
     WHERE h.id = v_receipt.id AND d.generation IS DISTINCT FROM p_expected_generation
    ON CONFLICT (carried_from_id) DO NOTHING;
  END IF;

  INSERT INTO public.doc201_tracker_dates (employee_id, document_type_id, expiry, replaced_expiry, batch_id, marked_at)
  VALUES (p_employee_id, v_type, p_sheet_expiry, v_record.expiry_date, NULL, now())
  ON CONFLICT (employee_id, document_type_id) DO UPDATE
     SET expiry = excluded.expiry, replaced_expiry = excluded.replaced_expiry, batch_id = excluded.batch_id, marked_at = excluded.marked_at;

  -- the version this write made: the upload marks the original for it and for no later one
  RETURN jsonb_build_object('status', 'ok', 'generation',
    (SELECT d.generation FROM public.employee_document_records d WHERE d.employee_id = p_employee_id AND d.document_type_id = v_type));
END;
$$;

REVOKE ALL ON FUNCTION public.doc201_sheet_date_apply(uuid, text, uuid, date, date, int[], uuid, uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_date_apply(uuid, text, uuid, date, date, int[], uuid, uuid, bigint) TO service_role;

COMMENT ON FUNCTION public.doc201_sheet_date_apply(uuid, text, uuid, date, date, int[], uuid, uuid, bigint) IS
  'One paper of the tracker sheet upload (#595): the sheet''s expiry replaces the app''s (or creates the record), with the reminder tiers already crossed, the received receipt carried over and the tracker-date mark. Refuses anything once another upload synced after this preview, a guard who has left, a date of an approved renewal, a pending renewal, an "app is right" answer about the same two dates and a date on or before the issue date, and anything once this upload has started recording originals. Service role only.';

CREATE OR REPLACE FUNCTION public.doc201_sheet_original_receive(
  p_employee_id uuid, p_doc_key text, p_received_on date, p_note text, p_expected_generation uuid, p_today date, p_actor uuid,
  p_import_id uuid, p_seen_sync bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_status  text;
  v_receipt record;
BEGIN
  IF p_import_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'doc201_sheet_original_receive: invalid arguments' USING ERRCODE = '22023';
  END IF;
  -- as in doc201_sheet_date_apply: the checks after a lock wait need a fresh snapshot per statement
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'doc201_sheet_original_receive_isolation' USING ERRCODE = 'P0001';
  END IF;
  -- as in doc201_sheet_date_apply: the sync's key first, before the writer's ledger lock, then the same rule
  PERFORM pg_advisory_xact_lock_shared(hashtext('ew_doc201_sheet_checks_sync'));
  IF p_seen_sync > COALESCE((SELECT max(s.id) FROM public.doc201_sheet_check_syncs s), 0)
     OR EXISTS (SELECT 1 FROM public.doc201_sheet_check_syncs s WHERE s.import_id <> p_import_id AND s.id > COALESCE(p_seen_sync, 0)) THEN
    RETURN jsonb_build_object('status', 'superseded');
  END IF;
  -- the upload's first original closes its dates (doc201_sheet_date_apply). The upload's key, exclusive, waits for dates of this
  -- upload still in flight and makes later ones wait for this commit. A call that rolls back leaves no row.
  IF NOT EXISTS (SELECT 1 FROM public.doc201_sheet_upload_originals o WHERE o.import_id = p_import_id) THEN
    PERFORM pg_advisory_xact_lock(hashtext('ew_doc201_sheet_upload:' || p_import_id::text));
    INSERT INTO public.doc201_sheet_upload_originals (import_id, actor) VALUES (p_import_id, p_actor)
    ON CONFLICT (import_id) DO NOTHING;
  END IF;
  -- a guard who has left since the preview gets no receipt (the statuses of doc201_sheet_date_apply). FOR SHARE: the status cannot
  -- change before this commits. Guard, then ledger lock, as there; no ledger writer locks a guard after that lock.
  SELECT e.status INTO v_status FROM public.employees e WHERE e.id = p_employee_id FOR SHARE;
  IF NOT FOUND OR v_status = ANY (ARRAY['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  -- a receipt of this version undone since the preview stays undone (the writer reads it as no receipt, which is expected below)
  PERFORM public.doc201_hard_copy_lock(p_employee_id, p_doc_key);
  SELECT l.action, l.for_generation INTO v_receipt FROM public.doc201_hard_copy_latest(p_employee_id, p_doc_key) l;
  IF v_receipt.action = 'cleared' AND v_receipt.for_generation = p_expected_generation THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  -- nothing received yet (no expected receipt): one that appeared since the preview answers 'stale'
  RETURN public.doc201_record_hard_copy(p_employee_id, p_doc_key, 'received', p_received_on, p_note, p_expected_generation,
                                        NULL, NULL, p_actor, p_today, NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.doc201_sheet_original_receive(uuid, text, date, text, uuid, date, uuid, uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_original_receive(uuid, text, date, text, uuid, date, uuid, uuid, bigint) TO service_role;

COMMENT ON FUNCTION public.doc201_sheet_original_receive(uuid, text, date, text, uuid, date, uuid, uuid, bigint) IS
  'One original of the tracker sheet upload (#595): doc201_record_hard_copy with action received for the current version, unless another upload synced after this preview (superseded), or the guard has left or a receipt of this version was undone (stale); neither writes a receipt. A call that gets past the sync rule closes the upload''s dates. Service role only.';
