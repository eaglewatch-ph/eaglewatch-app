-- 201 history: a hand edit and its 'manual_edit' event commit together, stamped by the database clock.
--
-- THE GAP. The app saved a record on the HR Documents tab, and then (a second request, later) wrote the history event,
-- stamped by the web server's clock. Two problems follow. (1) The event could be lost: the save succeeded, the event
-- write failed or the server died in between, and nothing could tell. (2) The stamps could not order concurrent edits:
-- a delete stamped from one server could sort BEFORE the update it then removes, and a re-created record could sort
-- before the delete it follows, because each stamp came from a clock read before the request was serialized by the
-- database. The Expiring Files history then showed a hand edit as the latest change when it was not.
--
-- THE FIX. One SECURITY DEFINER function, doc201_manual_record_write(p jsonb), performs the insert / update / delete of
-- ONE employee_document_records row and the history event(s) that edit really caused, in ONE transaction. Events are no
-- longer best-effort: if the event insert fails, the call fails and the record is unchanged. The app keeps its
-- authorization (requireDocumentEdit + rate limit run first; admin client only) and passes the 201 type ids it already
-- knows (DOC201_DOC_KEYS stays the single source of truth; no key list is duplicated here).
--
-- ORDERING. Per (employee, type):
--   * update/update, update/delete, delete/update on one row are serialized by the row lock: the second statement
--     finishes only after the first commits, so the clock it reads afterwards is later than the first's commit.
--   * delete then re-create: unique (employee_id, document_type_id) makes the insert wait for an uncommitted delete (or
--     see it committed), so its stamp is after the delete's commit.
--   * re-create then delete/update: the later statement must see the inserted row, so it is later too.
--   * Lock order is not clock order (the wall clock can step back, or two stamps can tie), so each event's stamp is a
--     per-key HIGH-WATER: greatest(clock_timestamp(), max(created_at) of that employee+type + 1 microsecond), read in
--     a statement AFTER the mutation (READ COMMITTED: a fresh snapshot that sees the earlier writer, which has committed
--     by the time our lock or unique wait ended). Events outlive records, so it survives delete/re-create; it covers both
--     keys of a type change (each uses its own key's max) and orders a manual edit after any import/renewal event already
--     committed for that key. Strictly increasing per key: no ties among manual edits.
--   * The mutation and the high-water read are deliberately SEPARATE statements. Folding them into one CTE statement
--     would give the read the statement's start snapshot, from BEFORE the lock wait, and reuse the earlier writer's
--     stamp. The function must stay VOLATILE for the same reason.
--   * The new index idx_ede_employee_type_created serves that max(). idx_ede_employee (employee_id) is now a prefix of
--     it; it is left in place (additive migration).
--   * Known residue, out of scope: import events and the renewal RPC (doc201_apply_renewal, 20260911140000) keep their
--     default created_at = now() (the transaction START), so ordering ACROSS kinds (a manual edit against an import or
--     renewal transaction that started earlier and is still open) can interleave by up to one such transaction. The
--     reader adds id as a tiebreak. This was already so before this migration.
--
-- OTHER WRITERS of employee_document_records, untouched by this migration: the renewal server stub insert/delete and
-- pending_renewal_id, the reminder sweep (reminded_thresholds), the guard nudge (guard_last_nudged_at) and
-- attachDocumentFile (file columns). They change columns outside the CAS predicate (id, employee_id, document_type_id,
-- expiry_date), so a hand edit that waited on their row lock re-checks its predicate, still matches, and lands on their
-- version of the row, exactly as it does today. Stubs (no expiry) never produce an event. A concurrent expiry change by
-- any writer makes the CAS miss, and the app re-reads once.
--
-- CAS. An update carries prev = {employee_id, document_type_id, expiry_date|null}; the UPDATE only matches when all
-- three still hold (expiry compared with IS NOT DISTINCT FROM, so NULL matches NULL). No match returns {"row": null}
-- and writes nothing; the app re-reads and retries once. A duplicate insert raises 23505 as before.
--
-- AUDIT. The records audit trigger records changed_by from auth.uid(), which is NULL for the service role: parity with
-- today's service-role writes.
--
-- Input p (jsonb), common: op = 'insert' | 'update' | 'delete' (anything else raises 22023), doc201_type_ids = JSON array of
-- uuid strings.
--   insert: employee_id, row {document_type_id, document_number, issue_date, expiry_date, remarks, updated_by, created_by,
--           and file_path/file_name/file_size/mime_type ONLY when the row has a file_path key}
--   update: id, prev {employee_id, document_type_id, expiry_date}, row (same minus created_by; employee_id is never
--           written), reset_reminders boolean (true clears reminded_thresholds)
--   delete: id
-- Columns are taken from an explicit allowlist (never jsonb_populate_record over the table): extra keys are ignored.
-- Returns {"row": {id, employee_id, document_type_id, expiry_date, updated_at[, file_path on delete]} | null, "events": n}.
--
-- RELEASE: owner's explicit go needed before this reaches prod, with 20261031120000 (events kind + unique index), which
-- must be applied FIRST: this function inserts kind 'manual_edit'. Both are still unapplied on prod; apply in order.
-- First confirm no import commit is in flight (the index build takes a SHARE lock on employee_document_events and queues
-- behind doc201_apply_import_writes). Dry run in begin/rollback, apply via apply_migration (never db push), then verify:
-- prosecdef, proconfig (search_path, lock_timeout, statement_timeout), md5(prosrc) = this file's text, EXECUTE only for
-- postgres + service_role, and the new index. BEFORE the code merges: the new app code calls this function.
-- statement_timeout note: like doc201_apply_import_writes, the function-level statement_timeout does not re-arm the
-- timer PostgREST's outer statement already started, so it is only a backstop; lock_timeout is read at each lock
-- acquisition, so the 10 s wait bound applies. A lock timeout surfaces as 55P03 and the app shows its fixed retry text.
-- BACKOUT: the function and index are additive and older app code ignores them. Reverting the app writer restores the
-- ordering gap (history only, no data loss). DROP FUNCTION public.doc201_manual_record_write(jsonb); DROP INDEX
-- public.idx_ede_employee_type_created; both safe once no deployed code calls the function.

-- BEGIN doc201-manual-record-write
CREATE INDEX IF NOT EXISTS idx_ede_employee_type_created
  ON public.employee_document_events (employee_id, document_type_id, created_at DESC);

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
  v_op      text   := p->>'op';
  v_ids     uuid[] := COALESCE(ARRAY(SELECT jsonb_array_elements_text(p->'doc201_type_ids'))::uuid[], '{}'::uuid[]);
  v_row     jsonb  := COALESCE(p->'row', '{}'::jsonb);
  v_prev    jsonb  := COALESCE(p->'prev', '{}'::jsonb);
  v_has_file boolean := COALESCE(p->'row', '{}'::jsonb) ? 'file_path';
  v_has_b   boolean := false;
  v_b_emp   uuid;
  v_b_typ   uuid;
  v_b_exp   date;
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
BEGIN
  IF v_op IS NULL OR v_op NOT IN ('insert', 'update', 'delete') THEN
    RAISE EXCEPTION 'doc201_manual_record_write: invalid op' USING ERRCODE = '22023';
  END IF;

  -- 1. The mutation. RETURNING ... INTO, its own statement; the event stamps are read afterwards (see ORDERING).
  IF v_op = 'insert' THEN
    INSERT INTO public.employee_document_records
      (employee_id, document_type_id, document_number, issue_date, expiry_date, remarks,
       file_path, file_name, file_size, mime_type, created_by, updated_by, updated_at)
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
       now())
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
           updated_by          = (v_row->>'updated_by')::uuid,
           updated_at          = now()
     WHERE r.id = (p->>'id')::uuid
       AND r.employee_id = v_b_emp
       AND r.document_type_id = v_b_typ
       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp
    RETURNING r.id, r.employee_id, r.document_type_id, r.expiry_date, r.updated_at
      INTO v_a_id, v_a_emp, v_a_typ, v_a_exp, v_a_upd;
    v_has_a := FOUND;
    v_has_b := v_has_a;

  ELSE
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

    INSERT INTO public.employee_document_events
      (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
    VALUES
      (NULL, NULL, (v_ev->>'emp')::uuid, (v_ev->>'typ')::uuid, 'manual_edit',
       (v_ev->>'old')::date, (v_ev->>'new')::date, v_stamp);
    v_events := v_events + 1;
  END LOOP;

  IF v_op = 'delete' THEN
    RETURN jsonb_build_object(
      'row', jsonb_build_object('id', v_a_id, 'employee_id', v_b_emp, 'document_type_id', v_b_typ,
                                'expiry_date', v_b_exp, 'updated_at', v_a_upd, 'file_path', v_a_file),
      'events', v_events);
  END IF;
  RETURN jsonb_build_object(
    'row', jsonb_build_object('id', v_a_id, 'employee_id', v_a_emp, 'document_type_id', v_a_typ,
                              'expiry_date', v_a_exp, 'updated_at', v_a_upd),
    'events', v_events);
END;
$$;

COMMENT ON FUNCTION public.doc201_manual_record_write(jsonb) IS
  'Hand edit of one employee_document_records row (insert / update / delete) and its manual_edit history event(s) in ONE '
  'transaction (see 20261103120000). Event stamps are a per-employee+type high-water read AFTER the mutation, so history '
  'order follows the database''s serialization of the edits. p = {op, doc201_type_ids[], employee_id, id, prev{employee_id, '
  'document_type_id, expiry_date}, row{allowlisted columns}, reset_reminders}. An update is compare-and-swap on prev and '
  'returns {"row": null} when it no longer matches. A failed event insert fails the call (never swallowed). Returns '
  '{row, events}. Service role only; authorization stays in the app.';

REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;
-- END doc201-manual-record-write
