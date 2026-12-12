-- 201: licence follow-ups after #1670 (renewal approval CAS, hand licence writer, licence on the Expiring Files view, LESC history counts).
--
-- WHY. #1670 (migration 20261105140000) made a hand Security License record write sync employees.license_expiry_date. Its follow-ups:
--   F1 (#1672) renewal approval has no compare-and-swap on the licence: a hand sync committing inside the approval's one round trip is
--      overwritten and the renewed event keeps a stale old_expiry (race arms c4/c5 of scripts/sql-arms/20261105140000-license-sync-race.mjs).
--   F3/F5 the licence has two more hand entry points that bypass history: a "Sync licence from this record" button and the supervisor
--      profile field (a direct UPDATE employees today): both need ONE history-recording writer.
--   F2 the Expiring Files record dialog cannot show the licence "on file" (its rows come from v_expiring_document_records).
--   F4 the monthly history and the weekly backlog count a LESC licence only by its CURRENT value, so a licence that was expired at a
--      cutoff and renewed since drops out of the earlier figure (documents already honour renewal events). Plan:
--      docs/superpowers/plans/2026-11-05-doc201-license-followups.md.
--   A  (addendum 1, owner extra) the F4 history arm infers a renewed licence's issue date as new_expiry - default_validity_months; when
--      the writer KNEW the real issue date of the new expiry it is stored on the event and the arm prefers it. Events carry no
--      issue date today; the record's own issue_date has no provenance (a printed-expiry renewal keeps the old one, a hand dialog re-sends a
--      prefilled old one, an import or the supervisor field moves the licence without touching the record), so it is NOT matched.
--
-- THE CHANGE. Five statements plus one column, in this order.
--   (0) A  ALTER TABLE public.employee_document_events ADD COLUMN new_issue_date date (nullable, no default: metadata-only) and the CHECK
--       employee_document_events_issue_before_expiry (new_issue_date IS NULL OR new_expiry IS NULL OR new_issue_date < new_expiry). No
--       backfill: the provenance of existing history is unknowable, so it keeps the inferred value. The table keeps its table-level grants
--       (authenticated SELECT, service_role ALL; 20260717120000); no column grant is restated (verified: pg_attribute.attacl is NULL).
--   (a) D1 CREATE OR REPLACE public.doc201_apply_renewal(jsonb): the 20260911140000 body byte for byte plus ONE block marked
--       "-- BEGIN doc201-renewal-license-cas" ... "-- END doc201-renewal-license-cas", between the record upsert and the LESC UPDATE.
--       When is_lesc AND p.prev_license is a JSON object, the employee row is locked FOR NO KEY UPDATE and a licence that is not
--       prev_license.expiry_date RAISES 'doc201_license_changed' (P0001); the record upsert and the event roll back with it. Key absent =
--       exactly today's behaviour (the old app during the migration-first window); non-LESC ignores the key. Lock order record ->
--       employee, like the import and doc201_manual_record_write. Attributes: SECURITY DEFINER + search_path as before, ADD lock_timeout
--       = 10s and statement_timeout = 30s (the new row lock can wait; the sibling writers' pins). Grants restated; COMMENT added.
--       Pinned by lib/doc201/__tests__/license-followups-body-parity.test.ts.
--       A: the event INSERT sits in a block marked "-- BEGIN doc201-event-issue-date" ... "-- END doc201-event-issue-date" and writes
--       new_issue_date = the issue date submitted WITH this renewal when it is before the new expiry, else NULL (a printed-expiry renewal
--       sends none, so the inferred value stays).
--   (b) D2 NEW public.doc201_manual_license_write(jsonb), p = {employee_id, expiry_date (date | null), prev_license: {expiry_date},
--       source_record?: {id, expiry_date}}. Order: resolve the security_license type (doc201_lesc_type_missing 22023); prev_license must be
--       a JSON object holding an expiry_date key (doc201_prev_license_required 22023; the nested value may be JSON null, a NULL licence
--       on file is a real baseline); the expiry_date key itself must be present (doc201_expiry_required 22023: an absent key must never
--       clear a licence silently); a source_record must be an object, else doc201_source_record_invalid (22023); with a source_record the record is read FOR SHARE (record
--       lock first, as every writer) and must still hold that non-NULL expiry, equal to p.expiry_date (doc201_record_changed P0001); the
--       employee row FOR NO KEY UPDATE (doc201_employee_missing P0002); new = current is a NO-OP {synced:false, events:0} BEFORE the
--       CAS (an identical replay / lost-response retry / re-save after a later failure succeeds with one event in total); a licence that is
--       not prev_license.expiry_date RAISES doc201_license_changed (P0001); else UPDATE + ONE manual_edit event on the licence type
--       (old = current, new = new, either may be NULL) stamped by the per-employee+type high-water rule; {synced:true, events:1}. A new
--       routine is born closed: REVOKE ALL from PUBLIC, anon, authenticated, EXECUTE for service_role only (hard rule h28).
--   (c) D4 CREATE OR REPLACE public.doc201_expired_counts_asof and public.doc201_expired_backlog_by_detachment: the 20261104153000
--       bodies byte for byte except the lesc_counts WHERE. The current arm is unchanged (licence NOT NULL AND < cutoff); an OR history
--       arm adds a licence that was expired at the cutoff and renewed since: an event on the security_license type, kind renewed OR the
--       hand-renewal arm, old_expiry < cutoff, new_expiry NOT NULL, and the event's inferred issue (new_expiry - the type's
--       default_validity_months) >= cutoff. Validity and the type id are SCALAR subqueries on document_types.key = 'security_license'
--       (never a joined CTE: a database without that row would empty the whole LESC branch, current arm included). The history arm
--       does not need a current non-NULL licence (renewed after the cutoff, then cleared by hand, still counts at the cutoff). The
--       backlog arm sits under c.cutoff < p_today and keeps the status filter and the pending-stub exclusion. scope is one row per
--       employee, so the history arm cannot double count. NULL validity => make_interval(months => NULL) is NULL => the arm never
--       matches => output identical to the previous bodies. Same signatures, LANGUAGE sql STABLE, SECURITY INVOKER, search_path, grants.
--       Pinned by the same parity test. A: the history arm's inferred-issue test becomes
--       COALESCE(ev.new_issue_date, (ev.new_expiry - make_interval(months => <validity>))::date) >= <cutoff> (per event, no record
--       lookup); with NULL validity AND no event issue date the output still equals the previous bodies.
--   (d) D3 CREATE OR REPLACE VIEW public.v_expiring_document_records: e.license_expiry_date appended as the LAST column (the view
--       already joins employees e); security_invoker = true and the grants (authenticated + service_role SELECT, nothing for anon) are
--       re-asserted as 20260911140000 did for v_doc201_renewal_submissions.
--   (e) A  CREATE OR REPLACE public.doc201_manual_record_write(jsonb) (in prod since 20261105140000): that body byte for byte plus blocks
--       marked "-- BEGIN doc201-event-issue-date" ... "-- END doc201-event-issue-date" (a DECLARE with the intent-derived issue date and the
--       two event INSERTs that gain new_issue_date). Every attribute (VOLATILE, SECURITY DEFINER, search_path, lock_timeout,
--       statement_timeout), the comment and the grants are carried. Provenance is the user's intent IN THIS FORM, never a database
--       comparison: the dialog freezes issue_date_original when it opens and sends it as p.issue_date_original; the event carries
--       row.issue_date only when it is non-NULL and differs from that original (Add form: original JSON null). Key absent (old app, any other
--       caller) => NULL. No new row read, no new lock. The ONE-event invariant of a Security License is kept: the single licence-sync event
--       carries it; a delete and the before-side event of a type move write NULL. doc201_manual_license_write and
--       doc201_apply_import_writes leave new_issue_date NULL.
--
-- RELEASE: owner's explicit go needed before this reaches prod. Before applying, read prod's current md5(prosrc) / proconfig / ACL of
-- the four functions and the view definition so the check compares against facts, not the repo. Dry run in begin/rollback, apply via
-- apply_migration (never db push), then verify the EFFECT: md5(prosrc) of doc201_apply_renewal, doc201_manual_license_write,
-- doc201_expired_counts_asof, doc201_expired_backlog_by_detachment, doc201_manual_record_write (replaces 9d98598d...; read prod's md5 first)
-- equals this file's bodies; employee_document_events.new_issue_date exists and the CHECK is validated; proconfig (renewal + writer: search_path,
-- lock_timeout, statement_timeout; counts: search_path), prosecdef, provolatile ('v' writers, 's' counts), EXECUTE via
-- has_function_privilege (writers: service_role only, not anon / authenticated / PUBLIC; counts: authenticated + service_role, not
-- anon); the view: pg_get_viewdef ends with e.license_expiry_date, reloptions = {security_invoker=true}, ACL = authenticated +
-- service_role SELECT. Apply BEFORE the code merges (backward compatible: the old app never sends prev_license, and the new view
-- column is ignored by the old select list). The owner sets Security License "Default validity (months)" = 60 in Expiring Files ->
-- Document Types any time; until then every LESC figure is exactly today's (NULL validity).
-- BACKOUT: after reverting the app, re-run the previous bodies (20260911140000 doc201_apply_renewal incl. its grants; 20261104153000
-- both count functions; the 20261105140000 doc201_manual_record_write block), THEN drop the column (the counts reference it:
-- ALTER TABLE public.employee_document_events DROP COLUMN new_issue_date), DROP FUNCTION public.doc201_manual_license_write(jsonb), and re-create the view without the last column
-- (DROP VIEW + CREATE with the 20260727140000 definition, grants restated). Restoring the count bodies does NOT undo a month frozen in
-- between by the nightly doc201_freeze_expired_history (it skips marked months, 20261015120000); correcting such a snapshot is a
-- separate owner-approved repair.

-- ---------------------------------------------------------------------------
-- (0) The event's real issue date
-- ---------------------------------------------------------------------------
ALTER TABLE public.employee_document_events ADD COLUMN IF NOT EXISTS new_issue_date date;

ALTER TABLE public.employee_document_events
  ADD CONSTRAINT employee_document_events_issue_before_expiry
  CHECK (new_issue_date IS NULL OR new_expiry IS NULL OR new_issue_date < new_expiry);

COMMENT ON COLUMN public.employee_document_events.new_issue_date IS
  'The issue date of the document/licence that new_expiry belongs to, ONLY where the writer knew it (a renewal approval that carried an issue date; a hand edit whose form typed or changed the issue date). NULL = unknown: the LESC history counts then infer new_expiry - default_validity_months. Never backfilled (the provenance of older history is unknowable).';

-- BEGIN doc201-followups-renewal
CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_employee_id         uuid := (p->>'employee_id')::uuid;
  v_document_type_id    uuid := (p->>'document_type_id')::uuid;
  v_submission_id       uuid := (p->>'submission_id')::uuid;
  v_expiry_date         date := (p->>'expiry_date')::date;
  v_issue_date          date := NULLIF(p->>'issue_date', '')::date;
  v_document_number     text := p->>'document_number';
  v_file_path           text := p->>'file_path';
  v_file_name           text := p->>'file_name';
  v_file_size           int  := NULLIF(p->>'file_size', '')::int;
  v_mime_type           text := p->>'mime_type';
  v_reminded_thresholds int[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p->'reminded_thresholds', '[]'::jsonb)))::int[];
  v_updated_by          uuid := (p->>'updated_by')::uuid;
  v_is_lesc             boolean := COALESCE((p->>'is_lesc')::boolean, false);
  v_event_kind          text := p->>'event_kind';
  v_old_expiry          date := NULLIF(p->>'old_expiry', '')::date;
  v_new_expiry          date := (p->>'new_expiry')::date;
BEGIN
  -- 1. UPSERT the record. document_number and issue_date only overwrite when
  --    the submission actually carried one (COALESCE keeps whatever's already
  --    on file otherwise) — a renewal filed without an issue date must not
  --    erase one an admin typed by hand in the manual document dialog.
  INSERT INTO public.employee_document_records
    (employee_id, document_type_id, expiry_date, issue_date, document_number, file_path, file_name, file_size, mime_type,
     reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at)
  VALUES
    (v_employee_id, v_document_type_id, v_expiry_date, v_issue_date, v_document_number, v_file_path, v_file_name, v_file_size, v_mime_type,
     v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now())
  ON CONFLICT (employee_id, document_type_id) DO UPDATE SET
    expiry_date         = EXCLUDED.expiry_date,
    issue_date          = COALESCE(EXCLUDED.issue_date, public.employee_document_records.issue_date),
    document_number     = COALESCE(EXCLUDED.document_number, public.employee_document_records.document_number),
    file_path            = EXCLUDED.file_path,
    file_name            = EXCLUDED.file_name,
    file_size            = EXCLUDED.file_size,
    mime_type            = EXCLUDED.mime_type,
    reminded_thresholds  = EXCLUDED.reminded_thresholds,
    pending_renewal_id   = NULL,
    updated_by           = EXCLUDED.updated_by,
    updated_at           = now();

  -- BEGIN doc201-renewal-license-cas
  -- Licence compare-and-swap (#1672). The record was upserted first (record -> employee lock order, like the import and
  -- doc201_manual_record_write). A licence that is no longer what the approver read RAISES, rolling the record and the event back. The
  -- key absent (the old app) = no check; prev_license.expiry_date may be JSON null (a NULL licence on file is a real baseline).
  IF v_is_lesc AND jsonb_typeof(p->'prev_license') = 'object' THEN
    DECLARE
      v_cur_lic date;
    BEGIN
      SELECT em.license_expiry_date INTO v_cur_lic
        FROM public.employees em
       WHERE em.id = v_employee_id
         FOR NO KEY UPDATE;
      IF v_cur_lic IS DISTINCT FROM (p->'prev_license'->>'expiry_date')::date THEN
        RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';
      END IF;
    END;
  END IF;

  -- END doc201-renewal-license-cas
  -- 2. LESC dual-write (the license lives on employees, not the record).
  IF v_is_lesc THEN
    UPDATE public.employees SET license_expiry_date = v_expiry_date WHERE id = v_employee_id;
  END IF;

  -- 3. Submission-sourced event (batch_id NULL; submission_id set).
  -- BEGIN doc201-event-issue-date
  -- The issue date submitted WITH this renewal belongs to the new expiry (a printed-expiry renewal sends none => NULL => inferred).
  INSERT INTO public.employee_document_events
    (submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date)
  VALUES
    (v_submission_id, v_employee_id, v_document_type_id, v_event_kind, v_old_expiry, v_new_expiry,
     CASE WHEN v_issue_date IS NOT NULL AND v_issue_date < v_new_expiry THEN v_issue_date END);
  -- END doc201-event-issue-date
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_renewal(jsonb) IS
  'Atomic 201 renewal approval: upsert the document record, dual-write employees.license_expiry_date for the Security License '
  '(is_lesc), insert the submission-sourced event (see 20260727090001, 20260911140000). Licence CAS (20261107140000): when is_lesc and '
  'p.prev_license is a JSON object {expiry_date}, the record is upserted first, then the employee row is locked FOR NO KEY UPDATE and a '
  'licence that is no longer prev_license.expiry_date (NULL allowed) RAISES doc201_license_changed (P0001), rolling the record and the '
  'event back; the key absent = no check (old app). The event also records new_issue_date = the issue date submitted with the renewal '
  'when it is before the new expiry (else NULL = inferred). Service role only; authorization stays in the app.';

-- SECURITY: restated, not assumed (see 20260911140000): this writer must never become callable by a browser-facing role.
REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;
-- END doc201-followups-renewal

-- BEGIN doc201-followups-license-writer
CREATE OR REPLACE FUNCTION public.doc201_manual_license_write(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_employee_id uuid  := (p->>'employee_id')::uuid;
  v_new         date  := NULLIF(p->>'expiry_date', '')::date;
  v_src         jsonb := p->'source_record';
  v_lesc_id     uuid;
  v_rec_exp     date;
  v_cur         date;
  v_stamp       timestamptz;
BEGIN
  -- 1. The Security License type is resolved HERE, never taken from the caller.
  SELECT dt.id INTO v_lesc_id FROM public.document_types dt WHERE dt.key = 'security_license';
  IF v_lesc_id IS NULL THEN
    RAISE EXCEPTION 'doc201_lesc_type_missing' USING ERRCODE = '22023';
  END IF;

  -- 2. CAS-only writer: the baseline must be a JSON object that carries an expiry_date key (its value may be JSON null: a NULL licence
  --    on file is a real baseline). An absent key must not slip through as SQL NULL. The target key must be present too, so an
  --    omitted expiry_date can never clear a licence.
  IF jsonb_typeof(p->'prev_license') IS DISTINCT FROM 'object' OR NOT (p->'prev_license' ? 'expiry_date') THEN
    RAISE EXCEPTION 'doc201_prev_license_required' USING ERRCODE = '22023';
  END IF;
  IF NOT (p ? 'expiry_date') THEN
    RAISE EXCEPTION 'doc201_expiry_required' USING ERRCODE = '22023';
  END IF;

  -- 3. source_record (the "sync from this record" button): the record is locked FIRST (record -> employee, the order of every other
  --    writer) and must still be that employee's Security License record holding exactly the date being synced.
  IF jsonb_typeof(v_src) IS NOT NULL AND jsonb_typeof(v_src) <> 'null' THEN
    IF jsonb_typeof(v_src) <> 'object' THEN
      RAISE EXCEPTION 'doc201_source_record_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT r.expiry_date INTO v_rec_exp
      FROM public.employee_document_records r
     WHERE r.id = (v_src->>'id')::uuid
       AND r.employee_id = v_employee_id
       AND r.document_type_id = v_lesc_id
       FOR SHARE;
    IF NOT FOUND
       OR v_rec_exp IS NULL
       OR v_rec_exp IS DISTINCT FROM (v_src->>'expiry_date')::date
       OR v_new IS DISTINCT FROM v_rec_exp THEN
      RAISE EXCEPTION 'doc201_record_changed' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 4. The employee row.
  SELECT em.license_expiry_date INTO v_cur
    FROM public.employees em
   WHERE em.id = v_employee_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_employee_missing' USING ERRCODE = 'P0002';
  END IF;

  -- 5. Already there: a no-op BEFORE the CAS (an identical replay, a lost-response retry, or a re-save after a later write failed).
  IF v_new IS NOT DISTINCT FROM v_cur THEN
    RETURN jsonb_build_object('synced', false, 'events', 0);
  END IF;

  -- 6. Compare-and-swap on the licence.
  IF v_cur IS DISTINCT FROM (p->'prev_license'->>'expiry_date')::date THEN
    RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';
  END IF;

  -- 7. Write the licence and ONE manual_edit event (NULL allowed on either side), stamped by the per-employee+type high-water rule.
  UPDATE public.employees SET license_expiry_date = v_new WHERE id = v_employee_id;

  SELECT greatest(clock_timestamp(), max(x.created_at) + interval '1 microsecond')
    INTO v_stamp
    FROM public.employee_document_events x
   WHERE x.employee_id = v_employee_id
     AND x.document_type_id = v_lesc_id;

  INSERT INTO public.employee_document_events
    (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
  VALUES
    (NULL, NULL, v_employee_id, v_lesc_id, 'manual_edit', v_cur, v_new, v_stamp);

  RETURN jsonb_build_object('synced', true, 'events', 1);
END;
$$;

COMMENT ON FUNCTION public.doc201_manual_license_write(jsonb) IS
  'Hand write of employees.license_expiry_date (the Security License) and its ONE manual_edit history event, compare-and-swap on '
  'p.prev_license = {expiry_date} (required; the nested value may be JSON null). p = {employee_id, expiry_date (date | null, key '
  'required), prev_license, source_record?: {id, expiry_date}}. With source_record the Security License record is read FOR SHARE first '
  'and must still hold that non-NULL expiry equal to p.expiry_date (doc201_record_changed, P0001). The employee row is then locked FOR '
  'NO KEY UPDATE; a target equal to the current value is a no-op {synced:false, events:0} BEFORE the CAS; a licence that is not '
  'prev_license.expiry_date RAISES doc201_license_changed (P0001). Else updates and writes one event (old = current, new = target, '
  'stamped by the per-employee+type high-water rule): {synced:true, events:1}. Service role only; authorization stays in the app.';

REVOKE ALL ON FUNCTION public.doc201_manual_license_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_license_write(jsonb) TO service_role;
-- END doc201-followups-license-writer

-- ---------------------------------------------------------------------------
-- (e) A: doc201_manual_record_write writes the event's issue date (the 20261105140000 body plus marked blocks)
-- ---------------------------------------------------------------------------
-- BEGIN doc201-followups-record-writer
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
           guard_last_nudged_at = CASE WHEN r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid
                                       THEN NULL ELSE r.guard_last_nudged_at END,
           updated_by          = (v_row->>'updated_by')::uuid,
           updated_at          = now()
     WHERE r.id = (p->>'id')::uuid
       AND r.employee_id = v_b_emp
       AND r.document_type_id = v_b_typ
       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp
       AND (r.document_type_id = (v_row->>'document_type_id')::uuid OR r.pending_renewal_id IS NULL)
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
      UPDATE public.employees SET license_expiry_date = v_a_exp WHERE id = v_a_emp;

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
  'document_type_id, expiry_date}, row{allowlisted columns}, reset_reminders}. An update is compare-and-swap on prev and '
  'returns {"row": null} when it no longer matches. A failed event insert fails the call (never swallowed). Returns '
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
  'role only; authorization stays in the app.';

REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;
-- END doc201-followups-record-writer

-- ---------------------------------------------------------------------------
-- (c) LESC renewal history in the monthly and weekly figures
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_expired_counts_asof(
  p_cutoff date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(det_id uuid, doc_key text, expired_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH c AS (
    SELECT (p_cutoff::timestamp AT TIME ZONE 'Asia/Manila') AS ts,
           (p_cutoff - 1) AS last_day
  ),
  episode_members AS (
    SELECT ep.employee_id AS id
    FROM public.employee_employment_episodes ep
    CROSS JOIN c
    WHERE ep.exit_reason IS DISTINCT FROM 'backout'
      AND (
        (ep.exit_reason IS NULL
           AND (ep.start_date IS NULL OR ep.start_date <= c.last_day))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NOT NULL AND ep.start_date <= c.last_day
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NULL
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
      )
  ),
  fallback_candidates AS (
    SELECT e.id
    FROM public.employees e
    CROSS JOIN c
    WHERE (NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes x WHERE x.employee_id = e.id)
           AND (e.start_date IS NULL OR e.start_date < p_cutoff))
       OR EXISTS (SELECT 1 FROM public.employee_employment_episodes u
                   WHERE u.employee_id = e.id
                     AND u.exit_reason IS DISTINCT FROM 'backout'
                     AND u.exit_reason IS NOT NULL
                     AND (u.end_date IS NULL OR public.is_undated_exit(u.end_date, u.source))
                     AND (u.start_date IS NULL OR u.start_date <= c.last_day))
  ),
  fallback_members AS (
    SELECT e.id
    FROM public.employees e
    JOIN fallback_candidates fc ON fc.id = e.id
    CROSS JOIN c
    WHERE COALESCE(
            (SELECT a.new_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at < c.ts
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1),
            (SELECT a.old_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at >= c.ts
              ORDER BY a.changed_at ASC, a.id ASC
              LIMIT 1),
            e.status
          ) NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  scope AS (
    SELECT e.id, e.detachment_id, e.license_expiry_date
    FROM public.employees e
    WHERE (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND e.id IN (SELECT id FROM episode_members UNION SELECT id FROM fallback_members)
  ),
  doc_counts AS (
    SELECT s.detachment_id AS det, dt.key AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    JOIN public.employee_document_records r ON r.employee_id = s.id
    JOIN public.document_types dt ON dt.id = r.document_type_id
    WHERE r.expiry_date IS NOT NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND (
        r.expiry_date < p_cutoff
        OR EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = r.employee_id
            AND ev.document_type_id = r.document_type_id
            AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                 AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
            AND ev.old_expiry < p_cutoff
            AND ev.new_expiry IS NOT NULL
            AND (ev.new_expiry - make_interval(months => dt.default_validity_months))::date >= p_cutoff
        )
      )
    GROUP BY s.detachment_id, dt.key
  ),
  lesc_counts AS (
    SELECT s.detachment_id AS det, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    WHERE (s.license_expiry_date IS NOT NULL
           AND s.license_expiry_date < p_cutoff)
       OR EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = s.id
           AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
           AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
           AND ev.old_expiry < p_cutoff
           AND ev.new_expiry IS NOT NULL
           AND COALESCE(ev.new_issue_date,
                        (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= p_cutoff
       )
    GROUP BY s.detachment_id
  )
  SELECT u.det AS det_id, u.doc_key, u.n AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
$$;

COMMENT ON FUNCTION public.doc201_expired_counts_asof(date, uuid) IS
  'Documents expired at the start of p_cutoff (Asia/Manila), per current detachment and doc key. Guards counted = employed on p_cutoff - 1 per employee_employment_episodes (rehires count in each stint; effective dates, not encode time); employees_status_audit only for guards with no episode or an undated exit (bulk-import placeholder or no end date). Pending-renewal docs counted, any renewal event proves an expired-then-renewed doc: a kind=renewed event, or a hand edit (kind=manual_edit) that moved an expired expiry into the future (old_expiry < the edit''s Manila day <= new_expiry). The LESC (Security License) figure counts the current licence expiry < p_cutoff OR a licence renewal event of that kind with old_expiry < p_cutoff whose issue date >= p_cutoff, the event''s own issue date when the writer recorded one (new_issue_date), else the inferred new_expiry - the type''s default_validity_months (NULL validity and no event issue date: current licence only). Used for closed months not yet frozen and by the nightly freeze.';

REVOKE ALL ON FUNCTION public.doc201_expired_counts_asof(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_counts_asof(date, uuid) TO authenticated, service_role;

-- Output columns are det_id / prev_count / current_count (see 20260825090000: an output parameter named detachment_id
-- would make every inner e.detachment_id ambiguous).
CREATE OR REPLACE FUNCTION public.doc201_expired_backlog_by_detachment(
  p_prev date,
  p_today date
)
RETURNS TABLE(det_id uuid, prev_count bigint, current_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH cutoffs AS (
    SELECT p_prev AS cutoff, 'prev'::text AS which
    UNION ALL
    SELECT p_today AS cutoff, 'current'::text AS which
  ),
  recs AS (
    SELECT r.employee_id, r.document_type_id, e.detachment_id AS det, r.expiry_date,
           dt.default_validity_months
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  doc_counts AS (
    SELECT c.which, r.det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN recs r
    WHERE r.expiry_date < c.cutoff
       OR (c.cutoff < p_today AND EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = r.employee_id
           AND ev.document_type_id = r.document_type_id
           AND ev.old_expiry IS NOT NULL
           AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
           AND ev.old_expiry < c.cutoff
           AND ev.new_expiry IS NOT NULL
           AND (ev.new_expiry - make_interval(months => r.default_validity_months))::date >= c.cutoff
       ))
    GROUP BY c.which, r.det
  ),
  lesc_counts AS (
    SELECT c.which, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM cutoffs c
    CROSS JOIN public.employees e
    WHERE (
        (e.license_expiry_date IS NOT NULL AND e.license_expiry_date < c.cutoff)
        OR (c.cutoff < p_today AND EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = e.id
            AND ev.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')
            AND ev.old_expiry IS NOT NULL
            AND (ev.kind = 'renewed' OR (ev.kind = 'manual_edit'
                 AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date
                 AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date))
            AND ev.old_expiry < c.cutoff
            AND ev.new_expiry IS NOT NULL
            AND COALESCE(ev.new_issue_date,
                         (ev.new_expiry - make_interval(months => (SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')))::date) >= c.cutoff
        ))
      )
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY c.which, e.detachment_id
  ),
  all_counts AS (
    SELECT * FROM doc_counts
    UNION ALL
    SELECT * FROM lesc_counts
  )
  SELECT a.det AS det_id,
         COALESCE(SUM(a.n) FILTER (WHERE a.which = 'prev'), 0)::bigint    AS prev_count,
         COALESCE(SUM(a.n) FILTER (WHERE a.which = 'current'), 0)::bigint AS current_count
  FROM all_counts a
  WHERE a.det IS NOT NULL
  GROUP BY a.det
$$;

COMMENT ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) IS
  'Expired 201 backlog for every detachment at two cutoffs (p_prev, p_today) in one call, both measured by the same method as doc201_expired_counts_asof. A record also counts as expired at p_prev when ANY renewal event (kind=renewed, or a hand edit kind=manual_edit that moved an expired expiry into the future) proves the prior document had lapsed by then and the renewed one did not yet exist (the same per-event test as doc201_expired_counts_asof; a later renewal no longer displaces an earlier one). The LESC licence counts the same way at p_prev (a licence renewal event of the Security License type, issue date = the event''s own new_issue_date when the writer recorded one, else the inferred new_expiry - the type''s default_validity_months; NULL validity and no event issue date: current licence only), keeping the status filter and the pending-stub exclusion. Used by the weekly supervisor backlog digest.';

REVOKE ALL ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_backlog_by_detachment(date, date) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- (d) Expiring Files: the record dialog knows the licence on file
-- ---------------------------------------------------------------------------
-- Column list restated verbatim from 20260727140000, license_expiry_date APPENDED LAST (CREATE OR REPLACE VIEW may only add columns at
-- the end). security_invoker and the grants are re-asserted, not assumed.
CREATE OR REPLACE VIEW public.v_expiring_document_records
WITH (security_invoker = true) AS
SELECT
  r.id,
  r.employee_id,
  r.document_type_id,
  r.document_number,
  r.issue_date,
  r.expiry_date,
  r.file_path,
  r.file_name,
  r.remarks,
  r.pending_renewal_id,
  e.full_name             AS employee_name,
  e.guard_code,
  e.status                AS employee_status,
  e.photo_url,
  e.awol_notice_sequence,
  e.detachment_id,
  d.name                  AS detachment_name,
  dt.label                AS document_type_label,
  dt.key                  AS document_type_key,
  e.license_expiry_date
FROM public.employee_document_records r
JOIN public.employees e       ON e.id = r.employee_id
LEFT JOIN public.detachments d ON d.id = e.detachment_id
JOIN public.document_types dt ON dt.id = r.document_type_id
WHERE r.expiry_date IS NOT NULL;

REVOKE ALL ON public.v_expiring_document_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_expiring_document_records TO authenticated;
GRANT SELECT ON public.v_expiring_document_records TO service_role;
