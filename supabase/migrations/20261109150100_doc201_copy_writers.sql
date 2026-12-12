-- 201 hard copy / soft copy -- writers for the document-version identity. Plan:
-- docs/superpowers/plans/2026-11-06-doc201-hard-soft-copy.md (rev 9). Companion of 20261109150000 (the columns and triggers); later tasks add
-- their own blocks to these two functions in 20261109150100+ files of their own, so every redefinition here is "the merged body + marked blocks".
--
-- §1 generation ---------------------------------------------------------------------------------------------------------------
-- THE CHANGE. Two statements, each CREATE OR REPLACE of the CURRENT merged body byte for byte plus blocks marked
-- "-- doc201-generation: begin" ... "-- doc201-generation: end". A block that REPLACES lines keeps them inside the block as
-- "-- doc201-generation: was <original line>" comments, so removing the markers and restoring the "was" lines gives the merged body again
-- (__tests__/lib/doc201/generation-writers-parity.test.ts proves it against 20261108140100 and 20261107140000).
--   doc201_manual_record_write(p jsonb)  (body: 20261108140100). The payload shape already carries the compare-and-swap baseline in p.prev, so the
--     generation CAS is the key p.prev.generation (a uuid string), not a new SQL parameter: the signature is unchanged (no DROP, no grant
--     reset, every SET / SECURITY mode / the service_role-only grant carried). Key absent or JSON null = no check, so the currently deployed
--     app keeps working (migration first). A stored generation that differs is a CAS miss: the function's existing refusal shape
--     {row: null, events: 0}, nothing written. The call mints one v_new_gen; an INSERT stamps generation / file_generation with it; an UPDATE
--     mints it exactly when trg_edr_generation would (expiry, type, issue date of an undated type) and stamps file_generation with the
--     row's FINAL generation when the call writes a file (file_path NULL clears it; no file key leaves the stamp alone). A Security License
--     record that writes a file is stamped in that same record statement (no second record UPDATE, no extra audit row): when the licence
--     expiry is about to change, with the token this call mints (the licence sync writes it explicitly into employees.license_generation);
--     otherwise with the employee's current token.
--   doc201_apply_renewal(p jsonb)  (body: 20261107140000). Mints v_gen once; the record upsert writes generation = v_gen and, when the approval
--     carries a scan, file_generation = v_gen (a renewal WITH a scan is current by construction); a renewal without one clears the file and its
--     stamp. Security License: employees.license_generation = v_gen in the licence write that already exists, and the record's
--     file_license_generation = v_gen in the same upsert (no extra record UPDATE; lock order record -> employee unchanged). v_gen is a DECLARE
--     local for later blocks (receipt / promise carry).
--   doc201_apply_import_writes is NOT redefined: it writes no files, the record trigger mints on an expiry change and the employees trigger
--     mints on a licence change.
-- Attributes carried on both: SECURITY DEFINER, search_path = public, lock_timeout = 10s, statement_timeout = 30s (VOLATILE for the record
-- writer); REVOKE ALL FROM PUBLIC, anon, authenticated and GRANT EXECUTE TO service_role restated (h28, h33). Proof:
-- supabase/tests/doc201_generation.test.sql.
--
-- DEPLOY. Safe in either order after 20261109150000 (the old app sends no p.prev.generation and writes no stamp). Production only on the owner's
-- explicit go. BACKOUT: re-run the previous bodies (20261108140100 for the record writer, 20261107140000 for the renewal).

-- BEGIN doc201-generation-record-writer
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
      -- doc201-generation: begin
      UPDATE public.employees SET license_expiry_date = v_a_exp,
                                  license_generation = CASE WHEN v_lgen = v_new_gen THEN v_new_gen ELSE gen_random_uuid() END
       WHERE id = v_a_emp;
      -- doc201-generation: was       UPDATE public.employees SET license_expiry_date = v_a_exp WHERE id = v_a_emp;
      -- doc201-generation: end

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
  'document_type_id, expiry_date, issue_date?}, row{allowlisted columns}, reset_reminders}. An update is compare-and-swap on prev and '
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
  'role only; authorization stays in the app. Issue-date CAS (20261108140100): when p.prev has the key issue_date (a date or JSON null = expected NULL) the update also misses (row null, nothing written) unless the stored issue_date is NOT DISTINCT FROM it; the key absent keeps the previous predicate (old app, any other caller).'
  ' Generation (20261109150100): when p.prev has the key generation (a uuid string) the update also misses (row null, nothing written) unless the stored generation equals it; the key absent or JSON null = no check. The call mints one version token; an insert stores it as generation (and as file_generation when it writes a file); an update mints it exactly when the record''s expiry / type (issue date for an undated type) changes and stamps file_generation with the final generation when it writes a file; a Security License record that writes a file gets file_license_generation in the same statement (the minted token when the licence sync changes the licence, else the current license_generation).';

REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;
-- END doc201-generation-record-writer

-- BEGIN doc201-generation-renewal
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
  -- doc201-generation: begin
  -- The new version of this document, minted once. Everything this approval writes (record, scan stamp, licence) carries it; later blocks
  -- (receipt / promise carry) read it from here.
  v_gen                 uuid := gen_random_uuid();
  -- doc201-generation: end
BEGIN
  -- 1. UPSERT the record. document_number and issue_date only overwrite when
  --    the submission actually carried one (COALESCE keeps whatever's already
  --    on file otherwise) — a renewal filed without an issue date must not
  --    erase one an admin typed by hand in the manual document dialog.
  INSERT INTO public.employee_document_records
    (employee_id, document_type_id, expiry_date, issue_date, document_number, file_path, file_name, file_size, mime_type,
     -- doc201-generation: begin
     reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at, generation, file_generation, file_license_generation)
     -- doc201-generation: was      reminded_thresholds, pending_renewal_id, created_by, updated_by, updated_at)
     -- doc201-generation: end
  VALUES
    (v_employee_id, v_document_type_id, v_expiry_date, v_issue_date, v_document_number, v_file_path, v_file_name, v_file_size, v_mime_type,
     -- doc201-generation: begin
     v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now(), v_gen,
     CASE WHEN v_file_path IS NOT NULL THEN v_gen END,
     CASE WHEN v_is_lesc AND v_file_path IS NOT NULL THEN v_gen END)
     -- doc201-generation: was      v_reminded_thresholds, NULL, v_updated_by, v_updated_by, now())
     -- doc201-generation: end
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
    -- doc201-generation: begin
    updated_at           = now(),
    generation           = v_gen,
    file_generation      = CASE WHEN v_file_path IS NOT NULL THEN v_gen END,
    file_license_generation = CASE WHEN v_is_lesc AND v_file_path IS NOT NULL THEN v_gen END;
    -- doc201-generation: was     updated_at           = now();
    -- doc201-generation: end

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
    -- doc201-generation: begin
    UPDATE public.employees SET license_expiry_date = v_expiry_date, license_generation = v_gen WHERE id = v_employee_id;
    -- doc201-generation: was     UPDATE public.employees SET license_expiry_date = v_expiry_date WHERE id = v_employee_id;
    -- doc201-generation: end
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
  -- doc201-carry: begin
  -- 4. Hard-copy carry (section 4b, R9-1). The paper submitted with this renewal is the paper of the new version, whatever expiry HR
  --    corrected to: the submission's promise is materialised into the ledger once (same promise_id) and every effective receipt /
  --    promise / collected mark bound to the submission is carried to v_gen. Approval ALWAYS transfers and never flags a mismatch.
  --    The app claims the submission (pending -> approved) before this call, so the carry does not read its status; it is idempotent
  --    (UNIQUE carried_from_id, UNIQUE promise_id), so a re-run after a lost response adds nothing. Lock order: the submission row
  --    (FOR SHARE) then the key's advisory lock, after the record / employee locks above -- the order every pending-lane writer takes.
  IF v_submission_id IS NOT NULL THEN
    PERFORM public.doc201_carry_rows(v_submission_id, v_gen, NULL, false);
  END IF;
  -- doc201-carry: end
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_renewal(jsonb) IS
    'Atomic 201 renewal approval: upsert the document record, dual-write employees.license_expiry_date for the Security License '
  '(is_lesc), insert the submission-sourced event (see 20260727090001, 20260911140000). Licence CAS (20261107140000): when is_lesc and '
  'p.prev_license is a JSON object {expiry_date}, the record is upserted first, then the employee row is locked FOR NO KEY UPDATE and a '
  'licence that is no longer prev_license.expiry_date (NULL allowed) RAISES doc201_license_changed (P0001), rolling the record and the '
  'event back; the key absent = no check (old app). The event also records new_issue_date = the issue date submitted with the renewal '
  'when it is before the new expiry (else NULL = inferred). Service role only; authorization stays in the app.'
  ' Generation (20261109150100): mints one version token v_gen; the record gets generation = v_gen and, when the approval carries a scan, file_generation = v_gen (Security License: file_license_generation = v_gen too); employees.license_generation = v_gen in the licence write.'
  ' Carry (section 4b): when p.submission_id is set, the submission''s promise is materialised into the hard-copy ledger (once, same promise_id) and every effective receipt / promise / collected mark bound to the submission is carried to v_gen in the same transaction (doc201_carry_rows); approval never flags a version mismatch.';

-- SECURITY: restated, not assumed (see 20260911140000): this writer must never become callable by a browser-facing role.
REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;
-- END doc201-generation-renewal

-- Licence scan-only write (R1-B2). "Upload licence scan" on an EXISTING Security License record replaces only the four file columns and stamps
-- file_license_generation with the licence token the uploader saw (p_expected_generation). The token comparison must be atomic with that
-- write: a separate read followed by a PostgREST UPDATE let an approval install a newer licence and scan in between, after which the
-- stale upload replaced the new scan and still reported success. LOCK ORDER = the approval's: the record row, then the employee row
-- (FOR SHARE: holds the licence token still until this commit). A token that moved (or a record that is gone / not this employee's
-- licence) writes NOTHING and returns 'stale' (definite; the caller removes the object it just uploaded).
CREATE OR REPLACE FUNCTION public.doc201_license_scan_only_write(
  p_record_id            uuid,
  p_employee_id          uuid,
  p_license_type_id      uuid,
  p_expected_generation  uuid,
  p_file_path            text,
  p_file_name            text,
  p_file_size            int,
  p_mime_type            text,
  p_updated_by           uuid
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
  v_gen uuid;
BEGIN
  IF p_record_id IS NULL OR p_employee_id IS NULL OR p_license_type_id IS NULL OR p_file_path IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  PERFORM 1 FROM public.employee_document_records r
   WHERE r.id = p_record_id AND r.employee_id = p_employee_id AND r.document_type_id = p_license_type_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  SELECT e.license_generation INTO v_gen FROM public.employees e WHERE e.id = p_employee_id FOR SHARE;
  IF NOT FOUND OR v_gen IS DISTINCT FROM p_expected_generation THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  UPDATE public.employee_document_records r
     SET file_path = p_file_path, file_name = p_file_name, file_size = p_file_size, mime_type = p_mime_type,
         file_license_generation = p_expected_generation, updated_at = now(), updated_by = p_updated_by
   WHERE r.id = p_record_id;
  RETURN jsonb_build_object('status', 'ok', 'id', p_record_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) IS
  'Scan-only update of an existing Security License record (20261109150100, R1-B2): locks the record, then the employee row, compares employees.license_generation with p_expected_generation (NULL = no licence) and, only when equal, replaces the four file columns and stamps file_license_generation. A moved token or a missing record writes nothing and returns {status: stale}. Service role only; authorization stays in the app.';
REVOKE ALL ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) TO service_role;

-- §2 hard-copy ledger --------------------------------------------------------------------------------------------------------
-- Writers and readers for doc201_hard_copy_receipts (20261109150000 §2). New functions only; nothing existing is redefined.
--   doc201_hard_copy_lock(employee, doc_key)      the advisory lock every ledger writer takes (later sections reuse it). service_role only.
--   doc201_is_pending_stub(...)                   the "pending stub" test, written once: no expiry on a dated type + a pending renewal.
--   doc201_hard_copy_latest(employee, doc_key[, submission])  the latest receipt-state row of a key (received, or a cleared row that undoes a receipt) of the current-version or the pending-renewal lane.
--   doc201_record_hard_copy(...)                  SECURITY DEFINER writer (service_role only): 'received' / 'cleared'. See its comment.
--   doc201_copy_rows(p_today, ...)                INVOKER; THE projection predicate: one row per active guard x document that exists. The
--                                                 projection, the count and the counts-by-detachment RPCs are all thin layers over it, so
--                                                 the lists, the count and the chase numbers cannot disagree. Later sections extend it.
--   doc201_copy_status / _count                   INVOKER RPCs for the UI: filter / sort / page + exact count.
--   doc201_hard_copy_missing_by_detachment        INVOKER: current documents with no current receipt, per detachment x doc key.
-- "Received" = the LATEST received/cleared row of the key (by id) is a 'received' bound to the CURRENT generation. A cleared row undoes
-- it (and a later received can follow); a renewal moves the generation, so the old receipt reads hard_stale, never received.
-- The writer takes plain reads of the version (no row locks on records / employees) after its advisory lock, so it adds no lock-order edge
-- against the renewal / record writers: a renewal racing a receipt either commits first (the receipt then sees another generation:
-- 'stale') or after (the receipt is bound to the generation it saw, which the renewal has since moved: hard_stale). Proof: pgTAP + the
-- two-session run recorded in supabase/tests/doc201_hard_copy_ledger.test.sql.
-- DEPLOY. After 20261109150000 §2. Production only on the owner's explicit go. BACKOUT: DROP the functions below, then the table.

CREATE OR REPLACE FUNCTION public.doc201_hard_copy_lock(p_employee_id uuid, p_doc_key text)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('doc201_hard_copy|' || p_employee_id::text || '|' || p_doc_key, 0));
$$;

REVOKE ALL ON FUNCTION public.doc201_hard_copy_lock(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_lock(uuid, text) TO service_role;

-- A record that is only a placeholder for a renewal in flight: a dated type with no expiry and a pending renewal marker / submission.
CREATE OR REPLACE FUNCTION public.doc201_is_pending_stub(
  p_expiry_date date, p_requires_expiry boolean, p_pending_renewal_id uuid, p_employee_id uuid, p_document_type_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT p_expiry_date IS NULL
     AND COALESCE(p_requires_expiry, true)
     AND (
       p_pending_renewal_id IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM public.doc201_renewal_submissions s
         WHERE s.employee_id = p_employee_id AND s.document_type_id = p_document_type_id AND s.status = 'pending'
       )
     );
$$;

REVOKE ALL ON FUNCTION public.doc201_is_pending_stub(date, boolean, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_is_pending_stub(date, boolean, uuid, uuid, uuid) TO authenticated, service_role;

-- The latest receipt-state row of a key: a 'received' row, or a 'cleared' row that undoes a RECEIPT (a 'cleared' row that undoes a promise,
-- section 4, never moves the receipt state: "a receipt always wins" and a promise undo can never clear one). p_submission_id NULL = the
-- current-version lane (rows bound to a generation, any generation, so a receipt of an older version reads hard_stale); a submission id =
-- the pending-renewal lane (rows bound to that submission).
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_latest(p_employee_id uuid, p_doc_key text, p_submission_id uuid DEFAULT NULL)
RETURNS TABLE (id bigint, action text, for_generation uuid, received_on date, note text, recorded_by uuid, created_at timestamptz)
LANGUAGE sql
STABLE
AS $$
  SELECT l.id, l.action, l.for_generation, l.received_on, l.note, l.recorded_by, l.created_at
  FROM public.doc201_hard_copy_receipts l
  WHERE l.employee_id = p_employee_id
    AND l.doc_key = p_doc_key
    AND (l.action = 'received'
         OR (l.action = 'cleared'
             AND EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts t WHERE t.id = l.clears_id AND t.action = 'received')))
    AND CASE WHEN p_submission_id IS NULL THEN l.for_generation IS NOT NULL ELSE l.for_submission_id = p_submission_id END
  ORDER BY l.id DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.doc201_hard_copy_latest(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_latest(uuid, text, uuid) TO authenticated, service_role;

-- The current version of a key (what the writers compare-and-swap against): plain reads, no row locks. LESC = the licence on employees
-- (generation = license_generation; found only while a licence expiry exists). A catalog key = the guard's record unless it is a pending
-- stub. unknown_key: the catalog has no such key.
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_current(p_employee_id uuid, p_doc_key text)
RETURNS TABLE (found boolean, unknown_key boolean, document_type_id uuid, record_id uuid, generation uuid, expiry_date date, issue_date date)
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_type_id   uuid;
  v_requires  boolean;
  v_record_id uuid;
  v_gen       uuid;
  v_expiry    date;
  v_issue     date;
  v_pending   uuid;
  v_found     boolean := false;
BEGIN
  IF p_doc_key = 'lesc' THEN
    SELECT e.license_generation, e.license_expiry_date INTO v_gen, v_expiry
      FROM public.employees e WHERE e.id = p_employee_id;
    v_found := FOUND AND v_expiry IS NOT NULL;
    IF v_found THEN
      SELECT r.issue_date INTO v_issue
        FROM public.employee_document_records r
        JOIN public.document_types dt ON dt.id = r.document_type_id
       WHERE r.employee_id = p_employee_id AND dt.key = 'security_license';
    END IF;
  ELSE
    SELECT dt.id, dt.requires_expiry INTO v_type_id, v_requires FROM public.document_types dt WHERE dt.key = p_doc_key;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, true, NULL::uuid, NULL::uuid, NULL::uuid, NULL::date, NULL::date;
      RETURN;
    END IF;
    SELECT r.id, r.generation, r.expiry_date, r.issue_date, r.pending_renewal_id
      INTO v_record_id, v_gen, v_expiry, v_issue, v_pending
      FROM public.employee_document_records r
     WHERE r.employee_id = p_employee_id AND r.document_type_id = v_type_id;
    v_found := FOUND AND NOT public.doc201_is_pending_stub(v_expiry, v_requires, v_pending, p_employee_id, v_type_id);
  END IF;
  v_found := v_found AND v_gen IS NOT NULL;
  RETURN QUERY SELECT v_found, false, v_type_id, v_record_id, v_gen, v_expiry, v_issue;
END;
$$;

REVOKE ALL ON FUNCTION public.doc201_hard_copy_current(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_current(uuid, text) TO service_role;

-- ---------------------------------------------------------------------------
-- the writer
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_record_hard_copy(
  p_employee_id          uuid,
  p_doc_key              text,
  p_action               text,
  p_received_on          date,
  p_note                 text,
  p_expected_generation  uuid,
  p_expected_receipt_id  bigint,
  p_clears_id            bigint,
  p_actor                uuid,
  p_today                date,
  p_for_submission_id    uuid DEFAULT NULL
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
  v_note        text;
  v_type_id     uuid;
  v_record_id   uuid;
  v_gen         uuid;
  v_issue       date;
  v_cur         record;
  v_eff_id      bigint;
  v_target      public.doc201_hard_copy_receipts%ROWTYPE;
  v_prior_clear bigint;
  v_new_id      bigint;
  v_latest      record;
  v_sub         record;
BEGIN
  -- ---- static argument checks (no reads) --------------------------------------------------------------------------------------
  -- exactly one lane: the current version (p_expected_generation, compare-and-swap) or a pending renewal (p_for_submission_id)
  IF p_employee_id IS NULL OR p_doc_key IS NULL OR p_action IS NULL OR p_actor IS NULL OR p_today IS NULL
     OR (p_expected_generation IS NULL AND p_for_submission_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  IF p_expected_generation IS NOT NULL AND p_for_submission_id IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'exactly_one_lane', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  IF p_action NOT IN ('received', 'cleared') OR p_doc_key = 'security_license' THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_action_or_key', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  IF (p_action = 'received') <> (p_received_on IS NOT NULL) OR (p_action = 'cleared') <> (p_clears_id IS NOT NULL) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'action_arguments', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  v_note := NULLIF(btrim(p_note), '');
  IF v_note IS NOT NULL AND char_length(v_note) > 200 THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'note_too_long', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  -- p_actor comes from the server action's session; the writer only checks that it names a profile (recorded_by carries no FK).
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;

  -- ---- the pending lane: lock the submission row (FOR SHARE) BEFORE the advisory lock, the order of every pending-lane writer -----
  IF p_for_submission_id IS NOT NULL THEN
    SELECT s.status, s.employee_id, s.document_type_id, s.issue_date,
           CASE WHEN dt.key = 'security_license' THEN 'lesc' ELSE dt.key END AS doc_key
      INTO v_sub
      FROM public.doc201_renewal_submissions s
      JOIN public.document_types dt ON dt.id = s.document_type_id
     WHERE s.id = p_for_submission_id
       FOR SHARE OF s;
    IF NOT FOUND OR v_sub.status <> 'pending' OR v_sub.employee_id <> p_employee_id OR v_sub.doc_key <> p_doc_key THEN
      RETURN jsonb_build_object('status', 'not_pending', 'receipt_id', NULL, 'current_generation', NULL);
    END IF;
  END IF;

  PERFORM public.doc201_hard_copy_lock(p_employee_id, p_doc_key);

  -- ---- cleared: the row being undone ------------------------------------------------------------------------------------------
  IF p_action = 'cleared' THEN
    SELECT * INTO v_target FROM public.doc201_hard_copy_receipts t WHERE t.id = p_clears_id;
    IF NOT FOUND OR v_target.employee_id <> p_employee_id OR v_target.doc_key <> p_doc_key OR v_target.action <> 'received'
       OR v_target.for_submission_id IS DISTINCT FROM p_for_submission_id THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_a_receipt_of_this_key', 'receipt_id', NULL, 'current_generation', NULL);
    END IF;
    -- idempotent: a retry after a lost response finds its undo already written.
    SELECT c.id INTO v_prior_clear
      FROM public.doc201_hard_copy_receipts c
     WHERE c.action = 'cleared' AND c.clears_id = p_clears_id
     ORDER BY c.id DESC LIMIT 1;
    IF v_prior_clear IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'ok', 'receipt_id', v_prior_clear, 'current_generation', NULL, 'already', true);
    END IF;
  END IF;

  -- ---- the current version: plain reads, no row locks (doc201_hard_copy_current, shared with the promise writers) -------------
  SELECT * INTO v_cur FROM public.doc201_hard_copy_current(p_employee_id, p_doc_key);
  IF v_cur.unknown_key THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_doc_key', 'receipt_id', NULL, 'current_generation', NULL);
  END IF;
  v_record_id := v_cur.record_id;

  IF p_for_submission_id IS NULL THEN
    v_type_id := v_cur.document_type_id;
    v_gen := v_cur.generation;
    v_issue := v_cur.issue_date;

    IF NOT v_cur.found THEN
      RETURN jsonb_build_object('status', 'no_document', 'receipt_id', NULL, 'current_generation', NULL);
    END IF;

    -- ---- compare-and-swap -----------------------------------------------------------------------------------------------------
    IF p_expected_generation <> v_gen THEN
      RETURN jsonb_build_object('status', 'stale', 'receipt_id', NULL, 'current_generation', v_gen);
    END IF;

    -- The effective receipt of the CURRENT generation (what the dialog showed): the latest row, when it is a 'received' for v_gen.
    SELECT l.* INTO v_latest FROM public.doc201_hard_copy_latest(p_employee_id, p_doc_key) l;
    IF v_latest.id IS NOT NULL AND v_latest.action = 'received' AND v_latest.for_generation = v_gen THEN
      v_eff_id := v_latest.id;
    END IF;
  ELSE
    -- The pending lane has no generation to compare: the compare-and-swap is the submission (still pending, checked above) and the
    -- effective receipt of that lane.
    v_type_id := CASE WHEN p_doc_key = 'lesc' THEN NULL ELSE v_sub.document_type_id END;
    v_issue := v_sub.issue_date;
    SELECT l.* INTO v_latest FROM public.doc201_hard_copy_latest(p_employee_id, p_doc_key, p_for_submission_id) l;
    IF v_latest.id IS NOT NULL AND v_latest.action = 'received' THEN
      v_eff_id := v_latest.id;
    END IF;
  END IF;
  IF p_expected_receipt_id IS DISTINCT FROM v_eff_id THEN
    RETURN jsonb_build_object('status', 'stale', 'receipt_id', NULL, 'current_generation', v_gen);
  END IF;

  IF p_action = 'received' THEN
    IF p_received_on > p_today THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'received_on_future', 'receipt_id', NULL, 'current_generation', v_gen);
    END IF;
    IF v_issue IS NOT NULL AND p_received_on < v_issue THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'received_before_issue_date', 'receipt_id', NULL, 'current_generation', v_gen);
    END IF;
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, received_on, note, recorded_by)
    VALUES
      (p_employee_id, v_type_id, p_doc_key, v_record_id, v_gen, p_for_submission_id, 'received', p_received_on, v_note, p_actor)
    RETURNING id INTO v_new_id;
  ELSE
    -- only the current effective receipt can be undone
    IF v_eff_id IS NULL OR v_eff_id <> p_clears_id THEN
      RETURN jsonb_build_object('status', 'stale', 'receipt_id', NULL, 'current_generation', v_gen);
    END IF;
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, clears_id, note, recorded_by)
    VALUES
      (p_employee_id, v_type_id, p_doc_key, v_target.for_record_id, v_target.for_generation, v_target.for_submission_id, 'cleared',
       p_clears_id, v_note, p_actor)
    RETURNING id INTO v_new_id;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'receipt_id', v_new_id, 'current_generation', v_gen);
END;
$$;

COMMENT ON FUNCTION public.doc201_record_hard_copy(uuid, text, text, date, text, uuid, bigint, bigint, uuid, date, uuid) IS
  'Records a hard-copy receipt (action received) or undoes one (action cleared, p_clears_id = the current receipt). Exactly one lane: the CURRENT version (p_expected_generation, compare-and-swap; LESC: employees.license_generation) or a PENDING renewal (p_for_submission_id; the receipt is bound to the submission and carried to the new version on approval; not_pending unless that submission is still pending for this guard and document; the compare-and-swap is the submission plus p_expected_receipt_id). Advisory-locked per (employee, doc_key); the pending lane takes the submission row FOR SHARE first. p_expected_receipt_id = the current effective receipt the dialog saw, or NULL: mismatch = stale. received_on must be <= p_today (PHT today from the action) and >= the document issue date when known (the submission''s issue date in the pending lane). A deleted record, a pending stub or a licence-less employee = no_document (current lane). p_actor is the profile of the session user, supplied by the server action, never by the client. Returns {status ok|stale|no_document|not_pending|invalid, receipt_id, current_generation}; a repeated undo returns ok with the existing undo row. Service role only.';

-- SECURITY: this writer must never become callable by a browser-facing role (h28).
REVOKE ALL ON FUNCTION public.doc201_record_hard_copy(uuid, text, text, date, text, uuid, bigint, bigint, uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_record_hard_copy(uuid, text, text, date, text, uuid, bigint, bigint, uuid, date, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- the projection predicate, written once
-- ---------------------------------------------------------------------------
-- LANES (R8-1, section 4 promises). One row per active guard x document that EXISTS in the 'current' lane (every catalog type's record,
-- NULL expiry included; the Security License type is excluded, R4-5; pending stubs are not documents; plus one 'lesc' row per employee
-- licence: generation = employees.license_generation, the file judged from the security_license record's file_license_generation), AND
-- one row in the 'pending' lane per pending renewal submission of an active guard (a pending stub or a guard with no current document has
-- a pending lane and no current lane). The pending lane has its own identity: receipts, promises and collected marks bound to
-- for_submission_id, plus the promise on the submission row. Rows bound to a rejected / withdrawn submission are DERIVED 'cancelled'
-- (lane_state; nothing is stored): they appear only when p_include_cancelled is true (the HR "paper received for a rejected / withdrawn
-- renewal" list); a reopen (status pending) makes them 'active' again with the same promise_id and date.
-- INVOKER: the caller's RLS applies to every table it reads, so a scope the caller cannot read yields no rows, never "missing". The
-- LESC and pending-lane rows come from tables every active user can read (employees, doc201_renewal_submissions), so they carry the
-- ledger's audience themselves (doc201_copy_audience_all + the guard's own user_id / linked_user_ids). Active = the 201 module's rule (not dismissed / backout / resigned /
-- awol_permanent / deceased). No SET clause on purpose: that is what lets the planner inline this into the callers' filters.
--   soft_state  none (no file) | unverified (file, no stamp) | current (stamp = generation) | old (stamp <> generation) | pending (the
--               scan of a pending submission, awaiting approval: pending lane only)
--   hard_*      the effective receipt of the lane; hard_stale = (current lane) the latest receipt is for an older generation
--   possession  with_hr (effective receipt) | with_supervisor (effective collected mark) | with_guard
--   deadline    none | due | overdue; due_date = the active promise's promised_by; overdue_days = p_today - promised_by when overdue.
--               'none' without an active promise, with an effective receipt (a receipt always wins) and for a cancelled lane.
--   promise_*   the ACTIVE promise of the lane: the latest (made_at, ledger id) non-cleared promised row bound to the lane -- a newer promise
--               replaces an older one, both stay in the ledger; an undone promise reveals the previous one; the submission-row promise is
--               a candidate in the pending lane. An effective collected mark takes precedence over a will_submit promise of the lane (it
--               fulfils it; the supervisor is accountable for the hand-over); undoing the collected mark restores the guard's promise.
--               All NULL while a receipt is effective. promise_ledger_id is the row an undo targets (NULL for the submission-row promise).
CREATE OR REPLACE FUNCTION public.doc201_copy_audience_all()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  -- The row-independent half of the doc201_hard_copy_receipts_read predicate: the caller reads every guard's ledger (an active admin tier
  -- user or an active supervisor), or bypasses RLS altogether (the service role, the owner: row_security_active() is false for it). The
  -- callers add the row half (the guard themself via user_id / linked_user_ids) inline and call this inside (SELECT ...) so it is ONE
  -- InitPlan per query, not a per-row call.
  SELECT NOT (SELECT row_security_active('public.doc201_hard_copy_receipts'::regclass))
      OR (SELECT public.is_active_user()
          AND (public.is_admin_tier()
               OR EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = (SELECT auth.uid()) AND pr.roles && ARRAY['supervisor'::text])))
$$;

REVOKE ALL ON FUNCTION public.doc201_copy_audience_all() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_audience_all() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.doc201_copy_rows(
  p_today             date,
  p_detachment_id     uuid DEFAULT NULL,
  p_employee_ids      uuid[] DEFAULT NULL,
  p_include_cancelled boolean DEFAULT false
)
RETURNS TABLE (
  employee_id          uuid,
  guard_name           text,
  guard_code           text,
  detachment_id        uuid,
  detachment_name      text,
  document_type_id     uuid,
  doc_key              text,
  doc_label            text,
  record_id            uuid,
  issue_date           date,
  expiry_date          date,
  generation           uuid,
  is_expired           boolean,
  soft_state           text,
  hard_receipt_id      bigint,
  hard_received_on     date,
  hard_received_by     uuid,
  hard_received_by_name text,
  hard_note            text,
  hard_stale           boolean,
  lane                 text,
  submission_id        uuid,
  lane_state           text,
  possession           text,
  deadline             text,
  due_date             date,
  overdue_days         int,
  promise_id           uuid,
  promise_kind         text,
  promised_by          date,
  promise_made_at      timestamptz,
  promise_ledger_id    bigint,
  promise_source       text,
  promiser_role        text,
  promiser_name        text,
  promise_recorded_by  uuid,
  promise_recorded_by_name text,
  collected_by_name    text,
  collected_on         date,
  promise_version_check text
)
LANGUAGE sql
STABLE
AS $$
  SELECT x.employee_id, x.guard_name, x.guard_code, x.detachment_id, x.detachment_name, x.document_type_id, x.doc_key, x.doc_label,
         x.record_id, x.issue_date, x.expiry_date, x.generation,
         COALESCE(x.expiry_date < p_today, false) AS is_expired,
         x.soft_state,
         CASE WHEN x.has_receipt THEN x.lr_id END AS hard_receipt_id,
         CASE WHEN x.has_receipt THEN x.lr_on END AS hard_received_on,
         CASE WHEN x.has_receipt THEN x.lr_by END AS hard_received_by,
         CASE WHEN x.has_receipt THEN (SELECT pb.full_name FROM public.profiles pb WHERE pb.id = x.lr_by) END AS hard_received_by_name,
         CASE WHEN x.has_receipt THEN x.lr_note END AS hard_note,
         COALESCE(x.lane = 'current' AND x.lr_action = 'received' AND x.lr_gen <> x.generation, false) AS hard_stale,
         x.lane, x.submission_id, x.lane_state,
         CASE WHEN x.has_receipt THEN 'with_hr' WHEN ap.promise_kind = 'collected' THEN 'with_supervisor' ELSE 'with_guard' END AS possession,
         CASE WHEN ap.promise_id IS NULL OR x.lane_state <> 'active' THEN 'none'
              WHEN ap.promised_by < p_today THEN 'overdue'
              ELSE 'due' END AS deadline,
         CASE WHEN ap.promise_id IS NOT NULL AND x.lane_state = 'active' THEN ap.promised_by END AS due_date,
         CASE WHEN ap.promise_id IS NOT NULL AND x.lane_state = 'active' AND ap.promised_by < p_today
              THEN p_today - ap.promised_by END AS overdue_days,
         ap.promise_id, ap.promise_kind, ap.promised_by, ap.made_at AS promise_made_at, ap.ledger_id AS promise_ledger_id,
         ap.src AS promise_source, ap.promiser_role,
         CASE ap.promiser_role
           WHEN 'guard' THEN (SELECT COALESCE(NULLIF(pe.full_name, ''), btrim(concat_ws(' ', pe.first_name, pe.last_name)))
                                FROM public.employees pe WHERE pe.id = ap.promiser_employee_id)
           ELSE (SELECT pp.full_name FROM public.profiles pp WHERE pp.id = ap.promiser_user_id) END AS promiser_name,
         ap.recorded_by AS promise_recorded_by,
         (SELECT prb.full_name FROM public.profiles prb WHERE prb.id = ap.recorded_by) AS promise_recorded_by_name,
         CASE WHEN ap.promise_kind = 'collected'
              THEN (SELECT pp2.full_name FROM public.profiles pp2 WHERE pp2.id = ap.promiser_user_id) END AS collected_by_name,
         ap.collected_on,
         ap.version_check AS promise_version_check
  FROM (
    SELECT d.*,
           lr.id AS lr_id, lr.action AS lr_action, lr.for_generation AS lr_gen, lr.received_on AS lr_on, lr.note AS lr_note,
           lr.recorded_by AS lr_by,
           COALESCE(lr.action = 'received' AND (d.lane = 'pending' OR lr.for_generation = d.generation), false) AS has_receipt
    FROM (
      SELECT e.id AS employee_id,
             COALESCE(NULLIF(e.full_name, ''), btrim(concat_ws(' ', e.first_name, e.last_name))) AS guard_name,
             e.guard_code, e.detachment_id, dd.name AS detachment_name,
             r.document_type_id, dt.key AS doc_key, dt.label AS doc_label,
             r.id AS record_id, r.issue_date, r.expiry_date, r.generation,
             CASE WHEN r.file_path IS NULL THEN 'none'
                  WHEN r.file_generation IS NULL THEN 'unverified'
                  WHEN r.file_generation = r.generation THEN 'current'
                  ELSE 'old' END AS soft_state,
             'current'::text AS lane, NULL::uuid AS submission_id, 'active'::text AS lane_state
        FROM public.employees e
        JOIN public.employee_document_records r ON r.employee_id = e.id
        JOIN public.document_types dt ON dt.id = r.document_type_id
        LEFT JOIN public.detachments dd ON dd.id = e.detachment_id
       WHERE (e.status IS NULL OR e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
         AND dt.key <> 'security_license'
         AND NOT public.doc201_is_pending_stub(r.expiry_date, dt.requires_expiry, r.pending_renewal_id, r.employee_id, r.document_type_id)
         AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
         AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
      UNION ALL
      SELECT e.id AS employee_id,
             COALESCE(NULLIF(e.full_name, ''), btrim(concat_ws(' ', e.first_name, e.last_name))) AS guard_name,
             e.guard_code, e.detachment_id, dd.name AS detachment_name,
             NULL::uuid AS document_type_id, 'lesc'::text AS doc_key,
             COALESCE((SELECT st.label FROM public.document_types st WHERE st.key = 'security_license'), 'Security License (LESC)') AS doc_label,
             sr.id AS record_id, sr.issue_date, e.license_expiry_date AS expiry_date, e.license_generation AS generation,
             CASE WHEN sr.file_path IS NULL THEN 'none'
                  WHEN sr.file_license_generation IS NULL THEN 'unverified'
                  WHEN sr.file_license_generation = e.license_generation THEN 'current'
                  ELSE 'old' END AS soft_state,
             'current'::text AS lane, NULL::uuid AS submission_id, 'active'::text AS lane_state
        FROM public.employees e
        LEFT JOIN public.detachments dd ON dd.id = e.detachment_id
        LEFT JOIN public.employee_document_records sr
               ON sr.employee_id = e.id
              AND sr.document_type_id = (SELECT st.id FROM public.document_types st WHERE st.key = 'security_license')
       WHERE e.license_expiry_date IS NOT NULL
         AND (e.status IS NULL OR e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
         -- The LESC row comes from employees, which every active user can read, so it carries the ledger's audience itself (the record
         -- rows already inherit edr_read's). Without it a guard would see every other guard's licence as "hard missing" -- a false
         -- finding, not an empty scope (R3 "narrower receipt RLS").
         AND ((SELECT public.doc201_copy_audience_all()) OR e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
         AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
         AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
      UNION ALL
      -- the pending lane: one row per pending renewal submission (plus, on request, the rejected / withdrawn ones that still hold a
      -- commitment: a promise on the submission row or a ledger row bound to it -> lane_state 'cancelled').
      SELECT e.id AS employee_id,
             COALESCE(NULLIF(e.full_name, ''), btrim(concat_ws(' ', e.first_name, e.last_name))) AS guard_name,
             e.guard_code, e.detachment_id, dd.name AS detachment_name,
             CASE WHEN dt.key = 'security_license' THEN NULL::uuid ELSE s.document_type_id END AS document_type_id,
             CASE WHEN dt.key = 'security_license' THEN 'lesc' ELSE dt.key END AS doc_key,
             dt.label AS doc_label,
             r.id AS record_id, s.issue_date, s.proposed_expiry AS expiry_date, NULL::uuid AS generation,
             'pending'::text AS soft_state,
             'pending'::text AS lane, s.id AS submission_id,
             CASE WHEN s.status = 'pending' THEN 'active' ELSE 'cancelled' END AS lane_state
        FROM public.doc201_renewal_submissions s
        JOIN public.employees e ON e.id = s.employee_id
        JOIN public.document_types dt ON dt.id = s.document_type_id
        LEFT JOIN public.detachments dd ON dd.id = e.detachment_id
        LEFT JOIN public.employee_document_records r ON r.employee_id = s.employee_id AND r.document_type_id = s.document_type_id
       WHERE (s.status = 'pending'
              OR (p_include_cancelled AND s.status IN ('rejected', 'withdrawn')
                  AND (s.hard_copy_promise_id IS NOT NULL
                       OR EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts b WHERE b.for_submission_id = s.id))))
         AND (e.status IS NULL OR e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
         AND ((SELECT public.doc201_copy_audience_all()) OR e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
         AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
         AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
    ) d
    LEFT JOIN LATERAL public.doc201_hard_copy_latest(d.employee_id, d.doc_key, d.submission_id) lr ON true
  ) x
  LEFT JOIN LATERAL (
    SELECT c.*
      FROM (
        SELECT p.id AS ledger_id, p.promise_id, p.promise_kind, p.promised_by, p.made_at, p.collected_on, p.promiser_role,
               p.promiser_employee_id, p.promiser_user_id, p.recorded_by, p.version_check, 'ledger'::text AS src
          FROM public.doc201_hard_copy_receipts p
         WHERE p.employee_id = x.employee_id AND p.doc_key = x.doc_key AND p.action = 'promised'
           AND CASE WHEN x.lane = 'current' THEN p.for_generation = x.generation ELSE p.for_submission_id = x.submission_id END
           AND NOT EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts c2 WHERE c2.action = 'cleared' AND c2.clears_id = p.id)
        UNION ALL
        SELECT NULL::bigint, s2.hard_copy_promise_id, s2.hard_copy_promise_kind, s2.hard_copy_promised_by, s2.hard_copy_promise_made_at,
               s2.hard_copy_collected_on, s2.hard_copy_promiser_role, s2.hard_copy_promiser_employee_id, s2.hard_copy_promiser_user_id,
               s2.hard_copy_promise_recorded_by, NULL::text, 'submission'::text
          FROM public.doc201_renewal_submissions s2
         WHERE x.lane = 'pending' AND s2.id = x.submission_id AND s2.hard_copy_promise_id IS NOT NULL
      ) c
     ORDER BY (c.promise_kind = 'collected') DESC, c.made_at DESC, c.ledger_id DESC NULLS LAST
     LIMIT 1
  ) ap ON NOT x.has_receipt
$$;

COMMENT ON FUNCTION public.doc201_copy_rows(date, uuid, uuid[], boolean) IS
  'The hard/soft copy projection predicate: one row per active guard x existing document in the current lane, plus one per pending renewal submission in the pending lane (LESC included, Security License record excluded, pending stubs excluded from the current lane); possession / deadline / active promise per lane. p_include_cancelled adds the rejected / withdrawn submissions that hold a commitment (lane_state cancelled). SECURITY INVOKER: the caller''s RLS applies. The status RPC, the count RPC and the counts-by-detachment RPCs all read this; extend it here, never beside it.';

REVOKE ALL ON FUNCTION public.doc201_copy_rows(date, uuid, uuid[], boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_rows(date, uuid, uuid[], boolean) TO authenticated, service_role;

-- The filter values, written once (hard_missing = no effective receipt in the lane; soft_missing = no CURRENT scan, i.e. none / old /
-- unverified, current lane only; promised = an active promise or collected mark; promise_overdue = that promise is past its date;
-- with_supervisor = an effective collected mark).
CREATE OR REPLACE FUNCTION public.doc201_copy_filter_match(
  p_filter text, p_lane text, p_soft_state text, p_hard_receipt_id bigint, p_possession text, p_deadline text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_filter
    WHEN 'hard_missing' THEN p_hard_receipt_id IS NULL
    WHEN 'soft_missing' THEN p_lane = 'current' AND p_soft_state <> 'current'
    WHEN 'both_missing' THEN p_lane = 'current' AND p_hard_receipt_id IS NULL AND p_soft_state <> 'current'
    WHEN 'promised' THEN p_deadline <> 'none'
    WHEN 'promise_overdue' THEN p_deadline = 'overdue'
    WHEN 'with_supervisor' THEN p_possession = 'with_supervisor'
    ELSE true
  END
$$;

REVOKE ALL ON FUNCTION public.doc201_copy_filter_match(text, text, text, bigint, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_filter_match(text, text, text, bigint, text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- the RPCs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_copy_status(
  p_today          date,
  p_detachment_id  uuid DEFAULT NULL,
  p_employee_ids   uuid[] DEFAULT NULL,
  p_filter         text DEFAULT NULL,
  p_sort           text DEFAULT NULL,
  p_limit          int DEFAULT 100,
  p_offset         int DEFAULT 0
)
RETURNS TABLE (
  employee_id          uuid,
  guard_name           text,
  guard_code           text,
  detachment_id        uuid,
  detachment_name      text,
  document_type_id     uuid,
  doc_key              text,
  doc_label            text,
  record_id            uuid,
  issue_date           date,
  expiry_date          date,
  generation           uuid,
  is_expired           boolean,
  soft_state           text,
  hard_receipt_id      bigint,
  hard_received_on     date,
  hard_received_by     uuid,
  hard_received_by_name text,
  hard_note            text,
  hard_stale           boolean,
  lane                 text,
  submission_id        uuid,
  lane_state           text,
  possession           text,
  deadline             text,
  due_date             date,
  overdue_days         int,
  promise_id           uuid,
  promise_kind         text,
  promised_by          date,
  promise_made_at      timestamptz,
  promise_ledger_id    bigint,
  promise_source       text,
  promiser_role        text,
  promiser_name        text,
  promise_recorded_by  uuid,
  promise_recorded_by_name text,
  collected_by_name    text,
  collected_on         date,
  promise_version_check text
)
LANGUAGE plpgsql
STABLE
SET search_path = public
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_key  text;
  v_desc boolean;
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_copy_status: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_filter IS NOT NULL AND p_filter NOT IN ('hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor') THEN
    RAISE EXCEPTION 'doc201_copy_status: unknown filter' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'doc201_copy_status: limit must be 1..1000 and offset >= 0' USING ERRCODE = '22023';
  END IF;
  -- sort allowlist: <column> or <column>_desc; the tiebreak (employee_id, doc_key, lane) keeps pages stable (h17)
  v_desc := COALESCE(p_sort LIKE '%\_desc', false);
  v_key := CASE WHEN v_desc THEN left(p_sort, length(p_sort) - 5) ELSE p_sort END;
  IF v_key IS NOT NULL AND v_key NOT IN ('guard_name', 'guard_code', 'detachment_name', 'doc_label', 'expiry_date', 'hard_received_on',
                                         'soft_state', 'due_date', 'overdue_days') THEN
    RAISE EXCEPTION 'doc201_copy_status: unknown sort' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT r.employee_id, r.guard_name, r.guard_code, r.detachment_id, r.detachment_name, r.document_type_id, r.doc_key, r.doc_label,
         r.record_id, r.issue_date, r.expiry_date, r.generation, r.is_expired, r.soft_state, r.hard_receipt_id, r.hard_received_on,
         r.hard_received_by, r.hard_received_by_name, r.hard_note, r.hard_stale,
         r.lane, r.submission_id, r.lane_state, r.possession, r.deadline, r.due_date, r.overdue_days, r.promise_id, r.promise_kind,
         r.promised_by, r.promise_made_at, r.promise_ledger_id, r.promise_source, r.promiser_role, r.promiser_name,
         r.promise_recorded_by, r.promise_recorded_by_name, r.collected_by_name, r.collected_on, r.promise_version_check
    FROM public.doc201_copy_rows(p_today, p_detachment_id, p_employee_ids) r
   WHERE public.doc201_copy_filter_match(p_filter, r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)
   ORDER BY
     CASE WHEN v_key = 'guard_name' AND NOT v_desc THEN r.guard_name END ASC NULLS LAST,
     CASE WHEN v_key = 'guard_name' AND v_desc THEN r.guard_name END DESC NULLS LAST,
     CASE WHEN v_key = 'guard_code' AND NOT v_desc THEN r.guard_code END ASC NULLS LAST,
     CASE WHEN v_key = 'guard_code' AND v_desc THEN r.guard_code END DESC NULLS LAST,
     CASE WHEN v_key = 'detachment_name' AND NOT v_desc THEN r.detachment_name END ASC NULLS LAST,
     CASE WHEN v_key = 'detachment_name' AND v_desc THEN r.detachment_name END DESC NULLS LAST,
     CASE WHEN v_key = 'doc_label' AND NOT v_desc THEN r.doc_label END ASC NULLS LAST,
     CASE WHEN v_key = 'doc_label' AND v_desc THEN r.doc_label END DESC NULLS LAST,
     CASE WHEN v_key = 'expiry_date' AND NOT v_desc THEN r.expiry_date END ASC NULLS LAST,
     CASE WHEN v_key = 'expiry_date' AND v_desc THEN r.expiry_date END DESC NULLS LAST,
     CASE WHEN v_key = 'hard_received_on' AND NOT v_desc THEN r.hard_received_on END ASC NULLS LAST,
     CASE WHEN v_key = 'hard_received_on' AND v_desc THEN r.hard_received_on END DESC NULLS LAST,
     CASE WHEN v_key = 'due_date' AND NOT v_desc THEN r.due_date END ASC NULLS LAST,
     CASE WHEN v_key = 'due_date' AND v_desc THEN r.due_date END DESC NULLS LAST,
     CASE WHEN v_key = 'overdue_days' AND NOT v_desc THEN r.overdue_days END ASC NULLS LAST,
     CASE WHEN v_key = 'overdue_days' AND v_desc THEN r.overdue_days END DESC NULLS LAST,
     CASE WHEN v_key = 'soft_state' THEN
       CASE r.soft_state WHEN 'none' THEN 0 WHEN 'unverified' THEN 1 WHEN 'old' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END * CASE WHEN v_desc THEN -1 ELSE 1 END
     END ASC NULLS LAST,
     r.employee_id, r.doc_key, r.lane
   LIMIT p_limit OFFSET p_offset;
END;
$$;

COMMENT ON FUNCTION public.doc201_copy_status(date, uuid, uuid[], text, text, int, int) IS
  'Hard/soft copy status, one row per active guard x existing document and lane (current / pending renewal; LESC included). Filters: hard_missing (no effective receipt in the lane) | soft_missing and both_missing (no current scan: none/old/unverified; current lane only) | promised (an active promise or collected mark) | promise_overdue | with_supervisor. Sort: guard_name | guard_code | detachment_name | doc_label | expiry_date | hard_received_on | soft_state | due_date | overdue_days, optional _desc suffix; ties broken by (employee_id, doc_key, lane). 1..1000 rows per page (PostgREST caps at 1000); exact total from doc201_copy_status_count. SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.doc201_copy_status(date, uuid, uuid[], text, text, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_status(date, uuid, uuid[], text, text, int, int) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.doc201_copy_status_count(
  p_today          date,
  p_detachment_id  uuid DEFAULT NULL,
  p_employee_ids   uuid[] DEFAULT NULL,
  p_filter         text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = public
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  v_n bigint;
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_copy_status_count: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_filter IS NOT NULL AND p_filter NOT IN ('hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor') THEN
    RAISE EXCEPTION 'doc201_copy_status_count: unknown filter' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_n
    FROM public.doc201_copy_rows(p_today, p_detachment_id, p_employee_ids) r
   WHERE public.doc201_copy_filter_match(p_filter, r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline);
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.doc201_copy_status_count(date, uuid, uuid[], text) IS
  'Exact row count of doc201_copy_status for the same arguments (same predicate, same filter). SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.doc201_copy_status_count(date, uuid, uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_status_count(date, uuid, uuid[], text) TO authenticated, service_role;

-- Current-lane documents (not expired; undated counts as current) of active guards with no current receipt, per detachment x doc key.
-- Guards without a detachment have no row (same as the expired-counts RPCs). Built on doc201_copy_rows, so it equals the projection per
-- detachment. (The lane-aware counts, with promises, are doc201_hard_copy_counts_by_detachment in section 4.)
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_missing_by_detachment(p_today date)
RETURNS TABLE (detachment_id uuid, doc_key text, missing_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT r.detachment_id, r.doc_key, count(*)::bigint AS missing_count
    FROM public.doc201_copy_rows(p_today) r
   WHERE r.detachment_id IS NOT NULL
     AND r.lane = 'current'
     AND NOT r.is_expired
     AND r.hard_receipt_id IS NULL
   GROUP BY r.detachment_id, r.doc_key
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_missing_by_detachment(date) IS
  'Per detachment x doc key: current-lane (non-expired or undated) documents of active guards with no current hard-copy receipt. Same predicate as doc201_copy_status (doc201_copy_rows). SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.doc201_hard_copy_missing_by_detachment(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_missing_by_detachment(date) TO authenticated, service_role;

-- §3 scan history -------------------------------------------------------------------------------------------------------------
-- Purge writers for doc201_scan_history (20261109150000 §3). Two steps plus the daily sweep's reader, all SECURITY DEFINER, pinned
-- search_path, EXECUTE service_role only (the session has no write path to the archive: R9-11 b). The app deletes the storage object
-- BETWEEN begin and finish:
--   doc201_scan_history_purge_begin(history_id, actor, reason)   FOR UPDATE on the history row, re-checks "no live reference" (a record
--                                                                or a pending renewal submission still pointing at the path), sets
--                                                                purge_state 'pending' and returns {status, file_path, bucket}.
--   doc201_scan_history_purge_finish(history_id, actor)          stamps 'purged'; idempotent; refuses while the object is still in
--                                                                storage.objects (a stamp must never claim a delete that did not happen).
--   doc201_scan_history_sweep_candidates(limit)                  rows left 'pending' (storage delete done, stamp failed -- or the delete
--                                                                itself failed) + rows whose object is already gone (an old app build
--                                                                deleted it after the trigger archived it: reason 'missing'). The sweep
--                                                                calls begin('missing') then finish for those; begin('missing') is
--                                                                refused while the object still exists.
-- Statuses (jsonb 'status'): begin -> pending | already_purged | live_reference | object_exists | not_found | invalid;
--                            finish -> purged | already_purged | not_pending | object_exists | not_found.
-- Employee delete (R9-2): deleteEmployee removes NO storage objects (it only deletes the employees row and lets the database cascade), so
-- the history follows the same rule: nothing is purged, the rows and their objects stay (a later 'employee_deleted' purge is a plain
-- begin/finish on the rows by employee_id, no new SQL needed).
-- DEPLOY. After 20261109150000 §3. Production only on the owner's explicit go. BACKOUT: DROP the three functions.

CREATE OR REPLACE FUNCTION public.doc201_scan_history_purge_begin(p_history_id bigint, p_actor uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.doc201_scan_history%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('manual', 'missing', 'employee_deleted', 'retention') THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  SELECT * INTO v_row FROM public.doc201_scan_history WHERE id = p_history_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_row.purge_state = 'purged' THEN
    RETURN jsonb_build_object('status', 'already_purged', 'file_path', v_row.file_path, 'bucket', 'employee-documents');
  END IF;

  -- Serialise with edr_refuse_purged_file_path on the PATH (same key): an attach that has not committed yet makes this wait, and then
  -- the live-reference read below (a new statement, a new snapshot) sees its record; an attach that comes after our commit sees 'pending'
  -- and is refused. Lock order: the history row (above), then this lock; the trigger takes only this lock, so there is no cycle.
  PERFORM pg_advisory_xact_lock(hashtextextended('doc201_scan_path|' || v_row.file_path, 0));

  -- No live reference: the object may be the CURRENT scan of a record, or the file of a pending renewal.
  IF EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = v_row.file_path)
     OR EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.status = 'pending' AND s.file_path = v_row.file_path) THEN
    RETURN jsonb_build_object('status', 'live_reference', 'file_path', v_row.file_path, 'bucket', 'employee-documents');
  END IF;

  IF p_reason = 'missing'
     AND EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = v_row.file_path) THEN
    RETURN jsonb_build_object('status', 'object_exists', 'file_path', v_row.file_path, 'bucket', 'employee-documents');
  END IF;

  IF v_row.purge_state IS NULL THEN
    UPDATE public.doc201_scan_history
       SET purge_state = 'pending', purge_reason = p_reason, purge_requested_at = now(), purge_requested_by = p_actor
     WHERE id = p_history_id;
  END IF;   -- already 'pending': keep the first request's reason / actor; the caller just retries the delete

  RETURN jsonb_build_object('status', 'pending', 'file_path', v_row.file_path, 'bucket', 'employee-documents');
END;
$$;

COMMENT ON FUNCTION public.doc201_scan_history_purge_begin(bigint, uuid, text) IS
  'Step 1 of a scan purge (20261109150100, section 3 scan history). Locks the history row, refuses while a record or pending renewal still points at the path (live_reference), sets purge_state pending, returns {status, file_path, bucket}. Idempotent on a pending row. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_scan_history_purge_begin(bigint, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_scan_history_purge_begin(bigint, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_scan_history_purge_finish(p_history_id bigint, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.doc201_scan_history%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.doc201_scan_history WHERE id = p_history_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_row.purge_state = 'purged' THEN
    RETURN jsonb_build_object('status', 'already_purged');
  END IF;
  IF v_row.purge_state IS DISTINCT FROM 'pending' THEN
    RETURN jsonb_build_object('status', 'not_pending');
  END IF;
  IF EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = v_row.file_path) THEN
    RETURN jsonb_build_object('status', 'object_exists');
  END IF;

  UPDATE public.doc201_scan_history
     SET purge_state = 'purged', purged_at = now(), purged_by = p_actor
   WHERE id = p_history_id;
  RETURN jsonb_build_object('status', 'purged');
END;
$$;

COMMENT ON FUNCTION public.doc201_scan_history_purge_finish(bigint, uuid) IS
  'Step 3 of a scan purge (20261109150100, section 3 scan history): stamps purge_state purged / purged_at / purged_by after the app deleted the object. Idempotent (already_purged); refuses a row that is not pending, or while the object is still in storage.objects. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_scan_history_purge_finish(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_scan_history_purge_finish(bigint, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_scan_history_sweep_candidates(p_limit int DEFAULT 200)
RETURNS TABLE (history_id bigint, kind text, file_path text, bucket text, object_exists boolean, purge_reason text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH cand AS (
    SELECT h.id, h.file_path, h.purge_state, h.purge_reason,
           EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = h.file_path) AS obj
      FROM public.doc201_scan_history h
     WHERE h.purge_state IS DISTINCT FROM 'purged'
  )
  SELECT c.id, CASE WHEN c.purge_state = 'pending' THEN 'pending' ELSE 'missing' END,
         c.file_path, 'employee-documents'::text, c.obj,
         CASE WHEN c.purge_state = 'pending' THEN c.purge_reason ELSE 'missing' END
    FROM cand c
   WHERE c.purge_state = 'pending'
      OR (c.purge_state IS NULL AND NOT c.obj
          AND NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = c.file_path)
          AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.status = 'pending' AND s.file_path = c.file_path))
   ORDER BY c.id
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
$$;

COMMENT ON FUNCTION public.doc201_scan_history_sweep_candidates(int) IS
  'Daily sweep input (20261109150100, section 3 scan history): history rows left purge-pending (kind pending; object_exists says whether the delete still has to be retried) and rows whose object is already gone from storage (kind missing, purge_reason missing; never a path a record or pending submission still points at). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_scan_history_sweep_candidates(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_scan_history_sweep_candidates(int) TO service_role;

-- §4 promises -----------------------------------------------------------------------------------------------------------------
-- "Hard copy to follow" promises and supervisor "original collected" marks (R6-1, R6-5, R7-2, R8-8, R9-3). Two lanes, one writer each:
--   * the CURRENT document (lane 'current'): a ledger 'promised' row bound to the current generation (compare-and-swap on
--     p_expected_generation), written by doc201_record_hard_copy_promise;
--   * a PENDING renewal (lane 'pending'): the same writer with p_for_submission_id binds the ledger row to the submission (the submission
--     must still be pending), and doc201_set_submission_promise sets / replaces / clears the promise that lives ON the submission row.
--   doc201_clear_hard_copy_row   undo of a promise or collected mark (a 'cleared' row, clears_id = the promised row). It can never clear a
--                                receipt (those have their own undo in doc201_record_hard_copy) and doc201_hard_copy_latest ignores a
--                                'cleared' row that targets a promise, so an undo never disturbs the receipt state.
--   doc201_hard_copy_supervisor_ok / doc201_hard_copy_check_promise   the promiser rules, written once for both writers.
--   doc201_hard_copy_counts_by_detachment                              lane-aware counts per detachment x doc key (same predicate).
-- WHO MAY PROMISE (R6-5, R8-8). role 'guard': the promiser is the record's own guard (p_promiser_employee_id = p_employee_id);
-- role 'supervisor': a profile whose employee (user_id or linked_user_ids, not permanently out) is assigned to the guard's detachment via
-- detachment_supervisors OR holds active, non-revoked dar_supervisor_coverage covering p_today (PHT) -- the notifySupervisors rule, same
-- inclusive covering_from / covering_until bounds; role 'hr': the promiser is the acting profile. kind 'collected' ("I hold the original")
-- needs a supervisor promiser and sets collected_on = p_today (HR may record it on a supervisor's behalf: recorded_by = the actor).
-- WINDOW (R6-1). made_at = clock_timestamp(); 0 <= promised_by - p_today <= 30 (today allowed). It is also checked against the PHT day of the
-- database clock, so a midnight race returns invalid instead of tripping the table CHECK. p_today is the PHT today computed by the action.
-- LOCKS. Pending lane: the submission row (FOR SHARE) FIRST, then doc201_hard_copy_lock -- the order an approval takes (claim the
-- submission, then carry under the advisory lock) -- so the two cannot deadlock. The current lane takes the advisory lock only (plain
-- reads of the version after it, like the receipt writer).
-- Statuses (jsonb 'status'): ok | stale | no_document | not_pending | invalid | forbidden_promiser; 'reason' names the refusal.
-- DEPLOY. After 20261109150000 section 4. Production only on the owner's explicit go. BACKOUT: DROP the functions below.

-- The accounts of the supervisors of a detachment on p_today (PHT), the ONE rule behind both "is this user a supervisor" (promiser
-- validation) and "who do the overdue reminders go to" (section 5): an employee (not permanently out) assigned via detachment_supervisors,
-- or holding active, non-revoked dar_supervisor_coverage with covering_from <= p_today <= covering_until (the notifySupervisors rule,
-- inclusive bounds); every account of that employee (user_id + linked_user_ids).
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_supervisor_users(p_detachment_id uuid, p_today date)
RETURNS TABLE (user_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT DISTINCT u.user_id
    FROM public.employees se
    CROSS JOIN LATERAL unnest(CASE WHEN se.user_id IS NULL THEN se.linked_user_ids ELSE se.linked_user_ids || se.user_id END) AS u(user_id)
   WHERE p_detachment_id IS NOT NULL AND p_today IS NOT NULL AND u.user_id IS NOT NULL
     AND (se.status IS NULL OR se.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
     AND (
       EXISTS (SELECT 1 FROM public.detachment_supervisors ds
                WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = se.id)
       OR EXISTS (SELECT 1 FROM public.dar_supervisor_coverage c
                   WHERE c.detachment_id = p_detachment_id AND c.covering_employee_id = se.id
                     AND c.revoked_at IS NULL AND c.covering_from <= p_today AND c.covering_until >= p_today)
     )
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_supervisor_users(uuid, date) IS
  'Every account (user_id + linked_user_ids) of the supervisors of the detachment on p_today (PHT): employees (not permanently out) assigned via detachment_supervisors or holding active non-revoked dar_supervisor_coverage with covering_from <= p_today <= covering_until. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_supervisor_users(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_supervisor_users(uuid, date) TO service_role;

-- Is p_user_id a supervisor of the detachment on p_today (PHT)? Same rule as notifySupervisors + collectSupervisorUserIds.
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_supervisor_ok(p_user_id uuid, p_detachment_id uuid, p_today date)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT p_user_id IS NOT NULL AND p_detachment_id IS NOT NULL AND p_today IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.doc201_hard_copy_supervisor_users(p_detachment_id, p_today) su WHERE su.user_id = p_user_id
  )
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_supervisor_ok(uuid, uuid, date) IS
  'True when the user is a supervisor of the detachment on p_today (PHT): a member of doc201_hard_copy_supervisor_users (assigned, or active non-revoked coverage with covering_from <= p_today <= covering_until). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_supervisor_ok(uuid, uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_supervisor_ok(uuid, uuid, date) TO service_role;

-- The promise rules shared by both writers. NULL = fine; else {status, reason}.
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_check_promise(
  p_employee_id          uuid,
  p_detachment_id        uuid,
  p_kind                 text,
  p_promised_by          date,
  p_promiser_role        text,
  p_promiser_employee_id uuid,
  p_promiser_user_id     uuid,
  p_actor                uuid,
  p_today                date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  IF p_employee_id IS NULL OR p_kind IS NULL OR p_promised_by IS NULL OR p_promiser_role IS NULL OR p_actor IS NULL OR p_today IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument');
  END IF;
  IF p_kind NOT IN ('will_submit', 'collected') OR p_promiser_role NOT IN ('guard', 'supervisor', 'hr') THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_kind_or_role');
  END IF;
  -- R6-1: today allowed, at most 30 days ahead; also against the database's PHT day so a midnight race is a refusal, not a CHECK error.
  IF p_promised_by - p_today NOT BETWEEN 0 AND 30
     OR p_promised_by - (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date NOT BETWEEN 0 AND 30 THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'promise_window');
  END IF;
  -- p_actor comes from the server action's session; the writer only checks that it names a profile.
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor');
  END IF;

  IF p_promiser_role = 'guard' THEN
    IF p_promiser_user_id IS NOT NULL OR p_promiser_employee_id IS DISTINCT FROM p_employee_id THEN
      RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'guard_must_be_the_record_guard');
    END IF;
  ELSIF p_promiser_role = 'supervisor' THEN
    IF p_promiser_employee_id IS NOT NULL OR p_promiser_user_id IS NULL
       OR NOT public.doc201_hard_copy_supervisor_ok(p_promiser_user_id, p_detachment_id, p_today) THEN
      RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'not_a_supervisor_of_the_detachment');
    END IF;
  ELSE
    IF p_promiser_employee_id IS NOT NULL OR p_promiser_user_id IS DISTINCT FROM p_actor THEN
      RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'hr_must_be_the_actor');
    END IF;
  END IF;

  IF p_kind = 'collected' AND p_promiser_role <> 'supervisor' THEN
    RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'collected_needs_a_supervisor');
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_check_promise(uuid, uuid, text, date, text, uuid, uuid, uuid, date) IS
  'The promise rules of both writers (section 4 promises): arguments present, kind / role known, 0 <= promised_by - p_today <= 30 (also against the database PHT day), a known actor, and the promiser matches the role (guard = the record guard; supervisor = assigned or covering on p_today; hr = the actor); kind collected needs a supervisor. NULL when fine, else {status invalid|forbidden_promiser, reason}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_check_promise(uuid, uuid, text, date, text, uuid, uuid, uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_check_promise(uuid, uuid, text, date, text, uuid, uuid, uuid, date) TO service_role;

-- ---------------------------------------------------------------------------
-- record a promise (ledger row, current or pending lane)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_record_hard_copy_promise(
  p_employee_id          uuid,
  p_doc_key              text,
  p_kind                 text,
  p_promised_by          date,
  p_promiser_role        text,
  p_promiser_employee_id uuid,
  p_promiser_user_id     uuid,
  p_expected_generation  uuid,
  p_for_submission_id    uuid,
  p_actor                uuid,
  p_today                date,
  p_promise_id           uuid DEFAULT NULL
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
  v_chk      jsonb;
  v_det      uuid;
  v_sub_status text;
  v_sub_emp    uuid;
  v_sub_type   uuid;
  v_sub_key    text;
  v_cur      record;
  v_promise  uuid;
  v_existing public.doc201_hard_copy_receipts%ROWTYPE;
  v_new_id   bigint;
BEGIN
  -- ---- static argument checks --------------------------------------------------------------------------------------------------
  IF p_employee_id IS NULL OR p_doc_key IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;
  IF p_doc_key = 'security_license' THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_doc_key', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;
  -- exactly one lane: the current version (CAS on its generation) or a pending renewal
  IF (p_expected_generation IS NULL) = (p_for_submission_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'exactly_one_lane', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;

  SELECT e.detachment_id INTO v_det FROM public.employees e WHERE e.id = p_employee_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'no_document', 'reason', 'unknown_employee', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;
  v_chk := public.doc201_hard_copy_check_promise(p_employee_id, v_det, p_kind, p_promised_by, p_promiser_role,
                                                 p_promiser_employee_id, p_promiser_user_id, p_actor, p_today);
  IF v_chk IS NOT NULL THEN
    RETURN v_chk || jsonb_build_object('promise_id', NULL, 'ledger_id', NULL);
  END IF;

  -- ---- the lane's target; the pending lane locks the submission row BEFORE the advisory lock (see LOCKS above) -----------------
  IF p_for_submission_id IS NOT NULL THEN
    SELECT s.status, s.employee_id, s.document_type_id, CASE WHEN dt.key = 'security_license' THEN 'lesc' ELSE dt.key END
      INTO v_sub_status, v_sub_emp, v_sub_type, v_sub_key
      FROM public.doc201_renewal_submissions s
      JOIN public.document_types dt ON dt.id = s.document_type_id
     WHERE s.id = p_for_submission_id
       FOR SHARE OF s;
    IF NOT FOUND OR v_sub_status <> 'pending' OR v_sub_emp <> p_employee_id OR v_sub_key <> p_doc_key THEN
      RETURN jsonb_build_object('status', 'not_pending', 'promise_id', NULL, 'ledger_id', NULL);
    END IF;
  END IF;

  PERFORM public.doc201_hard_copy_lock(p_employee_id, p_doc_key);

  -- idempotent: a retry with the same client-minted promise id finds its row already written
  IF p_promise_id IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.doc201_hard_copy_receipts t
     WHERE t.promise_id = p_promise_id AND t.action = 'promised' AND t.carried_from_id IS NULL;
    IF FOUND THEN
      IF v_existing.employee_id = p_employee_id AND v_existing.doc_key = p_doc_key THEN
        RETURN jsonb_build_object('status', 'ok', 'promise_id', v_existing.promise_id, 'ledger_id', v_existing.id, 'already', true);
      END IF;
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'promise_id_in_use', 'promise_id', NULL, 'ledger_id', NULL);
    END IF;
  END IF;

  -- ---- the current version (the pending lane reads it only for the record / type ids) ----------------------------------------
  SELECT * INTO v_cur FROM public.doc201_hard_copy_current(p_employee_id, p_doc_key);
  IF v_cur.unknown_key THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_doc_key', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;
  IF p_for_submission_id IS NULL THEN
    IF NOT v_cur.found THEN
      RETURN jsonb_build_object('status', 'no_document', 'promise_id', NULL, 'ledger_id', NULL, 'current_generation', NULL);
    END IF;
    IF p_expected_generation <> v_cur.generation THEN
      RETURN jsonb_build_object('status', 'stale', 'promise_id', NULL, 'ledger_id', NULL, 'current_generation', v_cur.generation);
    END IF;
  END IF;

  v_promise := COALESCE(p_promise_id, gen_random_uuid());
  INSERT INTO public.doc201_hard_copy_receipts
    (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action,
     promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id, recorded_by)
  VALUES
    (p_employee_id,
     CASE WHEN p_doc_key = 'lesc' THEN NULL ELSE COALESCE(v_cur.document_type_id, v_sub_type) END,
     p_doc_key, v_cur.record_id, CASE WHEN p_for_submission_id IS NULL THEN v_cur.generation END, p_for_submission_id, 'promised',
     v_promise, p_kind, p_promised_by, clock_timestamp(), CASE WHEN p_kind = 'collected' THEN p_today END,
     p_promiser_role, p_promiser_employee_id, p_promiser_user_id, p_actor)
  RETURNING id INTO v_new_id;

  RETURN jsonb_build_object('status', 'ok', 'promise_id', v_promise, 'ledger_id', v_new_id,
                            'current_generation', CASE WHEN p_for_submission_id IS NULL THEN v_cur.generation END);
END;
$$;

COMMENT ON FUNCTION public.doc201_record_hard_copy_promise(uuid, text, text, date, text, uuid, uuid, uuid, uuid, uuid, date, uuid) IS
  'Records a hard-copy promise (kind will_submit) or a supervisor''s original-collected mark (kind collected) as a ledger row, on the CURRENT lane (p_expected_generation, compare-and-swap; stale when the version moved, no_document without one) or on a PENDING renewal (p_for_submission_id; not_pending unless that submission is still pending for this guard and document). Mints promise_id (or takes the client-minted p_promise_id: a retry returns ok/already). made_at = clock_timestamp(); 0 <= p_promised_by - p_today <= 30 (PHT today from the action). Promiser: guard = the record guard, supervisor = assigned or covering on p_today (PHT), hr = the actor; collected needs a supervisor and sets collected_on = p_today. recorded_by = p_actor. Returns {status ok|stale|no_document|not_pending|invalid|forbidden_promiser, reason, promise_id, ledger_id}. Service role only.';

-- SECURITY: this writer must never become callable by a browser-facing role (h28).
REVOKE ALL ON FUNCTION public.doc201_record_hard_copy_promise(uuid, text, text, date, text, uuid, uuid, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_record_hard_copy_promise(uuid, text, text, date, text, uuid, uuid, uuid, uuid, uuid, date, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- undo a promise / collected mark
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_clear_hard_copy_row(p_clears_id bigint, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_t        public.doc201_hard_copy_receipts%ROWTYPE;
  v_sub      record;
  v_sub_ok   boolean := false;
  v_cur      record;
  v_prior    bigint;
  v_new_id   bigint;
BEGIN
  IF p_clears_id IS NULL OR p_actor IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'ledger_id', NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor', 'ledger_id', NULL);
  END IF;

  SELECT * INTO v_t FROM public.doc201_hard_copy_receipts t WHERE t.id = p_clears_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_row', 'ledger_id', NULL);
  END IF;
  -- a receipt (or an undo row) is never cleared here; carried promise rows are ordinary promised rows of their new target
  IF v_t.action <> 'promised' THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_a_promise', 'ledger_id', NULL);
  END IF;

  -- pending lane: the submission row first (FOR SHARE), then the advisory lock -- the writer's lock order
  IF v_t.for_submission_id IS NOT NULL THEN
    SELECT s.status INTO v_sub FROM public.doc201_renewal_submissions s WHERE s.id = v_t.for_submission_id FOR SHARE OF s;
    v_sub_ok := FOUND AND v_sub.status = 'pending';
  END IF;
  PERFORM public.doc201_hard_copy_lock(v_t.employee_id, v_t.doc_key);

  -- idempotent: a retry after a lost response finds its undo already written
  SELECT c.id INTO v_prior FROM public.doc201_hard_copy_receipts c
   WHERE c.action = 'cleared' AND c.clears_id = p_clears_id ORDER BY c.id DESC LIMIT 1;
  IF v_prior IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_prior, 'already', true);
  END IF;

  IF v_t.for_submission_id IS NOT NULL THEN
    IF NOT v_sub_ok THEN
      RETURN jsonb_build_object('status', 'not_pending', 'ledger_id', NULL);
    END IF;
  ELSE
    SELECT * INTO v_cur FROM public.doc201_hard_copy_current(v_t.employee_id, v_t.doc_key);
    IF NOT v_cur.found OR v_cur.generation IS DISTINCT FROM v_t.for_generation THEN
      RETURN jsonb_build_object('status', 'stale', 'ledger_id', NULL, 'current_generation', v_cur.generation);
    END IF;
  END IF;

  INSERT INTO public.doc201_hard_copy_receipts
    (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, clears_id, recorded_by)
  VALUES
    (v_t.employee_id, v_t.document_type_id, v_t.doc_key, v_t.for_record_id, v_t.for_generation, v_t.for_submission_id, 'cleared',
     p_clears_id, p_actor)
  RETURNING id INTO v_new_id;
  RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_new_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_clear_hard_copy_row(bigint, uuid) IS
  'Undoes a promise or an original-collected mark: inserts a cleared row (clears_id = the promised row). Refuses anything but a promised row (a receipt has its own undo: invalid/not_a_promise), so a collected undo can never clear a receipt. Idempotent (a repeated undo returns ok/already with the existing row). stale when the version the promise was bound to has moved; not_pending when its submission is no longer pending. An undone promise reveals the previous one (or a guard promise a collected mark had fulfilled). p_actor = the profile of the session user. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_clear_hard_copy_row(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_clear_hard_copy_row(bigint, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- the promise that lives ON a pending submission row
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_set_submission_promise(
  p_submission_id        uuid,
  p_kind                 text,
  p_promised_by          date,
  p_promiser_role        text,
  p_promiser_employee_id uuid,
  p_promiser_user_id     uuid,
  p_actor                uuid,
  p_today                date,
  p_promise_id           uuid DEFAULT NULL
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
  v_s        record;
  v_chk      jsonb;
  v_promise  uuid;
  v_rows     int;
  v_same     boolean;
BEGIN
  IF p_submission_id IS NULL OR p_actor IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'promise_id', NULL);
  END IF;

  -- p_kind and p_promised_by both NULL = clear the promise (undo on the Renewals row)
  IF p_kind IS NULL AND p_promised_by IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor', 'promise_id', NULL);
    END IF;
    UPDATE public.doc201_renewal_submissions s
       SET hard_copy_promise_id = NULL, hard_copy_promised_by = NULL, hard_copy_promise_made_at = NULL, hard_copy_promise_kind = NULL,
           hard_copy_collected_on = NULL, hard_copy_promiser_role = NULL, hard_copy_promiser_employee_id = NULL,
           hard_copy_promiser_user_id = NULL, hard_copy_promise_recorded_by = NULL, updated_at = now()
     WHERE s.id = p_submission_id AND s.status = 'pending';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RETURN jsonb_build_object('status', 'not_pending', 'promise_id', NULL);
    END IF;
    RETURN jsonb_build_object('status', 'ok', 'promise_id', NULL, 'cleared', true);
  END IF;

  SELECT s.employee_id, s.status, s.hard_copy_promise_id, e.detachment_id, s.hard_copy_promiser_role, s.hard_copy_promiser_employee_id,
         s.hard_copy_promiser_user_id, s.hard_copy_promise_kind, s.hard_copy_collected_on INTO v_s
    FROM public.doc201_renewal_submissions s
    JOIN public.employees e ON e.id = s.employee_id
   WHERE s.id = p_submission_id;
  IF NOT FOUND OR v_s.status <> 'pending' THEN
    RETURN jsonb_build_object('status', 'not_pending', 'promise_id', NULL);
  END IF;

  -- idempotent: a retry with the same client-minted promise id finds it already set
  IF p_promise_id IS NOT NULL AND v_s.hard_copy_promise_id = p_promise_id THEN
    RETURN jsonb_build_object('status', 'ok', 'promise_id', p_promise_id, 'already', true);
  END IF;

  -- Accountable = promiser: a date change by someone else (HR) names the promiser ALREADY on the row (the app reads it from the row). The
  -- promiser was validated when they promised (a supervisor may have since moved, and HR "must be the actor" held for the HR who promised),
  -- so only the facts about THIS write are checked: the arguments, the date window, a known actor, and collected-needs-a-supervisor.
  v_same := v_s.hard_copy_promise_id IS NOT NULL AND p_promiser_role IS NOT NULL AND v_s.hard_copy_promiser_role = p_promiser_role
            AND v_s.hard_copy_promiser_employee_id IS NOT DISTINCT FROM p_promiser_employee_id
            AND v_s.hard_copy_promiser_user_id IS NOT DISTINCT FROM p_promiser_user_id;
  IF v_same THEN
    IF p_kind IS NULL OR p_promised_by IS NULL OR p_today IS NULL THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'promise_id', NULL);
    END IF;
    IF p_kind NOT IN ('will_submit', 'collected') THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_kind_or_role', 'promise_id', NULL);
    END IF;
    IF p_promised_by - p_today NOT BETWEEN 0 AND 30
       OR p_promised_by - (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date NOT BETWEEN 0 AND 30 THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'promise_window', 'promise_id', NULL);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
      RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor', 'promise_id', NULL);
    END IF;
    IF p_kind = 'collected' AND p_promiser_role <> 'supervisor' THEN
      RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'collected_needs_a_supervisor', 'promise_id', NULL);
    END IF;
  ELSE
    v_chk := public.doc201_hard_copy_check_promise(v_s.employee_id, v_s.detachment_id, p_kind, p_promised_by, p_promiser_role,
                                                   p_promiser_employee_id, p_promiser_user_id, p_actor, p_today);
    IF v_chk IS NOT NULL THEN
      RETURN v_chk || jsonb_build_object('promise_id', NULL);
    END IF;
  END IF;

  -- a replacement mints a NEW promise_id (the previous one stays only in the audit log)
  v_promise := COALESCE(p_promise_id, gen_random_uuid());
  UPDATE public.doc201_renewal_submissions s
     SET hard_copy_promise_id = v_promise, hard_copy_promised_by = p_promised_by, hard_copy_promise_made_at = clock_timestamp(),
         hard_copy_promise_kind = p_kind,
         -- a date-only change of the SAME promiser's collected mark keeps the day it was collected (R1-B3); a new collected mark stamps today
         hard_copy_collected_on = CASE WHEN p_kind = 'collected'
                                       THEN CASE WHEN v_same AND v_s.hard_copy_promise_kind = 'collected' THEN COALESCE(v_s.hard_copy_collected_on, p_today) ELSE p_today END
                                  END,
         hard_copy_promiser_role = p_promiser_role, hard_copy_promiser_employee_id = p_promiser_employee_id,
         hard_copy_promiser_user_id = p_promiser_user_id, hard_copy_promise_recorded_by = p_actor, updated_at = now()
   WHERE s.id = p_submission_id AND s.status = 'pending';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('status', 'not_pending', 'promise_id', NULL);   -- decided between the read and the write
  END IF;
  RETURN jsonb_build_object('status', 'ok', 'promise_id', v_promise);
END;
$$;

COMMENT ON FUNCTION public.doc201_set_submission_promise(uuid, text, date, text, uuid, uuid, uuid, date, uuid) IS
  'Sets, replaces or clears (p_kind and p_promised_by NULL) the hard-copy promise that lives on a PENDING renewal submission row. A guarded UPDATE (status = pending): zero rows = not_pending. A replacement mints a new promise_id (or takes the client-minted p_promise_id: a retry returns ok/already). Same promiser / window rules as doc201_record_hard_copy_promise. Used by HR on the Renewals row and by the submit path when the INSERT cannot carry the promise. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_set_submission_promise(uuid, text, date, text, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_set_submission_promise(uuid, text, date, text, uuid, uuid, uuid, date, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- lane-aware counts per detachment x doc key
-- ---------------------------------------------------------------------------
-- Same predicate as the projection (doc201_copy_rows): active documents of the lane that are not expired (undated counts as current),
-- guards without a detachment excluded. hard_missing = no effective receipt; promised = an active promise or collected mark
-- (filter 'promised'); overdue = that promise is past its date (filter 'promise_overdue'); with_supervisor = an effective collected mark
-- (filter 'with_supervisor'). Groups with all four zero are omitted.
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_counts_by_detachment(p_today date)
RETURNS TABLE (detachment_id uuid, doc_key text, lane text, hard_missing bigint, promised bigint, overdue bigint, with_supervisor bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT r.detachment_id, r.doc_key, r.lane,
         count(*) FILTER (WHERE public.doc201_copy_filter_match('hard_missing', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint,
         count(*) FILTER (WHERE public.doc201_copy_filter_match('promised', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint,
         count(*) FILTER (WHERE public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint,
         count(*) FILTER (WHERE public.doc201_copy_filter_match('with_supervisor', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint
    FROM public.doc201_copy_rows(p_today) r
   WHERE r.detachment_id IS NOT NULL
     AND NOT r.is_expired
   GROUP BY r.detachment_id, r.doc_key, r.lane
  HAVING bool_or(r.hard_receipt_id IS NULL)   -- promised / overdue / with_supervisor all imply no effective receipt
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_counts_by_detachment(date) IS
  'Per detachment x doc key x lane (current / pending): hard_missing (no effective receipt), promised (an active promise or collected mark), overdue (that promise is past its date), with_supervisor (an effective collected mark), over non-expired documents of active guards. Built on doc201_copy_rows through the same filter predicate as doc201_copy_status, so the numbers equal the list filters. SECURITY INVOKER.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_counts_by_detachment(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_counts_by_detachment(date) TO authenticated, service_role;

-- §4b carry ---------------------------------------------------------------------------------------------------------------------
-- What happens to a pending renewal's commitments when the submission is CONFIRMED (R9-1, R8-2, R6-2, R9-4). The ledger is insert-only, so
-- nothing is ever re-pointed: every path INSERTS new rows for the new target and the submission-bound rows stay where they are as history.
--   doc201_carry_rows(source_submission, target_generation | target_submission, mismatch)   THE shared internal helper (no session EXECUTE):
--       1. materialises the promise that lives ON the submission row into the ledger ONCE (same promise_id; INSERT .. ON CONFLICT DO NOTHING on
--          the partial UNIQUE (promise_id) WHERE action = 'promised' AND carried_from_id IS NULL);
--       2. INSERTs one NEW ledger row per EFFECTIVE source row bound to for_submission_id = source: the effective receipt (the latest
--          receipt-state row, when it is a 'received'), every promise / collected mark not undone. for_generation = target (or
--          for_submission_id = another pending submission), carried_from_id = the source id (UNIQUE: a re-run adds nothing). Undone rows,
--          'cleared' rows and superseded receipts stay behind as history.
--       version_check = 'mismatch' goes on the carried / materialised PROMISE rows only (the ledger CHECK reserves the column for promises);
--       a receipt is a physical fact and always transfers unflagged.
--   doc201_carry_on_close(submission, effective_expiry, current_expiry)   import / already_current: target = the record's CURRENT generation
--       (LESC: employees.license_generation) read inside the transaction, AFTER the writes; flags 'mismatch' when the confirmed (current) expiry
--       differs from the submission's proposed / HR-corrected expiry.
--   doc201_apply_renewal (above, marked doc201-carry): approval, target = the v_gen it mints, never flags.
--   doc201_apply_import_writes (below, marked doc201-carry): closes pending submissions as confirmed_by_import and carries each. When the
--       date changes the record write (an earlier call of the commit, or this one) minted the generation; with an unchanged date lib/doc201/
--       diff.ts confirms BEFORE its equal-date `continue`, so nothing is minted and the carry binds to the unchanged current generation.
--       Both are the same read: the record's current generation after the writes.
--   doc201_close_submission_already_current(...)   the approval's already_current branch as one transaction: claim + clearMarkerAndStub's work
--       + carry (R9-11 a).
--   doc201_resolve_promise_mismatch(row, keep|cancel, actor)   HR's one click on a flagged promise: keep = a carried copy with
--       version_check NULL (+ an undo of the flagged row so it can never reappear), cancel = a 'cleared' row.
--   doc201_cancelled_paper(...)   INVOKER list: "paper received for a rejected / withdrawn renewal" (R9-4).
--   doc201_carry_to_resubmission(old, new, actor)   the one-click carry onto the guard's new submission for the same document.
-- LOCK ORDER (every writer of a pending lane): the submission row (FOR SHARE, or the claiming UPDATE) FIRST, then doc201_hard_copy_lock(employee,
-- key). The writers of the current lane take the advisory lock only; nobody that holds the advisory lock waits for another lock (plain reads and
-- INSERTs follow), so there is no cycle with the approval / import / already_current paths, which take their record / employee / submission row
-- locks BEFORE the advisory lock. Several submissions in one call are carried in id order. A two-session run on the private stack is recorded in
-- supabase/tests/doc201_carry.test.sql.
-- DEPLOY. After 20261109150000 section 4. Production only on the owner's explicit go. BACKOUT: restore the previous bodies of
-- doc201_apply_renewal (the generation-only body) and doc201_apply_import_writes (20261031090000), DROP the functions below.

CREATE OR REPLACE FUNCTION public.doc201_carry_rows(
  p_source_submission_id uuid,
  p_target_generation    uuid,
  p_target_submission_id uuid,
  p_mismatch             boolean DEFAULT false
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
  v_key   text;
  v_cur   record;
  v_type  uuid;
  v_mat   int := 0;
  v_n     int := 0;
BEGIN
  IF p_source_submission_id IS NULL OR (p_target_generation IS NULL) = (p_target_submission_id IS NULL) THEN
    RAISE EXCEPTION 'doc201_carry_rows: exactly one target (a generation or a submission)' USING ERRCODE = '22023';
  END IF;

  -- the submission row first (FOR SHARE), then the advisory lock: the writers' lock order
  SELECT s.employee_id, s.document_type_id, dt.key AS type_key, s.hard_copy_promise_id, s.hard_copy_promise_kind,
         s.hard_copy_promised_by, s.hard_copy_promise_made_at, s.hard_copy_collected_on, s.hard_copy_promiser_role,
         s.hard_copy_promiser_employee_id, s.hard_copy_promiser_user_id, s.hard_copy_promise_recorded_by
    INTO v_s
    FROM public.doc201_renewal_submissions s
    JOIN public.document_types dt ON dt.id = s.document_type_id
   WHERE s.id = p_source_submission_id
     FOR SHARE OF s;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'carried', 0, 'materialised', 0);
  END IF;
  v_key := CASE WHEN v_s.type_key = 'security_license' THEN 'lesc' ELSE v_s.type_key END;
  v_type := CASE WHEN v_key = 'lesc' THEN NULL ELSE v_s.document_type_id END;
  PERFORM public.doc201_hard_copy_lock(v_s.employee_id, v_key);

  -- the record that carries the target version (plain read: a stub, a hand delete or a licence-less employee just leaves it NULL)
  SELECT * INTO v_cur FROM public.doc201_hard_copy_current(v_s.employee_id, v_key);

  -- 1. the promise that lives on the submission row, materialised ONCE with the same promise_id
  IF v_s.hard_copy_promise_id IS NOT NULL THEN
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action,
       promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id,
       version_check, recorded_by)
    VALUES
      (v_s.employee_id, v_type, v_key, v_cur.record_id, p_target_generation, p_target_submission_id, 'promised',
       v_s.hard_copy_promise_id, v_s.hard_copy_promise_kind, v_s.hard_copy_promised_by, v_s.hard_copy_promise_made_at,
       v_s.hard_copy_collected_on, v_s.hard_copy_promiser_role, v_s.hard_copy_promiser_employee_id, v_s.hard_copy_promiser_user_id,
       CASE WHEN p_mismatch THEN 'mismatch' END, v_s.hard_copy_promise_recorded_by)
    ON CONFLICT (promise_id) WHERE action = 'promised' AND carried_from_id IS NULL DO NOTHING;
    GET DIAGNOSTICS v_mat = ROW_COUNT;
  END IF;

  -- 2. the effective rows bound to the source submission, one new row each (oldest first, so the relative order survives)
  INSERT INTO public.doc201_hard_copy_receipts
    (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, received_on, note,
     promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id,
     version_check, carried_from_id, recorded_by)
  SELECT r.employee_id, r.document_type_id, r.doc_key, v_cur.record_id, p_target_generation, p_target_submission_id, r.action,
         r.received_on, r.note,
         r.promise_id, r.promise_kind, r.promised_by, r.made_at, r.collected_on, r.promiser_role, r.promiser_employee_id,
         r.promiser_user_id,
         CASE WHEN r.action = 'promised' AND p_mismatch THEN 'mismatch' END,
         r.id, r.recorded_by
    FROM public.doc201_hard_copy_receipts r
   WHERE r.employee_id = v_s.employee_id
     AND r.doc_key = v_key
     AND r.for_submission_id = p_source_submission_id
     AND ((r.action = 'promised'
           AND NOT EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts c WHERE c.action = 'cleared' AND c.clears_id = r.id))
          OR (r.action = 'received'
              AND r.id = (SELECT l.id FROM public.doc201_hard_copy_latest(v_s.employee_id, v_key, p_source_submission_id) l
                           WHERE l.action = 'received')))
   ORDER BY r.id
  ON CONFLICT (carried_from_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  RETURN jsonb_build_object('status', 'ok', 'carried', v_n, 'materialised', v_mat, 'mismatch', p_mismatch);
END;
$$;

COMMENT ON FUNCTION public.doc201_carry_rows(uuid, uuid, uuid, boolean) IS
  'INTERNAL carry helper (no session EXECUTE) used by every confirmation path: materialises the promise on the submission row into the ledger once (same promise_id) and inserts one NEW ledger row per effective receipt / promise / collected mark bound to p_source_submission_id, for_generation = p_target_generation (or for_submission_id = p_target_submission_id), carried_from_id = the source id. Idempotent (UNIQUE carried_from_id, UNIQUE promise_id). p_mismatch puts version_check = mismatch on the promise rows. Locks the submission row FOR SHARE, then the (employee, key) advisory lock.';
REVOKE ALL ON FUNCTION public.doc201_carry_rows(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;   -- internal: only the SECURITY DEFINER writers call it

-- ---------------------------------------------------------------------------
-- import / already_current: target = the record's current generation, mismatch from the confirmed expiry
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_carry_on_close(
  p_submission_id    uuid,
  p_effective_expiry date DEFAULT NULL,
  p_current_expiry   date DEFAULT NULL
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
  v_s        record;
  v_key      text;
  v_cur      record;
  v_mismatch boolean;
BEGIN
  IF p_submission_id IS NULL THEN
    RAISE EXCEPTION 'doc201_carry_on_close: p_submission_id is required' USING ERRCODE = '22023';
  END IF;
  SELECT s.employee_id, s.proposed_expiry, dt.key AS type_key
    INTO v_s
    FROM public.doc201_renewal_submissions s
    JOIN public.document_types dt ON dt.id = s.document_type_id
   WHERE s.id = p_submission_id
     FOR SHARE OF s;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'carried', 0, 'materialised', 0);
  END IF;
  v_key := CASE WHEN v_s.type_key = 'security_license' THEN 'lesc' ELSE v_s.type_key END;
  PERFORM public.doc201_hard_copy_lock(v_s.employee_id, v_key);

  -- read AFTER the lock and after every write of the transaction: the generation the date change minted, or the unchanged current one
  SELECT * INTO v_cur FROM public.doc201_hard_copy_current(v_s.employee_id, v_key);
  IF v_cur.unknown_key OR NOT v_cur.found THEN
    RETURN jsonb_build_object('status', 'no_target', 'carried', 0, 'materialised', 0);
  END IF;

  -- R8-2: the commitment is about the submitted paper; transfer always, flag when the confirmed expiry is not the one the paper stands for
  v_mismatch := COALESCE(p_current_expiry, v_cur.expiry_date) IS DISTINCT FROM COALESCE(p_effective_expiry, v_s.proposed_expiry);
  RETURN public.doc201_carry_rows(p_submission_id, v_cur.generation, NULL, v_mismatch);
END;
$$;

COMMENT ON FUNCTION public.doc201_carry_on_close(uuid, date, date) IS
  'INTERNAL (no session EXECUTE): carry for the import and already_current confirmations. Target = the record''s CURRENT generation (LESC: employees.license_generation) read inside the transaction after the writes; version_check = mismatch when the confirmed expiry (p_current_expiry, else the record''s) differs from p_effective_expiry (the HR-corrected expiry, else the submission''s proposed expiry). no_target when the document no longer exists.';
REVOKE ALL ON FUNCTION public.doc201_carry_on_close(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;   -- internal: only the SECURITY DEFINER writers call it

-- ---------------------------------------------------------------------------
-- the approval's already_current branch, in ONE transaction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_close_submission_already_current(
  p_submission_id    uuid,
  p_actor            uuid,
  p_effective_expiry date,
  p_current_expiry   date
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

  -- record row first, then the submission (the import chunk's order: it locks its record rows before it closes submissions)
  PERFORM 1 FROM public.employee_document_records r
   WHERE r.employee_id = v_s.employee_id AND r.document_type_id = v_s.document_type_id
     FOR NO KEY UPDATE;

  -- the claim, the same guarded UPDATE as the app's (renewals/actions.ts): zero rows = a concurrent second decision (approve, reject,
  -- import, another already-current close) already won
  UPDATE public.doc201_renewal_submissions s
     SET status = 'confirmed_by_import', decided_by = p_actor, decided_at = now(), updated_at = now()
   WHERE s.id = p_submission_id AND s.status = 'pending';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('status', 'already_decided');
  END IF;

  -- clearMarkerAndStub (lib/doc201/renewal-server.ts), ported exactly: a bare stub (no expiry / file / number / issue date) is deleted,
  -- any other record just loses its marker
  SELECT r.id, (r.expiry_date IS NULL AND r.file_path IS NULL AND r.document_number IS NULL AND r.issue_date IS NULL) AS is_stub
    INTO v_rec
    FROM public.employee_document_records r
   WHERE r.employee_id = v_s.employee_id AND r.document_type_id = v_s.document_type_id AND r.pending_renewal_id = p_submission_id;
  IF FOUND THEN
    IF v_rec.is_stub THEN
      DELETE FROM public.employee_document_records WHERE id = v_rec.id;
    ELSE
      UPDATE public.employee_document_records SET pending_renewal_id = NULL WHERE id = v_rec.id;
    END IF;
  END IF;

  -- R9-1 / R8-2: carry to the record's CURRENT generation, flagged when the current expiry is not the one the paper stands for
  v_carry := public.doc201_carry_on_close(p_submission_id, p_effective_expiry, p_current_expiry);
  RETURN jsonb_build_object('status', 'ok', 'outcome', 'already_current', 'carry', v_carry);
END;
$$;

COMMENT ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) IS
  'The approval''s already_current branch as ONE transaction: claim the submission (pending -> confirmed_by_import, decided_by = p_actor; zero rows = {status: already_decided}, the app maps it to ALREADY_DECIDED_ERROR), clear the record''s pending marker (a bare stub is deleted: clearMarkerAndStub), and carry the submission''s hard-copy commitments to the record''s CURRENT generation, flagged version_check = mismatch when p_current_expiry differs from p_effective_expiry (the HR-corrected expiry, else the proposed one). Returns {status ok|already_decided|not_found|invalid, outcome, carry}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) TO service_role;

-- ---------------------------------------------------------------------------
-- the import commit, with the carry
-- ---------------------------------------------------------------------------
-- THE CHANGE. CREATE OR REPLACE of the merged body (20261031090000) byte for byte plus blocks marked "-- doc201-carry: begin" ... "end"
-- (a block that replaces a line keeps it as "-- doc201-carry: was <line>"): step 5 collects the ids it just closed and carries each, in id
-- order, AFTER the marker clear, so the record is no longer a pending stub and its generation is the one the writes left. Attributes carried:
-- SECURITY DEFINER, search_path = public, statement_timeout = 120s; REVOKE ALL FROM PUBLIC, anon, authenticated, GRANT service_role.
-- BEGIN doc201-carry-import
CREATE OR REPLACE FUNCTION public.doc201_apply_import_writes(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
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
  n_applied int; n_already int; n_skipped int; n_missing int; n_events int;
  -- doc201-carry: begin
  v_conf_ids  uuid[];
  v_conf_id   uuid;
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
  PERFORM 1
     FROM public.employee_document_records r
    WHERE (r.employee_id, r.document_type_id) IN (
            SELECT (w->>'employeeId')::uuid, (w->>'documentTypeId')::uuid
              FROM jsonb_array_elements(COALESCE(p->'recordWrites', '[]'::jsonb)) w)
    ORDER BY r.id
      FOR NO KEY UPDATE;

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
    UPDATE public.employee_document_records r
       SET pending_renewal_id = NULL
     WHERE r.pending_renewal_id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x);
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
    'eventsInserted', v_events, 'confirmed', v_confirmed);
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_import_writes(jsonb) IS
  'Atomic writer for one chunk of a 201 import commit (see 20261031090000): record writes, licence writes and their '
  'history events in ONE transaction, fenced on the batch claim. p = {batchId, claimedAt, userId, lescTypeId, '
  'recordWrites[], licenseWrites[], events[], confirmSubmissionIds[]}; each write carries {employeeId, documentTypeId, '
  'expiry, op, remindedThresholds, prevExpiry (key ABSENT = legacy unconditional update), event{kind,oldExpiry,newExpiry}}. '
  'Raises doc201_claim_lost (no staged plan, wrong claim stamp, missing batch) or doc201_batch_committed (status <> preview). '
  'Returns {applied, already, skipped, missing, eventsInserted, confirmed}. '
  'THE ALREADY RULE - do not "fix" it: a row that holds the planned target counts as OUR earlier write (applied by an '
  'attempt that died or was replayed), so it keeps or gets its event and an update is re-stamped with the same patch, '
  'exactly as the old commit''s expiryStillMatches filter did. Only a row holding NEITHER the old nor the target value '
  'is skipped, and a skipped row never gets an event from this call. Events are never deleted by the commit: a stored '
  'event proves its write landed, and the write and its event are one transaction, so an admin edit after a crash can '
  'no longer separate them. Legacy plans (no prevExpiry key) stay unconditional and write their event even when no row '
  'matched. Service role only.'
  ' Carry (20261109150100 section 4b): every submission this call closes as confirmed_by_import has its hard-copy commitments carried to the record''s current generation after the writes (doc201_carry_on_close), flagged version_check = mismatch when the record''s expiry differs from the submission''s proposed expiry; a replay carries nothing twice.';

REVOKE ALL ON FUNCTION public.doc201_apply_import_writes(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_import_writes(jsonb) TO service_role;
-- END doc201-carry-import

-- ---------------------------------------------------------------------------
-- HR's one click on a flagged promise: Keep or Cancel
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_resolve_promise_mismatch(p_row_id bigint, p_decision text, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_f      public.doc201_hard_copy_receipts%ROWTYPE;
  v_cur    record;
  v_kept   bigint;
  v_clear  bigint;
  v_new_id bigint;
BEGIN
  IF p_row_id IS NULL OR p_decision IS NULL OR p_actor IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument', 'ledger_id', NULL);
  END IF;
  IF p_decision NOT IN ('keep', 'cancel') THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'bad_decision', 'ledger_id', NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor', 'ledger_id', NULL);
  END IF;

  SELECT * INTO v_f FROM public.doc201_hard_copy_receipts t WHERE t.id = p_row_id;
  IF NOT FOUND OR v_f.action <> 'promised' OR v_f.version_check IS DISTINCT FROM 'mismatch' THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_a_mismatch', 'ledger_id', NULL);
  END IF;

  PERFORM public.doc201_hard_copy_lock(v_f.employee_id, v_f.doc_key);

  -- idempotent / already resolved, read under the lock: a copy carried from the flagged row = kept; an undo row = cancelled (or undone)
  SELECT k.id INTO v_kept FROM public.doc201_hard_copy_receipts k WHERE k.carried_from_id = v_f.id;
  SELECT c.id INTO v_clear FROM public.doc201_hard_copy_receipts c
   WHERE c.action = 'cleared' AND c.clears_id = v_f.id ORDER BY c.id DESC LIMIT 1;
  IF v_kept IS NOT NULL THEN
    IF p_decision = 'keep' THEN
      RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_kept, 'already', true);
    END IF;
    RETURN jsonb_build_object('status', 'already_resolved', 'resolution', 'keep', 'ledger_id', v_kept);
  END IF;
  IF v_clear IS NOT NULL THEN
    IF p_decision = 'cancel' THEN
      RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_clear, 'already', true);
    END IF;
    RETURN jsonb_build_object('status', 'already_resolved', 'resolution', 'cancel', 'ledger_id', v_clear);
  END IF;

  -- only a flagged promise of the CURRENT version can be resolved (the same staleness rule as the undo of a promise)
  IF v_f.for_generation IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_a_mismatch', 'ledger_id', NULL);
  END IF;
  SELECT * INTO v_cur FROM public.doc201_hard_copy_current(v_f.employee_id, v_f.doc_key);
  IF NOT v_cur.found OR v_cur.generation IS DISTINCT FROM v_f.for_generation THEN
    RETURN jsonb_build_object('status', 'stale', 'ledger_id', NULL, 'current_generation', v_cur.generation);
  END IF;

  IF p_decision = 'keep' THEN
    -- a carried copy of the flagged row with the flag removed (promise_id, date, promiser, recorded_by as made) ...
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, note,
       promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id,
       version_check, carried_from_id, recorded_by)
    VALUES
      (v_f.employee_id, v_f.document_type_id, v_f.doc_key, v_f.for_record_id, v_f.for_generation, NULL, 'promised', v_f.note,
       v_f.promise_id, v_f.promise_kind, v_f.promised_by, v_f.made_at, v_f.collected_on, v_f.promiser_role, v_f.promiser_employee_id,
       v_f.promiser_user_id, NULL, v_f.id, v_f.recorded_by)
    RETURNING id INTO v_new_id;
    -- ... and an undo of the flagged row, so undoing the kept copy later can never reveal the flagged one again
    INSERT INTO public.doc201_hard_copy_receipts
      (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, clears_id, note, recorded_by)
    VALUES
      (v_f.employee_id, v_f.document_type_id, v_f.doc_key, v_f.for_record_id, v_f.for_generation, NULL, 'cleared', v_f.id,
       'version mismatch: kept', p_actor);
    RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_new_id);
  END IF;

  INSERT INTO public.doc201_hard_copy_receipts
    (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, clears_id, note, recorded_by)
  VALUES
    (v_f.employee_id, v_f.document_type_id, v_f.doc_key, v_f.for_record_id, v_f.for_generation, NULL, 'cleared', v_f.id,
     'version mismatch: cancelled', p_actor)
  RETURNING id INTO v_new_id;
  RETURN jsonb_build_object('status', 'ok', 'ledger_id', v_new_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_resolve_promise_mismatch(bigint, text, uuid) IS
  'HR''s Keep / Cancel on a promise a confirmation flagged version_check = mismatch (the confirmed expiry is not the one the submitted paper stands for). Insert-only: keep = a carried copy of the flagged row with version_check NULL (same promise_id and date; carried_from_id = the flagged row) plus a cleared row on the flagged one; cancel = a cleared row (clears_id = the flagged row). Idempotent (a repeat returns ok/already; the opposite decision after a resolution returns already_resolved). Refuses a row that is not a promised row with version_check = mismatch (invalid/not_a_mismatch) and a flagged promise of a version that has moved (stale). p_actor = the profile of the session user. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_resolve_promise_mismatch(bigint, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_resolve_promise_mismatch(bigint, text, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- rejected / withdrawn renewals that still hold paper (R9-4)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_cancelled_paper(
  p_today            date,
  p_detachment_id    uuid DEFAULT NULL,
  p_include_carried  boolean DEFAULT false
)
RETURNS TABLE (
  employee_id           uuid,
  guard_name            text,
  guard_code            text,
  detachment_id         uuid,
  detachment_name       text,
  doc_key               text,
  doc_label             text,
  submission_id         uuid,
  submission_status     text,
  decided_at            timestamptz,
  possession            text,
  hard_receipt_id       bigint,
  hard_received_on      date,
  hard_received_by_name text,
  promise_id            uuid,
  collected_by_name     text,
  collected_on          date,
  resubmission_id       uuid,
  already_carried       boolean
)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT r.employee_id, r.guard_name, r.guard_code, r.detachment_id, r.detachment_name, r.doc_key, r.doc_label,
         r.submission_id, s.status, s.decided_at, r.possession, r.hard_receipt_id, r.hard_received_on, r.hard_received_by_name,
         r.promise_id, r.collected_by_name, r.collected_on,
         (SELECT n.id FROM public.doc201_renewal_submissions n
           WHERE n.employee_id = s.employee_id AND n.document_type_id = s.document_type_id AND n.status = 'pending' LIMIT 1),
         c.already
    FROM public.doc201_copy_rows(p_today, p_detachment_id, NULL, true) r
    JOIN public.doc201_renewal_submissions s ON s.id = r.submission_id
    CROSS JOIN LATERAL (
      SELECT (r.hard_receipt_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts x WHERE x.carried_from_id = r.hard_receipt_id))
          OR (r.hard_receipt_id IS NULL AND r.possession = 'with_supervisor'
              AND EXISTS (SELECT 1 FROM public.doc201_hard_copy_receipts x
                           WHERE x.carried_from_id = r.promise_ledger_id
                              OR (r.promise_source = 'submission' AND x.action = 'promised' AND x.promise_id = r.promise_id))) AS already
    ) c
   WHERE r.lane_state = 'cancelled'
     AND r.possession IN ('with_hr', 'with_supervisor')
     AND (p_include_carried OR NOT c.already)
   ORDER BY r.guard_name, r.employee_id, r.doc_key, r.submission_id
$$;

COMMENT ON FUNCTION public.doc201_cancelled_paper(date, uuid, boolean) IS
  '"Paper received for a rejected / withdrawn renewal" (R9-4): the cancelled lanes (submission rejected or withdrawn) whose possession is with_hr (an effective receipt) or with_supervisor (an effective collected mark), one row per submission, with the guard''s pending resubmission of the same document (resubmission_id, NULL if none) for the one-click doc201_carry_to_resubmission. already_carried = the effective row was already carried onward; those rows are hidden unless p_include_carried. A reopen (status back to pending) makes the lane active again and removes it from this list. Built on doc201_copy_rows, so the caller''s RLS applies. SECURITY INVOKER.';
REVOKE ALL ON FUNCTION public.doc201_cancelled_paper(date, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_cancelled_paper(date, uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- carry onto the guard's resubmission
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_carry_to_resubmission(p_old_submission_id uuid, p_new_submission_id uuid, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_old   record;
  v_new   record;
  v_carry jsonb;
BEGIN
  IF p_old_submission_id IS NULL OR p_new_submission_id IS NULL OR p_actor IS NULL OR p_old_submission_id = p_new_submission_id THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'unknown_actor');
  END IF;

  -- submission rows FOR SHARE in id order, then the advisory lock inside the helper
  PERFORM 1 FROM public.doc201_renewal_submissions s WHERE s.id IN (p_old_submission_id, p_new_submission_id) ORDER BY s.id FOR SHARE OF s;
  SELECT s.status, s.employee_id, s.document_type_id INTO v_old FROM public.doc201_renewal_submissions s WHERE s.id = p_old_submission_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found', 'which', 'old'); END IF;
  SELECT s.status, s.employee_id, s.document_type_id INTO v_new FROM public.doc201_renewal_submissions s WHERE s.id = p_new_submission_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found', 'which', 'new'); END IF;

  IF v_old.status NOT IN ('rejected', 'withdrawn') THEN
    RETURN jsonb_build_object('status', 'old_not_cancelled');
  END IF;
  IF v_new.status <> 'pending' THEN
    RETURN jsonb_build_object('status', 'not_pending');
  END IF;
  IF v_old.employee_id <> v_new.employee_id OR v_old.document_type_id <> v_new.document_type_id THEN
    RETURN jsonb_build_object('status', 'different_document');
  END IF;

  v_carry := public.doc201_carry_rows(p_old_submission_id, NULL, p_new_submission_id, false);
  RETURN jsonb_build_object('status', 'ok', 'carried', v_carry -> 'carried', 'materialised', v_carry -> 'materialised');
END;
$$;

COMMENT ON FUNCTION public.doc201_carry_to_resubmission(uuid, uuid, uuid) IS
  'HR''s "Carry to the new submission" (R9-4): the old submission is rejected / withdrawn, the new one is PENDING for the same guard and document type. The old submission''s promise is materialised once onto the new submission (same promise_id) and every effective receipt / promise / collected mark bound to the old submission is carried onto it (carried_from_id = the source id, idempotent: a repeat carries 0). The old rows stay as history. Returns {status ok|old_not_cancelled|not_pending|different_document|not_found|invalid, carried, materialised}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_carry_to_resubmission(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_carry_to_resubmission(uuid, uuid, uuid) TO service_role;

-- §5 outbox ---------------------------------------------------------------------------------------------------------------------
-- The hard-copy promise reminders (R6-3, R6-4, R7-2, R8-4, R8-5, R9-5..R9-8): the SQL half of the daily promise sweep. The TS half
-- (app/api/cron/doc201-promise-sweep, T8) only decides what the registry / kill switch / preferences allow and sends the email; every
-- eligibility rule lives here and reads the ONE projection (doc201_copy_rows), so a reminder fires exactly when the badge says
-- "promised / overdue" (R6-6) and a receipt, a newer promise, a collected mark, a reject or an undo stops it in any order.
--   WHO IS NOTIFIED (doc201_promise_notice_base; the active promise of a lane that is not fulfilled and not cancelled: deadline <> none):
--     * a will_submit promise of the GUARD (promiser_role guard): due_soon + due -> every account of the guard (employees.user_id +
--       linked_user_ids, source 'guard_account'); overdue -> the guard's assigned + covering supervisors (source 'guard_overdue').
--       A supervisor or HR recording it on the guard's behalf changes nothing (the promiser is the guard).
--     * a promise whose promiser is a SUPERVISOR (will_submit, or collected = "I hold the original"): due_soon + due + overdue -> THAT
--       supervisor (source 'promiser', accountable = promiser). If the promiser is no longer a supervisor of the detachment (coverage
--       ended) the hand-over would silently stop, so it escalates to the detachment's current assigned + covering supervisors (source
--       'promiser_lapsed') instead.
--     * HR-PROMISER ROUTING CHOICE: a promise whose promiser is HR (role 'hr', will_submit) is a placeholder date for a paper the GUARD
--       owes, and HR has no inbox in the personal / supervisor sources, so it follows the guard rule (reminders to the guard's accounts,
--       overdue to the supervisors). One CASE arm in doc201_promise_notice_base if the owner prefers otherwise.
--     * a collected mark fulfils the guard's will_submit promise (the projection's active promise becomes the collected one), so the
--       guard's notices become ineligible (suppressed 'lifecycle') and the supervisor gets the hand-over notices, keyed to the mark.
--   WHEN (doc201_promise_notice_time_ok): ENQUEUE is catch-up, not exact-day: overdue whenever promised_by < today (downtime, late
--     approval); due only when promised_by = today; due_soon only when promised_by = today + 1; an obsolete reminder is never enqueued.
--     AT SEND time the same kinds are re-judged: due_soon while today < promised_by, due on the due day, overdue after it; else 'obsolete'.
--   OUTBOX LIFECYCLE. enqueue (upsert; also suppresses what stopped being eligible) -> claim (lease 15 min, fresh claim_token, attempts + 1)
--     -> in-app: doc201_promise_notice_deliver_in_app (token fence + eligibility re-check + inbox row + 'sent' in ONE transaction);
--     email: verify_claim right before sendEmail (renews the lease so the send window is covered), then email_result sent | retry.
--     A reclaimed row's old worker is a no-op (token mismatch). Email is at-least-once with that single window (no provider idempotency
--     key exists, lib/notifications/email.ts).
--   SUPPRESSION IS REVERSIBLE WHERE THE LIFECYCLE REVERSES (R8-4, R9-7): lifecycle (promise no longer eligible: receipt, newer promise,
--     collected mark, reject / withdraw, version moved, employee gone, recipient routing lost) and opt_out come back to pending through the
--     enqueue upsert when the promise is eligible again (reopen, receipt undo, collected undo, opt back in); obsolete, registry_off,
--     email_suppressed and sent are terminal.
-- GRANTS. The table has no session grant. Every RPC is SECURITY DEFINER with a pinned search_path and EXECUTE for service_role only,
-- except doc201_promise_delivery_state (authenticated, gated inside). The internal helpers are INVOKER, service_role only.
-- DEPLOY. After 20261109150000 section 5. Production only on the owner's explicit go. BACKOUT: DROP the functions below, then the table;
-- restore the previous optional_notification_kinds() body and delete the five doc201.hard_copy_* registry rows.

-- The temporal rule, written once. p_enqueue: the kind the sweep may enqueue TODAY; otherwise the kind that is still deliverable.
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_time_ok(p_kind text, p_promised_by date, p_today date, p_enqueue boolean)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE p_kind
    WHEN 'overdue'  THEN p_promised_by < p_today
    WHEN 'due'      THEN p_promised_by = p_today
    WHEN 'due_soon' THEN CASE WHEN p_enqueue THEN p_promised_by = p_today + 1 ELSE p_promised_by > p_today END
    ELSE false
  END
$$;

REVOKE ALL ON FUNCTION public.doc201_promise_notice_time_ok(text, date, date, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_time_ok(text, date, date, boolean) TO service_role;

-- Every (promise, kind, recipient) the routing rules above name for the active promises on p_today, WITHOUT the temporal filter.
-- Recipients must hold an active profile (a notification row needs the auth user). Reads doc201_copy_rows: no second copy of the rules.
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_base(p_today date, p_employee_ids uuid[] DEFAULT NULL)
RETURNS TABLE (promise_id uuid, employee_id uuid, kind text, promised_by date, recipient_user_id uuid, recipient_role text, source text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH pr AS (
    SELECT DISTINCT ON (r.promise_id)
           r.promise_id, r.employee_id, r.detachment_id, r.promised_by, r.promise_kind, r.promiser_role,
           COALESCE(
             (SELECT l.promiser_user_id FROM public.doc201_hard_copy_receipts l WHERE l.id = r.promise_ledger_id),
             (SELECT s.hard_copy_promiser_user_id FROM public.doc201_renewal_submissions s
               WHERE s.id = r.submission_id AND s.hard_copy_promise_id = r.promise_id)) AS promiser_user_id
      FROM public.doc201_copy_rows(p_today, NULL, p_employee_ids) r
     WHERE r.promise_id IS NOT NULL AND r.deadline <> 'none'
     ORDER BY r.promise_id, r.lane
  ),
  routed AS (
    -- the guard owes the paper (promiser guard, or HR's placeholder date): reminders to the guard's accounts ...
    SELECT p.promise_id, p.employee_id, k.kind, p.promised_by, a.user_id, 'guard'::text AS recipient_role, 'guard_account'::text AS source
      FROM pr p
      JOIN public.employees e ON e.id = p.employee_id
      CROSS JOIN LATERAL unnest(CASE WHEN e.user_id IS NULL THEN e.linked_user_ids ELSE e.linked_user_ids || e.user_id END) AS a(user_id)
      CROSS JOIN (VALUES ('due_soon'), ('due')) AS k(kind)
     WHERE p.promiser_role IN ('guard', 'hr')
    UNION ALL
    -- ... and the escalation to the guard's assigned + covering supervisors once it is overdue
    SELECT p.promise_id, p.employee_id, 'overdue'::text, p.promised_by, su.user_id, 'supervisor'::text, 'guard_overdue'::text
      FROM pr p
      CROSS JOIN LATERAL public.doc201_hard_copy_supervisor_users(p.detachment_id, p_today) AS su
     WHERE p.promiser_role IN ('guard', 'hr')
    UNION ALL
    -- a supervisor is accountable (promised, or holds the original): all three kinds to them, else to the current supervisors
    SELECT p.promise_id, p.employee_id, k.kind, p.promised_by, x.user_id, 'supervisor'::text, x.source
      FROM pr p
      CROSS JOIN (VALUES ('due_soon'), ('due'), ('overdue')) AS k(kind)
      CROSS JOIN LATERAL (
        SELECT p.promiser_user_id AS user_id, 'promiser'::text AS source
         WHERE EXISTS (SELECT 1 FROM public.doc201_hard_copy_supervisor_users(p.detachment_id, p_today) s1 WHERE s1.user_id = p.promiser_user_id)
        UNION ALL
        SELECT s2.user_id, 'promiser_lapsed'::text
          FROM public.doc201_hard_copy_supervisor_users(p.detachment_id, p_today) s2
         WHERE NOT EXISTS (SELECT 1 FROM public.doc201_hard_copy_supervisor_users(p.detachment_id, p_today) s3 WHERE s3.user_id = p.promiser_user_id)
      ) AS x
     WHERE p.promiser_role = 'supervisor'
  )
  SELECT DISTINCT rt.promise_id, rt.employee_id, rt.kind, rt.promised_by, rt.user_id, rt.recipient_role, rt.source
    FROM routed rt
    JOIN public.profiles pf ON pf.id = rt.user_id AND pf.status = 'active'
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_base(date, uuid[]) IS
  'Every (promise, kind, recipient) the reminder routing names for the active unfulfilled uncancelled promises on p_today, without the temporal filter. Built on doc201_copy_rows. Service role only; the outbox RPCs call it.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_base(date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_base(date, uuid[]) TO service_role;

-- The verdict on outbox rows against today's projection: NULL = still deliverable, 'lifecycle' = the promise / routing no longer holds
-- (reversible), 'obsolete' = the kind has passed its day (terminal). p_ids NULL = every unsent (pending / sending) row.
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_verdicts(p_today date, p_ids bigint[] DEFAULT NULL)
RETURNS TABLE (id bigint, reason text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH n AS (
    SELECT t.id, t.promise_id, t.employee_id, t.kind, t.recipient_user_id
      FROM public.doc201_hard_copy_promise_notices t
     WHERE CASE WHEN p_ids IS NULL THEN t.state IN ('pending', 'sending') ELSE t.id = ANY (p_ids) END
  ),
  b AS (
    SELECT bb.*
      FROM public.doc201_promise_notice_base(p_today, COALESCE((SELECT array_agg(DISTINCT n2.employee_id) FROM n n2), ARRAY[]::uuid[])) bb
  )
  SELECT n.id,
         CASE WHEN b.promise_id IS NULL THEN 'lifecycle'
              WHEN NOT public.doc201_promise_notice_time_ok(n.kind, b.promised_by, p_today, false) THEN 'obsolete'
         END
    FROM n
    LEFT JOIN b ON b.promise_id = n.promise_id AND b.kind = n.kind AND b.recipient_user_id = n.recipient_user_id
$$;

REVOKE ALL ON FUNCTION public.doc201_promise_notice_verdicts(date, bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_verdicts(date, bigint[]) TO service_role;

-- Can p_user_id VIEW the admin section (the TS canViewSection rule): an active super admin / department manager always; any other active
-- profile needs one admin classification that has no 'all' or 'read' restriction on the section.
CREATE OR REPLACE FUNCTION public.doc201_admin_can_view_section(p_user_id uuid, p_section_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_user_id AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = p_section_key AND r.restricted_action IN ('all', 'read'))
         )
       )
  )
$$;

REVOKE ALL ON FUNCTION public.doc201_admin_can_view_section(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_admin_can_view_section(uuid, text) TO service_role;

-- ---------------------------------------------------------------------------
-- candidates
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_candidates(p_today date)
RETURNS TABLE (promise_id uuid, employee_id uuid, kind text, recipient_user_id uuid, recipient_role text, source text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.promise_id, b.employee_id, b.kind, b.recipient_user_id, b.recipient_role, b.source
    FROM public.doc201_promise_notice_base(p_today) b
   WHERE p_today IS NOT NULL
     AND public.doc201_promise_notice_time_ok(b.kind, b.promised_by, p_today, true)
   ORDER BY b.promise_id, b.kind, b.recipient_user_id
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_candidates(date) IS
  'The reminders the sweep may enqueue on p_today (PHT): active unfulfilled uncancelled promises x kind x recipient, catch-up temporal rules (overdue whenever promised_by < today, due on the day, due_soon the day before). The cron filters these through resolveDispatch / the kill switch / preferences and passes the survivors, per channel, to doc201_promise_notice_enqueue. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_candidates(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_candidates(date) TO service_role;

-- ---------------------------------------------------------------------------
-- enqueue
-- ---------------------------------------------------------------------------
-- p_rows: [{promise_id, kind, recipient_user_id, channel}]. The cron may only SUBTRACT: a row is written only when it is ALSO a current
-- candidate (the employee, role and eligibility come from the projection, never from the JSON). The same call suppresses every unsent
-- row that stopped being eligible: 'lifecycle' (reversible) or 'obsolete' (terminal).
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_enqueue(p_today date, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '120s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_inserted    int := 0;
  v_reactivated int := 0;
  v_lifecycle   int := 0;
  v_obsolete    int := 0;
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_promise_notice_enqueue: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_rows IS NOT NULL AND jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'doc201_promise_notice_enqueue: p_rows must be a JSON array' USING ERRCODE = '22023';
  END IF;

  WITH want AS (
    SELECT DISTINCT x.promise_id, x.kind, x.recipient_user_id, x.channel
      FROM jsonb_to_recordset(COALESCE(p_rows, '[]'::jsonb)) AS x(promise_id uuid, kind text, recipient_user_id uuid, channel text)
     WHERE x.channel IN ('in_app', 'email')
  ),
  ins AS (
    INSERT INTO public.doc201_hard_copy_promise_notices AS n (promise_id, employee_id, kind, recipient_user_id, recipient_role, channel)
    SELECT b.promise_id, b.employee_id, b.kind, b.recipient_user_id, b.recipient_role, w.channel
      FROM public.doc201_promise_notice_base(p_today) b
      JOIN want w ON w.promise_id = b.promise_id AND w.kind = b.kind AND w.recipient_user_id = b.recipient_user_id
     WHERE public.doc201_promise_notice_time_ok(b.kind, b.promised_by, p_today, true)
    ON CONFLICT (promise_id, kind, recipient_user_id, channel) DO UPDATE
      SET state = 'pending', suppressed_reason = NULL, next_attempt_at = now(), updated_at = now()
      WHERE n.state = 'suppressed' AND n.suppressed_reason IN ('lifecycle', 'opt_out')
    RETURNING (xmax = 0) AS inserted
  )
  SELECT count(*) FILTER (WHERE inserted), count(*) FILTER (WHERE NOT inserted) INTO v_inserted, v_reactivated FROM ins;

  WITH v AS (
    SELECT vd.id, vd.reason FROM public.doc201_promise_notice_verdicts(p_today) vd WHERE vd.reason IS NOT NULL
  ),
  u AS (
    UPDATE public.doc201_hard_copy_promise_notices n
       SET state = 'suppressed', suppressed_reason = v.reason, updated_at = now()
      FROM v
     WHERE n.id = v.id AND n.state IN ('pending', 'sending')
    RETURNING v.reason
  )
  SELECT count(*) FILTER (WHERE reason = 'lifecycle'), count(*) FILTER (WHERE reason = 'obsolete') INTO v_lifecycle, v_obsolete FROM u;

  RETURN jsonb_build_object('enqueued', v_inserted, 'reactivated', v_reactivated,
                            'suppressed_lifecycle', v_lifecycle, 'suppressed_obsolete', v_obsolete);
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_enqueue(date, jsonb) IS
  'Upserts the cron-filtered reminders ([{promise_id, kind, recipient_user_id, channel}], only rows that are also current candidates) into the outbox; a lifecycle / opt_out suppressed row returns to pending (R9-7). Also suppresses unsent rows whose promise stopped being eligible (lifecycle) or whose kind has passed (obsolete). Returns {enqueued, reactivated, suppressed_lifecycle, suppressed_obsolete}. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_enqueue(date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_enqueue(date, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- claim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_claim(p_limit int)
RETURNS TABLE (id bigint, promise_id uuid, employee_id uuid, kind text, recipient_user_id uuid, recipient_role text, channel text,
               attempts int, claim_token uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'doc201_promise_notice_claim: limit must be 1..500' USING ERRCODE = '22023';
  END IF;

  -- a lease that expired on the last allowed attempt is not reclaimed forever: it fails with a constant code
  UPDATE public.doc201_hard_copy_promise_notices n
     SET state = 'failed', last_error_code = 'lease_expired', updated_at = now()
   WHERE n.state = 'sending' AND n.claimed_at < now() - interval '15 minutes' AND n.attempts >= 3;

  RETURN QUERY
  WITH cand AS (
    SELECT t.id
      FROM public.doc201_hard_copy_promise_notices t
     WHERE (t.state = 'pending' AND t.next_attempt_at <= now())
        OR (t.state = 'sending' AND t.claimed_at < now() - interval '15 minutes')
     ORDER BY t.next_attempt_at, t.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.doc201_hard_copy_promise_notices n
     SET state = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = n.attempts + 1, updated_at = now()
    FROM cand
   WHERE n.id = cand.id
  RETURNING n.id, n.promise_id, n.employee_id, n.kind, n.recipient_user_id, n.recipient_role, n.channel, n.attempts, n.claim_token;
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_claim(int) IS
  'Claims up to p_limit due outbox rows (pending and due, or sending with an expired 15-minute lease): FOR UPDATE SKIP LOCKED, fresh claim_token, attempts + 1. Overlapping workers get disjoint rows; a crashed worker''s rows are reclaimed (and fail with lease_expired after the third attempt). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_claim(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_claim(int) TO service_role;

-- ---------------------------------------------------------------------------
-- verify before sendEmail
-- ---------------------------------------------------------------------------
-- True only when the row is still 'sending' with THIS token and the lease has not expired AND the reminder is still eligible (R8-5: an
-- ineligible row is suppressed here and false is returned, so nothing is sent). A true answer renews the lease from now, so the send that
-- follows is covered by a fresh 15 minutes and no other worker can reclaim the row meanwhile (R9-6).
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_verify_claim(p_id bigint, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_n      public.doc201_hard_copy_promise_notices%ROWTYPE;
  v_reason text;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN RETURN false; END IF;
  SELECT * INTO v_n FROM public.doc201_hard_copy_promise_notices WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token
     OR v_n.claimed_at IS NULL OR v_n.claimed_at < now() - interval '15 minutes' THEN
    RETURN false;
  END IF;
  SELECT vd.reason INTO v_reason FROM public.doc201_promise_notice_verdicts((now() AT TIME ZONE 'Asia/Manila')::date, ARRAY[p_id]) vd;
  IF v_reason IS NOT NULL THEN
    UPDATE public.doc201_hard_copy_promise_notices SET state = 'suppressed', suppressed_reason = v_reason, updated_at = now() WHERE id = p_id;
    RETURN false;
  END IF;
  UPDATE public.doc201_hard_copy_promise_notices SET claimed_at = now(), updated_at = now() WHERE id = p_id;
  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_verify_claim(bigint, uuid) IS
  'Called right before sendEmail: true only if the row is still sending with this claim token, the lease has not expired and the reminder is still eligible (else suppressed lifecycle / obsolete and false). A true answer renews the lease. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_verify_claim(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_verify_claim(bigint, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- in-app delivery
-- ---------------------------------------------------------------------------
-- Statuses (jsonb 'status'): sent | already_sent | suppressed | stale_claim | not_found | wrong_channel | invalid. p_today defaults to the
-- PHT day of the database clock (tests and replays may pass it). One transaction: the token fence, the eligibility re-check (R8-5), the
-- inbox row (notifications for a guard, supervisor_notifications for a supervisor) and the 'sent' stamp with its notification_id.
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_deliver_in_app(
  p_id    bigint,
  p_token uuid,
  p_title text,
  p_body  text,
  p_href  text,
  p_today date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_n        public.doc201_hard_copy_promise_notices%ROWTYPE;
  v_today    date := COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_reason   text;
  v_det      uuid;
  v_nid      uuid;
  v_kind     text;
  v_payload  jsonb;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument'); END IF;
  SELECT * INTO v_n FROM public.doc201_hard_copy_promise_notices WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  IF v_n.channel <> 'in_app' THEN RETURN jsonb_build_object('status', 'wrong_channel'); END IF;
  IF v_n.state = 'sent' THEN RETURN jsonb_build_object('status', 'already_sent', 'notification_id', v_n.notification_id); END IF;
  IF v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token THEN
    RETURN jsonb_build_object('status', 'stale_claim');   -- reclaimed by another worker, suppressed, or never claimed: a no-op
  END IF;
  IF p_title IS NULL OR btrim(p_title) = '' OR char_length(p_title) > 200 OR char_length(COALESCE(p_body, '')) > 2000
     OR (p_href IS NOT NULL AND (p_href !~ '^/[^/]' OR char_length(p_href) > 300)) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'title_body_or_href');
  END IF;

  SELECT vd.reason INTO v_reason FROM public.doc201_promise_notice_verdicts(v_today, ARRAY[p_id]) vd;
  IF v_reason IS NOT NULL THEN
    UPDATE public.doc201_hard_copy_promise_notices SET state = 'suppressed', suppressed_reason = v_reason, updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'suppressed', 'reason', v_reason);
  END IF;

  SELECT e.detachment_id INTO v_det FROM public.employees e WHERE e.id = v_n.employee_id;
  v_kind := 'doc201.hard_copy_' || v_n.kind;
  v_payload := jsonb_build_object('title', p_title, 'body', COALESCE(p_body, ''), 'href', p_href, 'promise_id', v_n.promise_id,
                                  'notice_id', v_n.id, 'notice_kind', v_n.kind, 'employee_id', v_n.employee_id, 'source', 'cron');
  IF v_n.recipient_role = 'guard' THEN
    INSERT INTO public.notifications (recipient_id, kind, related_guard_id, related_detachment_id, payload)
    VALUES (v_n.recipient_user_id, v_kind, v_n.employee_id, v_det, v_payload)
    RETURNING id INTO v_nid;
  ELSE
    INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload)
    VALUES (v_n.recipient_user_id, v_kind, CASE v_n.kind WHEN 'overdue' THEN 'high' WHEN 'due' THEN 'medium' ELSE 'low' END, v_det,
            p_title, COALESCE(p_body, ''), v_payload || jsonb_build_object('detachment_id', v_det))
    RETURNING id INTO v_nid;
  END IF;

  UPDATE public.doc201_hard_copy_promise_notices
     SET state = 'sent', sent_at = now(), notification_id = v_nid, last_error_code = NULL, updated_at = now()
   WHERE id = p_id;
  RETURN jsonb_build_object('status', 'sent', 'notification_id', v_nid);
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_deliver_in_app(bigint, uuid, text, text, text, date) IS
  'Delivers an in-app reminder in ONE transaction: requires state sending + the claim token (a reclaimed row''s old worker is a no-op: stale_claim), re-checks eligibility at send time (receipt / newer promise / collected mark / reject / employee gone / recipient routing lost -> suppressed lifecycle; kind passed -> suppressed obsolete), inserts the inbox row (notifications for a guard, supervisor_notifications for a supervisor) and stamps sent + notification_id. Already sent: returns the existing notification_id. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_deliver_in_app(bigint, uuid, text, text, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_deliver_in_app(bigint, uuid, text, text, text, date) TO service_role;

-- ---------------------------------------------------------------------------
-- TS-side decisions and the email result
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_suppress(p_id bigint, p_token uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
BEGIN
  IF p_id IS NULL OR p_token IS NULL OR p_reason IS NULL OR p_reason NOT IN ('opt_out', 'registry_off', 'email_suppressed') THEN
    RETURN false;
  END IF;
  UPDATE public.doc201_hard_copy_promise_notices
     SET state = 'suppressed', suppressed_reason = p_reason, updated_at = now()
   WHERE id = p_id AND state = 'sending' AND claim_token = p_token;
  RETURN FOUND;
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_suppress(bigint, uuid, text) IS
  'The cron''s own decisions on a claimed row: opt_out (reversible), registry_off / email_suppressed (terminal). Needs state sending + the claim token; true when the row was suppressed. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_suppress(bigint, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_suppress(bigint, uuid, text) TO service_role;

-- 'sent': the email went out. 'retry': a real failure: back to pending at the next day 08:00 PHT, or 'failed' after the third attempt.
-- (A deliberate suppression from outboxOutcome is NOT a retry: the cron calls doc201_promise_notice_suppress(.., 'email_suppressed').)
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_email_result(p_id bigint, p_token uuid, p_outcome text, p_error_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
DECLARE
  v_n    public.doc201_hard_copy_promise_notices%ROWTYPE;
  v_code text := CASE WHEN p_error_code ~ '^[a-z0-9_]{1,40}$' THEN p_error_code ELSE 'send_failed' END;
BEGIN
  IF p_id IS NULL OR p_token IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('sent', 'retry') THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  SELECT * INTO v_n FROM public.doc201_hard_copy_promise_notices WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  IF v_n.channel <> 'email' THEN RETURN jsonb_build_object('status', 'wrong_channel'); END IF;
  IF v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;

  IF p_outcome = 'sent' THEN
    UPDATE public.doc201_hard_copy_promise_notices SET state = 'sent', sent_at = now(), last_error_code = NULL, updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'sent');
  ELSIF v_n.attempts >= 3 THEN
    UPDATE public.doc201_hard_copy_promise_notices SET state = 'failed', last_error_code = v_code, updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'failed');
  ELSE
    UPDATE public.doc201_hard_copy_promise_notices
       SET state = 'pending', claim_token = NULL, claimed_at = NULL, last_error_code = v_code, updated_at = now(),
           next_attempt_at = (((now() AT TIME ZONE 'Asia/Manila')::date + 1)::timestamp + time '08:00') AT TIME ZONE 'Asia/Manila'
     WHERE id = p_id;
    RETURN jsonb_build_object('status', 'retry');
  END IF;
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_email_result(bigint, uuid, text, text) IS
  'Records an email attempt (needs state sending + the claim token): sent, or retry = back to pending at the next day 08:00 PHT (failed after the third attempt). The error code must be a constant snake_case code (else send_failed). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_email_result(bigint, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_email_result(bigint, uuid, text, text) TO service_role;

-- ---------------------------------------------------------------------------
-- the facts the cron needs to write a notice
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_promise_notice_context(p_ids bigint[], p_today date DEFAULT NULL)
RETURNS TABLE (
  id bigint, promise_id uuid, kind text, channel text, recipient_user_id uuid, recipient_role text, recipient_name text, recipient_email text,
  employee_id uuid, guard_name text, guard_code text, detachment_id uuid, detachment_name text,
  doc_key text, doc_label text, lane text, promise_kind text, promised_by date, overdue_days int, promiser_role text, promiser_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH t AS (
    SELECT n.* FROM public.doc201_hard_copy_promise_notices n WHERE n.id = ANY (COALESCE(p_ids, ARRAY[]::bigint[]))
  ),
  d AS (SELECT COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date) AS today)
  SELECT t.id, t.promise_id, t.kind, t.channel, t.recipient_user_id, t.recipient_role, pf.full_name, pf.email,
         t.employee_id, r.guard_name, r.guard_code, r.detachment_id, r.detachment_name,
         r.doc_key, r.doc_label, r.lane, r.promise_kind, r.promised_by,
         CASE WHEN r.promised_by < d.today THEN d.today - r.promised_by END, r.promiser_role, r.promiser_name
    FROM t
    CROSS JOIN d
    LEFT JOIN public.profiles pf ON pf.id = t.recipient_user_id
    LEFT JOIN LATERAL (
      SELECT cr.* FROM public.doc201_copy_rows(d.today, NULL, ARRAY[t.employee_id]) cr WHERE cr.promise_id = t.promise_id LIMIT 1
    ) r ON true
   ORDER BY t.id
$$;

COMMENT ON FUNCTION public.doc201_promise_notice_context(bigint[], date) IS
  'The facts to word a claimed reminder: recipient (name, email), guard, detachment, document, promised date, overdue days, promiser, read from the same projection. The projection columns are NULL when the promise is gone (the deliver step then suppresses it). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_promise_notice_context(bigint[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_promise_notice_context(bigint[], date) TO service_role;

-- ---------------------------------------------------------------------------
-- delivery state for HR (R9-8)
-- ---------------------------------------------------------------------------
-- GATE (there is no SQL twin of requireDocumentEdit): the caller must pass (SELECT public.is_admin_tier()) AND be able to VIEW the
-- Deployment or the Human Resources admin section (doc201_admin_can_view_section, the canViewSection rule) -- the two sections the 201
-- pages live in. Anyone else gets no rows (not an error: the list simply shows no delivery state). Returns state only, never the
-- recipient, the claim token or an error code.
CREATE OR REPLACE FUNCTION public.doc201_promise_delivery_state(p_promise_ids uuid[])
RETURNS TABLE (promise_id uuid, channel text, kind text, state text, sent_at timestamptz, attempts int)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT (
    (SELECT public.is_admin_tier())
    AND (public.doc201_admin_can_view_section((SELECT auth.uid()), 'deployment')
         OR public.doc201_admin_can_view_section((SELECT auth.uid()), 'human-resources'))
  ) THEN
    RETURN;
  END IF;
  IF p_promise_ids IS NULL OR cardinality(p_promise_ids) = 0 THEN RETURN; END IF;
  IF cardinality(p_promise_ids) > 1000 THEN
    RAISE EXCEPTION 'doc201_promise_delivery_state: at most 1000 promise ids' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT n.promise_id, n.channel, n.kind, n.state, n.sent_at, n.attempts
    FROM public.doc201_hard_copy_promise_notices n
   WHERE n.promise_id = ANY (p_promise_ids)
   ORDER BY n.promise_id, n.id;
END;
$$;

COMMENT ON FUNCTION public.doc201_promise_delivery_state(uuid[]) IS
  'Delivery state of the reminders of the given promises (promise_id, channel, kind, state, sent_at, attempts) for HR. SECURITY DEFINER; gated inside on is_admin_tier() AND view access to the Deployment or Human Resources section; anyone else gets no rows.';
REVOKE ALL ON FUNCTION public.doc201_promise_delivery_state(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_promise_delivery_state(uuid[]) TO authenticated, service_role;
