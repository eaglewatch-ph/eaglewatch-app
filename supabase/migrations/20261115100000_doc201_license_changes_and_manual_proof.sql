-- 201 licence changes log + manual hand-save proof against the licence the editor saw (doc201 licence follow-ups, #1857 / #1869 / #1871).
--
-- WHAT.
--   1. public.doc201_license_changes: an append-only change log of EVERY employees.license_expiry_date transition (set, change, clearing
--      included), written by the database (AFTER INSERT OR UPDATE OF license_expiry_date trigger on employees). Each row says which writer
--      path made the change: doc201_apply_renewal ('apply_renewal'), doc201_manual_record_write ('manual_record_write'),
--      doc201_manual_license_write ('manual_license_write'), the 201 import ('import'), or anything else ('other': a direct admin edit,
--      a SQL fix, another module). 'ledger_backfill' / 'ledger_write' rows are the existing doc201_license_versions history, copied once
--      by this migration (old_* NULL, never invented).
--   2. The four licence writers name themselves: a STATEMENT-SCOPED label. Each sets the transaction-local setting doc201.license_writer
--      right before its ONE licence UPDATE and restores the previous value right after it (marked "doc201-license-writer" blocks; the
--      bodies are otherwise the latest definitions byte for byte, SET clauses, grants and comments carried). A function-level
--      SET doc201.license_writer was spiked on the pipeline stack (PG 17, non-superuser postgres) and is REFUSED ("permission denied to set
--      parameter"), so that design is dropped. The label is writer-path attribution, not authentication: it cannot prove a human used a
--      screen, and a role that can run SQL could set it. Wording on the card: "made without the 201 screens".
--   3. doc201_manual_record_write (the hand save of a Security License record): when the app sends p.seen_license_generation (the licence
--      token the editor saw at open), an expiry-preserving scan save is proven against the EMPLOYEE's licence expiry only when that token
--      is still the employee's current token (checked under the employee lock); a stale token RAISES doc201_license_changed and nothing is
--      written. The key absent keeps today's behaviour exactly (the proof call with the record-expiry equality).
--   4. notification_registry seed row 'doc201.license_offscreen_digest' (admin): the weekly count of off-screen licence changes sent next
--      to the doc201 backlog digest (precedent: doc201.overdue_promises_digest, 20261109150000).
--
-- WHY. (a) The Security License scan history needs the licence's own change record: the ledger (doc201_license_versions) maps a token to a
-- date but cannot see a clearing or a token re-used with a new date. (b) HR wants to know about licence changes made outside the normal
-- screens (a direct update): this log is the audit source of the weekly count. (c) A hand save that keeps the record's expiry while the
-- licence has moved on was proven against whatever licence was current at save time; the editor may have been looking at an older one
-- (#1869 / #1871), so the token the editor saw is now compared under the employee lock.
--
-- WHAT IT CANNOT KNOW. Changes before this migration are only what the ledger holds (copied rows: new_* from the ledger, old_* NULL,
-- changed_at = the ledger's recorded_at). Tracking start for the whole deployment = the earliest recorded_at of this table (the migration
-- time of the copy). employee_id is an FK ON DELETE CASCADE: the log describes a live employee's licence and goes with the employee, like
-- the ledger.
--
-- COPY BOUNDARY (R-11). CREATE TRIGGER takes SHARE ROW EXCLUSIVE on employees and holds it to commit; the ledger copy follows it in the same
-- transaction, so no licence write can land after the copy without the trigger seeing it, and a write committed before is already in the
-- ledger (the ledger trigger writes in the changing transaction): never both, never neither. The trigger and the copy sit in ONE DO block, so they are atomic even when a
-- file is applied statement by statement, and SET LOCAL lock_timeout = '5s' (inside it) fails the migration cleanly instead of
-- queueing behind a long employees write (a top-level SET LOCAL is a no-op in that mode; precedent 20261109150000).
--
-- DEPLOY. Apply on the owner's explicit go, after review; dry run first (begin; <this file>; rollback;), then the real apply. Migration
-- first is safe: the deployed app ignores the table, the trigger and the label, and does not send seen_license_generation (an extra key
-- is ignored by the old body anyway). Repeat the function-level SET spike on prod inside begin/rollback before the real apply (expect the
-- same refusal; a success changes nothing: this file ships the statement-scoped label). Verify the EFFECT afterwards: the table, RLS +
-- the one SELECT policy, relacl, pg_trigger for trg_employees_license_changes / trg_license_changes_immutable / trg_license_changes_no_truncate,
-- md5(prosrc) of the four writers against this file, proconfig of the four writers UNCHANGED (no label there), the registry row, "copied
-- rows = ledger rows at copy time", and that a raw UPDATE of employees.license_expiry_date inside a rolled-back transaction logs 'other'.
-- BACKOUT, in this order: (1) redeploy app code that does not read doc201_license_changes and does not send seen_license_generation;
-- (2) restore the four writers from their pre-images (CREATE OR REPLACE): doc201_manual_record_write and doc201_apply_renewal from
-- 20261114100000, doc201_apply_import_writes from 20261109150100, doc201_manual_license_write from 20261107140000;
-- (3) DROP TRIGGER trg_employees_license_changes ON public.employees; DROP FUNCTION public.employees_record_license_change();
-- (4) export the change log (it holds history collected since deploy), then DROP TABLE public.doc201_license_changes;
-- DROP FUNCTION public.doc201_license_changes_guard(); DELETE FROM public.notification_registry WHERE source = 'admin' AND key = 'doc201.license_offscreen_digest'.

CREATE TABLE public.doc201_license_changes (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id         uuid        NOT NULL REFERENCES public.employees (id) ON DELETE CASCADE,
  old_expiry          date        NULL,
  new_expiry          date        NULL,
  old_generation      uuid        NULL,
  new_generation      uuid        NULL,
  writer              text        NOT NULL,
  ledger_conflicted   boolean     NOT NULL DEFAULT false,
  changed_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT doc201_lc_writer_chk CHECK (writer IN
    ('apply_renewal', 'manual_record_write', 'manual_license_write', 'import', 'other', 'ledger_backfill', 'ledger_write'))
);

CREATE INDEX doc201_lc_employee_idx ON public.doc201_license_changes (employee_id, id);
CREATE INDEX doc201_lc_other_changed_idx ON public.doc201_license_changes (changed_at) WHERE writer = 'other';
-- Plain indexes for the two "earliest row of the WHOLE log" readers (an insert-only table that only grows): getLicenseHistory orders by
-- (changed_at, id) limit 1 on every employee Documents tab load, loadOffScreenLicenseChanges by (recorded_at, id) limit 1 on every Overview load.
CREATE INDEX doc201_lc_changed_idx ON public.doc201_license_changes (changed_at, id);
CREATE INDEX doc201_lc_recorded_idx ON public.doc201_license_changes (recorded_at, id);

COMMENT ON TABLE public.doc201_license_changes IS
  'Append-only log of every employees.license_expiry_date transition (set, change, clearing), written by trg_employees_license_changes (SECURITY DEFINER) and the one-off copy of the doc201_license_versions ledger. writer says which path made the change: the four licence writers label themselves, anything else is other. Cascades with the employee. Insert-only (UPDATE and TRUNCATE are refused). Readable like doc201_license_versions (guard themself, supervisor, admin tier).';
COMMENT ON COLUMN public.doc201_license_changes.employee_id IS 'The employee whose licence changed (FK, ON DELETE CASCADE).';
COMMENT ON COLUMN public.doc201_license_changes.old_expiry IS 'employees.license_expiry_date before the change; NULL = none then (and for copied ledger rows, where it is unknown).';
COMMENT ON COLUMN public.doc201_license_changes.new_expiry IS 'employees.license_expiry_date after the change; NULL = the licence was cleared.';
COMMENT ON COLUMN public.doc201_license_changes.old_generation IS 'employees.license_generation before the change (NULL for an insert, a first date, or a copied ledger row).';
COMMENT ON COLUMN public.doc201_license_changes.new_generation IS 'employees.license_generation after the change (NULL when the licence was cleared).';
COMMENT ON COLUMN public.doc201_license_changes.writer IS 'apply_renewal / manual_record_write / manual_license_write / import = the validated writer that labelled the statement; other = anything else (direct edit, SQL fix, another module); ledger_backfill / ledger_write = copied from doc201_license_versions (source backfill: on file when tracking started; write: changed, screen not recorded).';
COMMENT ON COLUMN public.doc201_license_changes.ledger_conflicted IS 'Copied ledger rows only: the ledger flagged the token as seen with two different dates.';
COMMENT ON COLUMN public.doc201_license_changes.changed_at IS 'When the licence changed (clock_timestamp()); for copied ledger rows the ledger''s recorded_at.';
COMMENT ON COLUMN public.doc201_license_changes.recorded_at IS 'When THIS row was written: equal to changed_at for trigger rows, the migration time for copied ledger rows. The earliest value is the deployment-wide tracking start.';

ALTER TABLE public.doc201_license_changes ENABLE ROW LEVEL SECURITY;

-- Same audience as doc201_license_versions_read / doc201_scan_history: an active admin-tier user, an active supervisor, or the guard themself.
CREATE POLICY "doc201_license_changes_read" ON public.doc201_license_changes
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (
      (SELECT public.is_active_user())
      AND (
        (SELECT public.is_admin_tier())
        OR (SELECT EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor'::text]
        ))
      )
    )
    OR EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = doc201_license_changes.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
    )
  );

-- service_role is revoked too: the schema default privileges would otherwise leave it ALL.
REVOKE ALL ON public.doc201_license_changes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc201_license_changes TO authenticated;
-- SELECT only: the reader uses the admin client; the recorder trigger and the migration run as the owner, nothing writes this table as service_role.
GRANT SELECT ON public.doc201_license_changes TO service_role;
-- The identity sequence (public.doc201_license_changes_id_seq) is granted to no session role: GENERATED ALWAYS inserts need no sequence privilege.

-- Insert-only: every UPDATE (row trigger) and TRUNCATE (statement trigger) is refused, whoever runs it. DELETE is granted to no session role
-- and is left to the FK cascade: a row DELETE guard would break the cascade when an employee is deleted.
CREATE OR REPLACE FUNCTION public.doc201_license_changes_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'doc201_license_changes is insert-only';
END;
$$;

COMMENT ON FUNCTION public.doc201_license_changes_guard() IS
  'BEFORE UPDATE (row) and BEFORE TRUNCATE (statement) on doc201_license_changes (20261115100000): the log is insert-only. Writes nothing (SECURITY INVOKER is fine).';
REVOKE ALL ON FUNCTION public.doc201_license_changes_guard() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_license_changes_immutable
  BEFORE UPDATE ON public.doc201_license_changes
  FOR EACH ROW EXECUTE FUNCTION public.doc201_license_changes_guard();

-- A row trigger does not see TRUNCATE; this statement trigger closes it.
CREATE TRIGGER trg_license_changes_no_truncate
  BEFORE TRUNCATE ON public.doc201_license_changes
  FOR EACH STATEMENT EXECUTE FUNCTION public.doc201_license_changes_guard();

-- The recorder. AFTER trigger, so NEW already carries the token trg_employees_license_generation (BEFORE) minted or the writer set.
-- SECURITY DEFINER because sessions that edit employees hold no write grant on the log; the owner bypasses its RLS.
-- A row is written for an INSERT with a licence date and for every UPDATE that changes the date (clearing included). A token-only change
-- is not a date change and is not logged. The writer label is read from the transaction-local setting the four licence writers set around
-- their one licence UPDATE; any other value (or none) is 'other'. Never raises on a label problem.
CREATE OR REPLACE FUNCTION public.employees_record_license_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_label text := current_setting('doc201.license_writer', true);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.license_expiry_date IS NULL THEN
      RETURN NULL;
    END IF;
  ELSIF NEW.license_expiry_date IS NOT DISTINCT FROM OLD.license_expiry_date THEN
    RETURN NULL;   -- the column list fired on an assignment that changed no date
  END IF;

  INSERT INTO public.doc201_license_changes (employee_id, old_expiry, new_expiry, old_generation, new_generation, writer)
  VALUES (NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.license_expiry_date END,
          NEW.license_expiry_date,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.license_generation END,
          NEW.license_generation,
          CASE WHEN v_label IN ('apply_renewal', 'manual_record_write', 'manual_license_write', 'import') THEN v_label ELSE 'other' END);
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.employees_record_license_change() IS
  'AFTER INSERT OR UPDATE OF license_expiry_date on employees (20261115100000). Logs one doc201_license_changes row per licence date transition (INSERT with a date, or UPDATE that changes it, clearing included). writer = the label doc201.license_writer set by the four licence writers around their licence UPDATE, else other.';
REVOKE ALL ON FUNCTION public.employees_record_license_change() FROM PUBLIC, anon, authenticated;

-- R-11: the trigger FIRST, then the ledger copy, both in ONE transaction (see COPY BOUNDARY above). A DO block, so the pair is atomic and
-- lock_timeout holds whatever way the file is applied.
DO $license_changes$
BEGIN
  SET LOCAL lock_timeout = '5s';

  CREATE TRIGGER trg_employees_license_changes
    AFTER INSERT OR UPDATE OF license_expiry_date
    ON public.employees
    FOR EACH ROW EXECUTE FUNCTION public.employees_record_license_change();

  -- The existing ledger history kept once: one row per doc201_license_versions row. old_* stay NULL (never invented); changed_at = the
  -- ledger's recorded_at; recorded_at = the migration's clock (now(), one value for the whole copy). Not prod-keyed; a no-op on an empty stack
  -- (lint:replay). Ordered so the identity ids follow the ledger's order.
  INSERT INTO public.doc201_license_changes
    (employee_id, old_expiry, new_expiry, old_generation, new_generation, writer, ledger_conflicted, changed_at, recorded_at)
  SELECT v.employee_id, NULL, v.license_expiry_date, NULL, v.license_generation,
         CASE v.source WHEN 'backfill' THEN 'ledger_backfill' ELSE 'ledger_write' END,
         v.conflicted, v.recorded_at, now()
    FROM public.doc201_license_versions v
   ORDER BY v.recorded_at, v.id;
END;
$license_changes$;

-- ---- the four licence writers: the latest definitions + the statement-scoped label --------------------------------------------------
-- Each CREATE OR REPLACE below is the latest definition of the writer byte for byte (SET clauses, SECURITY DEFINER, COMMENT, REVOKE / GRANT
-- carried) plus blocks marked "-- doc201-license-writer: begin" ... "-- doc201-license-writer: end" (one DECLARE line, the label set right
-- before the ONE licence UPDATE and its restore right after it). doc201_manual_record_write additionally replaces its
-- "doc201-license-proof" block (see its comment). __tests__/lib/doc201/license-proof-writers-parity.test.ts proves that removing the
-- marked blocks gives the previous body back; __tests__/guards/license-writer-label.test.ts keeps future redefinitions honest.
-- Pre-images: doc201_manual_record_write and doc201_apply_renewal 20261114100000; doc201_apply_import_writes 20261109150100;
-- doc201_manual_license_write 20261107140000.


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

CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  -- doc201-license-writer: begin
  v_prev_writer text;
  -- doc201-license-writer: end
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
    -- doc201-license-writer: begin
    -- Label the next statement for employees_record_license_change; restored right after. No RETURN, EXIT or handler in between: an
    -- error aborts the statement and the (sub)transaction, which rolls the label back with it.
    v_prev_writer := current_setting('doc201.license_writer', true);
    PERFORM set_config('doc201.license_writer', 'apply_renewal', true);
    -- doc201-license-writer: end
    -- doc201-generation: begin
    UPDATE public.employees SET license_expiry_date = v_expiry_date, license_generation = v_gen WHERE id = v_employee_id;
    -- doc201-generation: was     UPDATE public.employees SET license_expiry_date = v_expiry_date WHERE id = v_employee_id;
    -- doc201-generation: end
    -- doc201-license-writer: begin
    PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
    -- doc201-license-writer: end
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
  -- doc201-license-proof: begin
  -- Explicit evidence (R2-B1 / R2-B2): the record (scan + stamp) and employees.license_generation / license_expiry_date are final here.
  IF v_is_lesc AND v_file_path IS NOT NULL THEN
    PERFORM public.doc201_record_license_scan_proof((SELECT r.id FROM public.employee_document_records r
                                                      WHERE r.employee_id = v_employee_id AND r.document_type_id = v_document_type_id),
                                                     'apply_renewal', true);
  END IF;
  -- doc201-license-proof: end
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
  -- doc201-license-writer: begin
  v_prev_writer text;
  -- doc201-license-writer: end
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
  -- doc201-license-writer: begin
  -- Label the next statement for employees_record_license_change; restored right after. No RETURN, EXIT or handler in between: an
  -- error aborts the statement and the (sub)transaction, which rolls the label back with it.
  v_prev_writer := current_setting('doc201.license_writer', true);
  PERFORM set_config('doc201.license_writer', 'manual_license_write', true);
  -- doc201-license-writer: end
  UPDATE public.employees SET license_expiry_date = v_new WHERE id = v_employee_id;
  -- doc201-license-writer: begin
  PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
  -- doc201-license-writer: end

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


-- ---- A6: the weekly off-screen licence change digest (notification_registry seed) ---------------------------------------------------------
-- Modelled on doc201.overdue_promises_digest (20261109150000): an admin-registry notice, in-app + email, optional, routed through the registry.
-- Sent by the weekly doc201 cron run, only when the count for the last completed PHT week is above zero. Idempotent.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'doc201.license_offscreen_digest', 'Licence changes made without the 201 screens (weekly)',
   'Monday 08:00 (PHT): how many Security License expiry dates were changed last week by something other than the 201 screens and the import (for example a direct edit), with the latest few: guard, old and new date. Sent with the weekly 201 backlog run, and only when there was at least one.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
   true, '2026-11-15')
ON CONFLICT (source, key) DO NOTHING;
