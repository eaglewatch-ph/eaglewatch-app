-- 201 files audit, "To check" list (#596): a paper where HR's tracker sheet and the app disagree stays listed until settled.
--
-- WHAT. (1) doc201_sheet_checks: one OPEN line per guard x document, closed rows kept. (2) doc201_sheet_checks_sync: one upload of the
-- sheet = one sync in one transaction; lines that no longer disagree close, papers the sheet did not cover are left alone. Nothing is
-- written when a record the upload found not differing moved since it read it (plan again), or for an upload older than one already synced:
-- (3) doc201_sheet_check_syncs, one row per sync, append-only. (4) doc201_sheet_check_accept ("the sheet is right", expiry_differs only): the record write
-- (doc201_manual_record_write_as: version check + history), the doc201_tracker_dates mark (#593) and the close, together; a current
-- 'received' receipt of the original is carried to the new record version.
-- (5) doc201_sheet_check_keep_app ("the app is right", about the two dates the person was shown): the line stays open until a later
-- upload agrees.
--
-- ROLLOUT. Additive; nothing deployed reads it. doc201_tracker_dates comes from 20270322100100 (#593): it is named only inside the
-- accept body, so this file replays without it, but apply that one first (accept fails with 42P01, nothing written, until then).
--
-- PRE-CHECK (read-only). to_regclass of public.doc201_sheet_checks and of public.doc201_sheet_check_syncs is null. EFFECT (read-only).
--   RLS on, no policy, no anon / authenticated privilege on either table; the three functions are SECURITY DEFINER,
--   search_path=public, EXECUTE for service_role only.
-- BACKOUT (roll the code back first). DROP the three functions, then both tables.
--
-- No foreign keys on purpose (as the hard-copy ledger): nothing here may block an employee delete; the sync closes such lines as 'gone'.

-- table-grant-ok: doc201_sheet_checks — no session role holds any privilege and there is no policy: the app reads it as service_role after its own gate, and only the SECURITY DEFINER functions below write it.
CREATE TABLE IF NOT EXISTS public.doc201_sheet_checks (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id      uuid        NOT NULL,
  document_type_id uuid        NOT NULL,
  doc_key          text        NOT NULL,
  reason           text        NOT NULL CHECK (reason IN ('expiry_differs', 'before_issue', 'verify_expiry', 'doubted',
                                 'expiry_misfit', 'unreadable_date', 'original_in_future', 'name_differs')),
  sheet_expiry     date,
  sheet_original_date date,
  app_expiry       date,                    -- at the last upload, or at a later "app is right"; the list shows the record's current date
  import_id        uuid        NOT NULL,    -- the last upload that listed it
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  decision         text        CHECK (decision IN ('app_right')),
  decided_by       uuid,
  decided_at       timestamptz,
  closed_at        timestamptz,
  closed_reason    text        CHECK (closed_reason IN ('agreed', 'sheet_right', 'gone')),
  CONSTRAINT doc201_sheet_checks_closed_pair CHECK ((closed_at IS NULL) = (closed_reason IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS doc201_sheet_checks_open_uq ON public.doc201_sheet_checks (employee_id, doc_key) WHERE closed_at IS NULL;

COMMENT ON TABLE public.doc201_sheet_checks IS
  'Papers where HR''s tracker sheet and the app disagree (#596): one open line (closed_at null) per employee and document. decision app_right = waiting for HR to correct the sheet. Service role only; written by the doc201_sheet_check* functions.';

ALTER TABLE public.doc201_sheet_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doc201_sheet_checks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc201_sheet_checks TO service_role;

-- table-grant-ok: doc201_sheet_check_syncs — no session role holds any privilege and there is no policy: the app reads it as service_role after its own gate, and only doc201_sheet_checks_sync (SECURITY DEFINER) writes it.
CREATE TABLE IF NOT EXISTS public.doc201_sheet_check_syncs (
  id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id uuid        NOT NULL,
  actor     uuid        NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.doc201_sheet_check_syncs IS
  'One row per tracker sheet sync of the To check list (#596), append-only: an upload previewed before another upload synced writes nothing. Service role only; written by doc201_sheet_checks_sync.';

ALTER TABLE public.doc201_sheet_check_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doc201_sheet_check_syncs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc201_sheet_check_syncs TO service_role;

-- p_rows: the papers that disagree [{employee_id, doc_key, reason, sheet_expiry, sheet_original_date, app_expiry}]; p_scope: every
-- {employee_id, doc_key, app_expiry} the sheet covered, app_expiry = the record's date the upload read (null = none); p_seen_sync:
-- the highest doc201_sheet_check_syncs.id when this file was previewed (null = not read).
-- status: 'ok' | 'superseded' (another upload synced since that preview) | 'moved' (a paper in p_scope and not in p_rows, with or
-- without an open line, no longer holds the date the upload read: plan again). Only 'ok' writes.
CREATE OR REPLACE FUNCTION public.doc201_sheet_checks_sync(p_import_id uuid, p_rows jsonb, p_scope jsonb, p_actor uuid, p_seen_sync bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
AS $$
DECLARE
  v_closing bigint[];
  v_opened  integer;
  v_updated integer;
  v_agreed  integer;
  v_gone    integer;
BEGIN
  IF p_import_id IS NULL OR p_actor IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_typeof(p_scope) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'doc201_sheet_checks_sync: invalid arguments' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_rows) AS r(doc_key text)
              WHERE NOT EXISTS (SELECT 1 FROM public.document_types t WHERE t.key = r.doc_key)) THEN
    RAISE EXCEPTION 'doc201_sheet_checks_sync: unknown document' USING ERRCODE = '22023';
  END IF;
  -- one upload at a time: two syncs never interleave their upserts and closes
  PERFORM pg_advisory_xact_lock(hashtext('ew_doc201_sheet_checks_sync'));
  -- a retry of an older upload must not undo a newer one; a retry of this same upload is allowed
  IF EXISTS (SELECT 1 FROM public.doc201_sheet_check_syncs s WHERE s.import_id <> p_import_id AND s.id > COALESCE(p_seen_sync, 0)) THEN
    RETURN jsonb_build_object('status', 'superseded');
  END IF;

  -- The lines about to close as agreed: they, then their records, stay locked until commit (the accept's order: line, record).
  SELECT array_agg(l.id) INTO v_closing
    FROM (SELECT c.id FROM public.doc201_sheet_checks c
           WHERE c.closed_at IS NULL
             AND EXISTS (SELECT 1 FROM jsonb_to_recordset(p_scope) AS s(employee_id uuid, doc_key text)
                          WHERE s.employee_id = c.employee_id AND s.doc_key = c.doc_key)
             AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_rows) AS r(employee_id uuid, doc_key text)
                              WHERE r.employee_id = c.employee_id AND r.doc_key = c.doc_key)
           ORDER BY c.id
             FOR UPDATE) l;
  PERFORM 1 FROM public.employee_document_records r
     JOIN public.doc201_sheet_checks c ON c.employee_id = r.employee_id AND c.document_type_id = r.document_type_id
    WHERE c.id = ANY (v_closing)
    ORDER BY r.id
      FOR SHARE OF r;
  -- the upload compared the sheet with this date: a record edited since then has not been compared, open line or not (an accept
  -- may just have closed it). Papers in p_rows are listed anyway, and one the plan could not match has no app date: not compared.
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_scope) AS s(employee_id uuid, doc_key text, app_expiry date)
               JOIN public.document_types t ON t.key = s.doc_key
               LEFT JOIN public.employee_document_records r
                 ON r.employee_id = s.employee_id AND r.document_type_id = t.id
              WHERE NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_rows) AS x(employee_id uuid, doc_key text)
                                 WHERE x.employee_id = s.employee_id AND x.doc_key = s.doc_key)
                AND r.expiry_date IS DISTINCT FROM s.app_expiry) THEN
    RETURN jsonb_build_object('status', 'moved');
  END IF;

  -- two sheet rows for one paper: the first listed wins
  WITH incoming AS (
    SELECT DISTINCT ON (x.employee_id, x.doc_key)
           x.employee_id, t.id AS document_type_id, x.doc_key, x.reason, x.sheet_expiry, x.sheet_original_date, x.app_expiry
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(item, ord)
     CROSS JOIN LATERAL jsonb_to_record(e.item)
           AS x(employee_id uuid, doc_key text, reason text, sheet_expiry date, sheet_original_date date, app_expiry date)
      JOIN public.document_types t ON t.key = x.doc_key
     WHERE EXISTS (SELECT 1 FROM public.employees em WHERE em.id = x.employee_id)
     ORDER BY x.employee_id, x.doc_key, e.ord
  ), written AS (
    INSERT INTO public.doc201_sheet_checks AS c
      (employee_id, document_type_id, doc_key, reason, sheet_expiry, sheet_original_date, app_expiry, import_id)
    SELECT i.employee_id, i.document_type_id, i.doc_key, i.reason, i.sheet_expiry, i.sheet_original_date, i.app_expiry, p_import_id
      FROM incoming i
    ON CONFLICT (employee_id, doc_key) WHERE closed_at IS NULL DO UPDATE
       SET reason = excluded.reason, sheet_expiry = excluded.sheet_expiry, sheet_original_date = excluded.sheet_original_date,
           app_expiry = excluded.app_expiry, import_id = excluded.import_id, last_seen_at = now(),
           -- "the app is right" was said about these two dates: a change of either asks again
           decision   = CASE WHEN (c.sheet_expiry, c.app_expiry) IS DISTINCT FROM (excluded.sheet_expiry, excluded.app_expiry) THEN NULL ELSE c.decision END,
           decided_by = CASE WHEN (c.sheet_expiry, c.app_expiry) IS DISTINCT FROM (excluded.sheet_expiry, excluded.app_expiry) THEN NULL ELSE c.decided_by END,
           decided_at = CASE WHEN (c.sheet_expiry, c.app_expiry) IS DISTINCT FROM (excluded.sheet_expiry, excluded.app_expiry) THEN NULL ELSE c.decided_at END
     WHERE (c.reason, c.sheet_expiry, c.sheet_original_date, c.app_expiry, c.import_id)
           IS DISTINCT FROM (excluded.reason, excluded.sheet_expiry, excluded.sheet_original_date, excluded.app_expiry, excluded.import_id)
    RETURNING (c.xmax = 0) AS inserted
  )
  SELECT count(*) FILTER (WHERE w.inserted), count(*) FILTER (WHERE NOT w.inserted) INTO v_opened, v_updated FROM written w;

  UPDATE public.doc201_sheet_checks c
     SET closed_at = now(), closed_reason = 'agreed'
   WHERE c.id = ANY (v_closing);
  GET DIAGNOSTICS v_agreed = ROW_COUNT;

  UPDATE public.doc201_sheet_checks c
     SET closed_at = now(), closed_reason = 'gone'
   WHERE c.closed_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.employees em WHERE em.id = c.employee_id);
  GET DIAGNOSTICS v_gone = ROW_COUNT;

  INSERT INTO public.doc201_sheet_check_syncs (import_id, actor) VALUES (p_import_id, p_actor);
  RETURN jsonb_build_object('status', 'ok', 'opened', v_opened, 'updated', v_updated, 'agreed', v_agreed, 'gone', v_gone);
END;
$$;

-- status: 'ok' | 'stale' (the record moved since the list was read) | 'sheet_moved' (a newer upload replaced the sheet date the person
-- was shown; compared under the line lock) | 'closed' (the line is no longer open) | 'not_allowed'.
-- Only 'ok' writes anything.
CREATE OR REPLACE FUNCTION public.doc201_sheet_check_accept(p_check_id bigint, p_expected_generation uuid, p_expected_sheet_expiry date, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_line    public.doc201_sheet_checks%ROWTYPE;
  v_record  record;
  v_receipt record;
  v_result  jsonb;
BEGIN
  -- a null generation would switch the writer's version check off
  IF p_check_id IS NULL OR p_expected_generation IS NULL OR p_expected_sheet_expiry IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'doc201_sheet_check_accept: invalid arguments' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_line FROM public.doc201_sheet_checks c WHERE c.id = p_check_id FOR UPDATE;
  IF NOT FOUND OR v_line.closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  IF v_line.reason <> 'expiry_differs' OR v_line.sheet_expiry IS NULL OR NOT (v_line.doc_key = ANY (public.doc201_doc_keys())) THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  IF v_line.sheet_expiry <> p_expected_sheet_expiry THEN
    RETURN jsonb_build_object('status', 'sheet_moved');
  END IF;

  -- employee row then record row, the writer's own order; the record lock keeps the number / remarks carried over below current
  PERFORM 1 FROM public.employees e WHERE e.id = v_line.employee_id FOR KEY SHARE;
  SELECT r.id, r.document_number, r.issue_date, r.expiry_date, r.remarks INTO v_record
    FROM public.employee_document_records r
   WHERE r.employee_id = v_line.employee_id AND r.document_type_id = v_line.document_type_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  -- the issue date is kept: a document must not come to expire on or before it
  IF v_record.issue_date IS NOT NULL AND v_line.sheet_expiry <= v_record.issue_date THEN
    RETURN jsonb_build_object('status', 'not_allowed');
  END IF;

  -- the ledger's lock comes after the row locks; the receipt is read before the write moves the record version
  PERFORM public.doc201_hard_copy_lock(v_line.employee_id, v_line.doc_key);
  SELECT l.id, l.action, l.for_generation INTO v_receipt FROM public.doc201_hard_copy_latest(v_line.employee_id, v_line.doc_key) l;

  -- the payload of the app's own edit (upsertDocumentRecord): only the expiry changes; no file keys, so the scan is kept
  v_result := public.doc201_manual_record_write_as(jsonb_build_object(
    'op', 'update',
    'id', v_record.id,
    'doc201_type_ids', (SELECT COALESCE(jsonb_agg(t.id), '[]'::jsonb) FROM public.document_types t WHERE t.key = ANY (public.doc201_doc_keys())),
    'prev', jsonb_build_object('employee_id', v_line.employee_id, 'document_type_id', v_line.document_type_id,
                               'expiry_date', v_record.expiry_date, 'generation', p_expected_generation),
    'row', jsonb_build_object('document_type_id', v_line.document_type_id, 'document_number', v_record.document_number,
                              'issue_date', v_record.issue_date, 'expiry_date', v_line.sheet_expiry,
                              'remarks', v_record.remarks, 'updated_by', p_actor),
    'reset_reminders', v_record.expiry_date IS NULL OR v_line.sheet_expiry > v_record.expiry_date
  ), p_actor);
  IF jsonb_typeof(v_result->'row') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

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
  VALUES (v_line.employee_id, v_line.document_type_id, v_line.sheet_expiry, v_record.expiry_date, NULL, now())
  ON CONFLICT (employee_id, document_type_id) DO UPDATE
     SET expiry = excluded.expiry, replaced_expiry = excluded.replaced_expiry, batch_id = excluded.batch_id, marked_at = excluded.marked_at;

  UPDATE public.doc201_sheet_checks c
     SET closed_at = now(), closed_reason = 'sheet_right', decision = NULL, decided_by = p_actor, decided_at = now()
   WHERE c.id = p_check_id;
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

-- status: 'ok' | 'closed' | 'sheet_moved' (the line's sheet date is not the one the person was shown) | 'stale' (nor is the record's
-- expiry). Only 'ok' writes: the answer, and the app date it was about. A repeat about the same date keeps the first decider.
CREATE OR REPLACE FUNCTION public.doc201_sheet_check_keep_app(p_check_id bigint, p_expected_sheet_expiry date, p_expected_app_expiry date, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_line public.doc201_sheet_checks%ROWTYPE;
  v_app  date;
BEGIN
  -- either date may be null: the sheet or the record can hold none
  IF p_check_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'doc201_sheet_check_keep_app: invalid arguments' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_line FROM public.doc201_sheet_checks c WHERE c.id = p_check_id FOR UPDATE;
  IF NOT FOUND OR v_line.closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  IF v_line.sheet_expiry IS DISTINCT FROM p_expected_sheet_expiry THEN
    RETURN jsonb_build_object('status', 'sheet_moved');
  END IF;
  SELECT r.expiry_date INTO v_app
    FROM public.employee_document_records r
   WHERE r.employee_id = v_line.employee_id AND r.document_type_id = v_line.document_type_id
     FOR SHARE;
  IF v_app IS DISTINCT FROM p_expected_app_expiry THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF v_line.decision IS DISTINCT FROM 'app_right' OR v_line.app_expiry IS DISTINCT FROM v_app THEN
    UPDATE public.doc201_sheet_checks c
       SET decision = 'app_right', decided_by = p_actor, decided_at = now(), app_expiry = v_app
     WHERE c.id = p_check_id;
  END IF;
  RETURN jsonb_build_object('status', 'ok');
END;
$$;

COMMENT ON FUNCTION public.doc201_sheet_checks_sync(uuid, jsonb, jsonb, uuid, bigint) IS
  'One upload of HR''s tracker sheet against doc201_sheet_checks (#596): upserts the disagreeing papers, closes as agreed the open lines in scope that no longer disagree, leaves the rest; writes nothing when another upload synced since this one was previewed, or when the record of a paper in scope and not listed as differing moved since the upload read it. Repeating the latest upload changes no line. Service role only.';
COMMENT ON FUNCTION public.doc201_sheet_check_accept(bigint, uuid, date, uuid) IS
  '"The sheet is right" for one expiry_differs line (#596): record write with version check, carried received receipt, tracker-date mark and close in one transaction. Service role only.';
COMMENT ON FUNCTION public.doc201_sheet_check_keep_app(bigint, date, date, uuid) IS
  '"The app is right" for one open line (#596), about the two dates shown: records the decision and that app date; the line stays open. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_sheet_checks_sync(uuid, jsonb, jsonb, uuid, bigint)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.doc201_sheet_check_accept(bigint, uuid, date, uuid)          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.doc201_sheet_check_keep_app(bigint, date, date, uuid)        FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_checks_sync(uuid, jsonb, jsonb, uuid, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_check_accept(bigint, uuid, date, uuid)        TO service_role;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_check_keep_app(bigint, date, date, uuid)      TO service_role;
