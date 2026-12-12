-- 201 licence versions ledger (#1833): which licence expiry date each employees.license_generation token stood for.
--
-- WHAT. public.doc201_license_versions, an insert-only ledger (employee_id, license_generation) -> license_expiry_date, written by the
-- database: an AFTER INSERT OR UPDATE OF license_expiry_date, license_generation trigger on public.employees records every token that
-- was minted (by trg_employees_license_generation, or set explicitly by a writer such as doc201_apply_renewal) together with the date
-- it stood for. A token seen twice with two different dates is flagged conflicted = true (the token then proves nothing). Only
-- `conflicted` false -> true can ever change on a row (trg_license_versions_immutable). Backfill: one row per employee whose current
-- licence has a token ('backfill').
--
-- WHY. employee_document_records.file_license_generation (the Security License scan's stamp) is an opaque uuid; nothing records which
-- date it meant. employee_document_events cannot answer it: it is not complete (a direct admin update writes no event; import events are
-- stamped at transaction start). The ledger lets a scan's stamp be mapped to the exact licence expiry it was for.
--
-- WHAT IT CANNOT KNOW. The backfill is sound only for the CURRENT token (it stands for the current date). A token that was replaced
-- before this migration ran is unknown and stays unproven: it has no row, and a reader must treat "no row" as "date not provable".
-- Clearing the licence (token -> NULL) records nothing. employee_id has an FK ON DELETE CASCADE: the ledger describes a live employee's
-- licence and goes with the employee (unlike the receipts / scan-history archives, nothing here has to outlive the employee).
--
-- ALSO IN THIS FILE (below the ledger): public.doc201_license_scan_proofs, the explicit proof that a Security License scan was filed for a
-- licence expiry, written by the three validated writers (redefined here) and read by lib/doc201/renewal-scan.ts. See its own header.
--
-- Indexing: UNIQUE (employee_id, license_generation) already serves every lookup by employee_id (leading column) and the cascade, so no
-- separate (employee_id) index is created.
--
-- DEPLOY. Apply on the owner's explicit go, dry run first (begin; ...; rollback;). The deployed app ignores the table, so migration-first
-- is safe. CREATE TRIGGER takes a SHARE ROW EXCLUSIVE lock on employees for the length of the (small, one-row-per-licence) backfill.
-- Verify the EFFECT afterwards: the table, the trigger (pg_trigger), RLS + the one SELECT policy, relacl, and that
-- count(*) = count(employees with license_generation) for source = 'backfill'.
-- BACKOUT: DROP TRIGGER trg_employees_license_versions ON public.employees; DROP TABLE public.doc201_license_versions;
-- DROP FUNCTION public.employees_record_license_version(); DROP FUNCTION public.doc201_license_versions_guard_update().
-- (The ledger is derived data; nothing else depends on it until a reader ships.)

CREATE TABLE public.doc201_license_versions (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id         uuid        NOT NULL REFERENCES public.employees (id) ON DELETE CASCADE,
  license_generation  uuid        NOT NULL,
  license_expiry_date date        NULL,
  conflicted          boolean     NOT NULL DEFAULT false,
  source              text        NOT NULL,
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doc201_lv_source_chk CHECK (source IN ('backfill', 'write')),
  CONSTRAINT doc201_lv_employee_generation_key UNIQUE (employee_id, license_generation)
);

COMMENT ON TABLE public.doc201_license_versions IS
  'Insert-only ledger mapping an employees.license_generation token to the licence expiry date it stood for. Written by trg_employees_license_versions (SECURITY DEFINER) and the one-off backfill; only conflicted false -> true ever changes. Cascades with the employee. Readable like employee_document_records (edr_read).';
COMMENT ON COLUMN public.doc201_license_versions.employee_id IS 'The employee whose licence this token belongs to (FK, ON DELETE CASCADE).';
COMMENT ON COLUMN public.doc201_license_versions.license_generation IS 'The employees.license_generation token (also employee_document_records.file_license_generation on the Security License record).';
COMMENT ON COLUMN public.doc201_license_versions.license_expiry_date IS 'The employees.license_expiry_date the token stood for when it was first recorded. NULL is possible for an explicit token written with no date.';
COMMENT ON COLUMN public.doc201_license_versions.conflicted IS 'true = the same token was seen with two different dates, so the token proves nothing about the date. Only ever flips false -> true.';
COMMENT ON COLUMN public.doc201_license_versions.source IS 'backfill = the token current when this migration ran (stands for the current date); write = recorded by the employees trigger.';
COMMENT ON COLUMN public.doc201_license_versions.recorded_at IS 'When the ledger row was first written.';

ALTER TABLE public.doc201_license_versions ENABLE ROW LEVEL SECURITY;

-- Same audience as doc201_scan_history / the receipts ledger (edr_read): an active admin-tier user, an active supervisor, or the guard
-- themself (user_id / linked_user_ids).
CREATE POLICY "doc201_license_versions_read" ON public.doc201_license_versions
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
      WHERE e.id = doc201_license_versions.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
    )
  );

REVOKE ALL ON public.doc201_license_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.doc201_license_versions TO authenticated;
GRANT ALL ON public.doc201_license_versions TO service_role;
-- The identity sequence (public.doc201_license_versions_id_seq) is granted to nobody: GENERATED ALWAYS inserts need no sequence privilege.

-- Insert-only: the ONLY change a row ever takes is conflicted false -> true (true stays true; true -> false is refused).
CREATE OR REPLACE FUNCTION public.doc201_license_versions_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (NEW.id, NEW.employee_id, NEW.license_generation, NEW.license_expiry_date, NEW.source, NEW.recorded_at)
     IS DISTINCT FROM
     (OLD.id, OLD.employee_id, OLD.license_generation, OLD.license_expiry_date, OLD.source, OLD.recorded_at) THEN
    RAISE EXCEPTION 'doc201_license_versions is insert-only: only conflicted can change';
  END IF;
  IF OLD.conflicted AND NOT NEW.conflicted THEN
    RAISE EXCEPTION 'doc201_license_versions.conflicted only moves from false to true';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.doc201_license_versions_guard_update() IS
  'BEFORE UPDATE on doc201_license_versions (20261114100000): the table is insert-only apart from conflicted, which only moves false -> true. Writes nothing (SECURITY INVOKER is fine).';
REVOKE ALL ON FUNCTION public.doc201_license_versions_guard_update() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_license_versions_immutable
  BEFORE UPDATE ON public.doc201_license_versions
  FOR EACH ROW EXECUTE FUNCTION public.doc201_license_versions_guard_update();

-- The recorder. AFTER trigger, so NEW already carries the token trg_employees_license_generation (BEFORE) minted or the writer set.
-- SECURITY DEFINER because sessions that edit employees hold no write grant on the ledger; the owner bypasses its RLS.
CREATE OR REPLACE FUNCTION public.employees_record_license_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.license_generation IS NULL THEN
    RETURN NULL;   -- no licence token (cleared, or never set): nothing to remember
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.license_generation IS NOT DISTINCT FROM OLD.license_generation
     AND NEW.license_expiry_date IS NOT DISTINCT FROM OLD.license_expiry_date THEN
    RETURN NULL;   -- the column list fired on an assignment that changed nothing
  END IF;

  INSERT INTO public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source)
  VALUES (NEW.id, NEW.license_generation, NEW.license_expiry_date, 'write')
  ON CONFLICT (employee_id, license_generation) DO UPDATE
    SET conflicted = true
    WHERE doc201_license_versions.license_expiry_date IS DISTINCT FROM EXCLUDED.license_expiry_date;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.employees_record_license_version() IS
  'AFTER INSERT OR UPDATE OF license_expiry_date, license_generation on employees (20261114100000). Records (employee, license_generation) -> license_expiry_date in doc201_license_versions when the token or the date changed and a token exists; a token re-seen with a different date is flagged conflicted.';
REVOKE ALL ON FUNCTION public.employees_record_license_version() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_employees_license_versions
  AFTER INSERT OR UPDATE OF license_expiry_date, license_generation
  ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_record_license_version();

-- Backfill: the current token stands for the current date. Older tokens are unknown and stay unproven. Not prod-keyed; a no-op on an empty
-- stack (lint:replay). Re-runnable.
INSERT INTO public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source)
SELECT e.id, e.license_generation, e.license_expiry_date, 'backfill'
  FROM public.employees e
 WHERE e.license_generation IS NOT NULL
ON CONFLICT (employee_id, license_generation) DO NOTHING;

-- =====================================================================================================================================
-- Licence scan PROOFS (R2-B1 / R2-B2): explicit evidence, written only by the validated writers.
--
-- WHY. Deciding which archived Security License scan belongs to which renewal from the document audit diff + the ledger's recorded_at was
-- INFERENCE, and it failed twice. (R2-B1) recorded_at and the audit's changed_at are both transaction-start now(), so a scan stamped with a
-- not-yet-assigned token and the token assigned later in the SAME transaction looked proven; a strict '<' would break the legitimate path
-- (doc201_apply_renewal and doc201_manual_record_write write the record with the token, then set employees, in one transaction).
-- (R2-B2) a "kept stamp" (old_row and new_row share token + expiry) is also what the plain attach path produces (a file_path change keeps the
-- old stamp: edr_stamp_generation, doc201_manual_record_write for an employee without a token), so a scan attached after the licence moved on
-- was "proven" by its predecessor. The fix is to stop inferring: the three validated writers (doc201_apply_renewal,
-- doc201_manual_record_write, doc201_license_scan_only_write) call doc201_record_license_scan_proof() once the record and the employee's licence
-- are final, and the reader trusts ONLY these rows. A direct UPDATE of file_path (the attach path), a raw "stamp with token T, then set the
-- employee to T" sequence and an import write nothing here, so such a scan stays unproven (never offered).
--
-- WHAT. public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer): "at the time the
-- writer finished, this record held this file, stamped with the employee's then-current licence token, and the record's expiry equalled the
-- employee's licence expiry". Unique per (record_id, file_path, license_generation). Insert-only (trg_license_scan_proofs_immutable refuses
-- every UPDATE and DELETE, the owner included). No session write grant. Same read audience as doc201_scan_history.
-- NO FK on record_id / employee_id, like doc201_scan_history: the proof of an archived scan must outlive the record's deletion and the archive
-- outlives the employee, so a cascade would erase the evidence the reader needs for history. (The ledger above, by contrast, cascades.)
-- Indexing: UNIQUE (record_id, file_path, license_generation) serves every lookup by record_id (leading column); the reader reads by employee_id,
-- hence the second index.
--
-- NO BACKFILL (owner decision 2026-11-12; R4-B1, R4-B2, R4-F1). Proofs are written ONLY by the three validated writers, from the moment this
-- migration is live. This migration inserts ZERO rows into doc201_license_scan_proofs. Every Security License scan uploaded before deploy is
-- deliberately UNPROVEN and is never offered as archived history. That is no regression: before this feature, Security License archived
-- history was never offered at all.
--
-- WHY INFERENCE WAS REJECTED. A one-time backfill had to guess, from the audit trail, which stored files were stamped with the licence
-- token while it applied. Every version was wrong in one direction or the other: stamp equality alone proves nothing (the plain attach path
-- keeps an old stamp, R2-B2/R3-B1); requiring the writing audit row to CHANGE the stamp drops legitimate same-token replacements that the
-- scan-only and manual writers restamp (R4-B2); and accepting any written stamp turns a stamp written before the employee held the token into
-- permanent proof (R4-B1). The audit rows cannot tell a legitimate same-transaction stamp-then-assign (doc201_apply_renewal's own order) from a
-- raw one, so no predicate over the history separates the cases. Leaving legacy scans unproven fails closed and costs nothing that worked before.
--
-- LAGGING RECORD (R3-F1). The licence can move on employees alone (the import, doc201_manual_license_write), leaving the record's expiry_date
-- behind. doc201_license_scan_only_write compares the token under the employee lock, so for it the proof is recorded against the EMPLOYEE's
-- licence expiry without requiring the record's expiry to match (p_match_record_expiry = false); token equality is still required. The
-- manual writer (unlocked token read) and doc201_apply_renewal keep the record-expiry equality.
--
-- PRIVILEGES (R3-F3). service_role holds SELECT only (the reader): the writers and the helper run as the owner, nothing writes this table as
-- service_role. TRUNCATE is refused by a statement trigger as well as UPDATE / DELETE by the row trigger.
--
-- DEPLOY. Same migration as the ledger (not yet applied to production). The deployed app ignores the table. BACKOUT: restore the three writer
-- bodies of 20261109150100_doc201_copy_writers.sql (CREATE OR REPLACE), then DROP FUNCTION public.doc201_record_license_scan_proof(uuid, text, boolean);
-- DROP TABLE public.doc201_license_scan_proofs; DROP FUNCTION public.doc201_license_scan_proofs_guard();
-- =====================================================================================================================================

CREATE TABLE public.doc201_license_scan_proofs (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_id           uuid        NOT NULL,
  employee_id         uuid        NOT NULL,
  file_path           text        NOT NULL,
  license_generation  uuid        NOT NULL,
  license_expiry      date        NOT NULL,
  writer              text        NOT NULL,
  recorded_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT doc201_lsp_writer_chk CHECK (writer IN ('apply_renewal', 'manual_record_write', 'license_scan_only_write')),
  CONSTRAINT doc201_lsp_file_path_chk CHECK (file_path <> '')
);

CREATE UNIQUE INDEX doc201_lsp_record_file_gen_key ON public.doc201_license_scan_proofs (record_id, file_path, license_generation);
CREATE INDEX doc201_lsp_employee_idx ON public.doc201_license_scan_proofs (employee_id);

COMMENT ON TABLE public.doc201_license_scan_proofs IS
  'Explicit proof that a Security License scan was filed for a licence expiry: written ONLY by doc201_apply_renewal, doc201_manual_record_write and doc201_license_scan_only_write (via doc201_record_license_scan_proof) when the record''s stamp equals the employee''s licence token at the end of the write (and, except for the scan-only writer, the record''s expiry equals the licence expiry). There is no backfill: scans filed before deploy stay unproven. Insert-only; no FK (outlives the record and the employee like doc201_scan_history). Readable like employee_document_records (edr_read). The renewal-scan reader trusts these rows and nothing inferred.';
COMMENT ON COLUMN public.doc201_license_scan_proofs.record_id IS 'The employee_document_records row (Security License) that held the file. No FK: the proof outlives a deleted record, as its archived scan does.';
COMMENT ON COLUMN public.doc201_license_scan_proofs.file_path IS 'The scan object path the writer left on the record.';
COMMENT ON COLUMN public.doc201_license_scan_proofs.license_generation IS 'The employees.license_generation token the record''s file_license_generation equalled when the proof was written.';
COMMENT ON COLUMN public.doc201_license_scan_proofs.license_expiry IS 'The licence expiry (employees.license_expiry_date at the end of the write) the scan was filed for. Equal to the record''s expiry_date except for a scan-only upload on a record whose expiry lags the licence.';
COMMENT ON COLUMN public.doc201_license_scan_proofs.writer IS 'Which validated writer vouched for it (apply_renewal, manual_record_write, license_scan_only_write).';
COMMENT ON COLUMN public.doc201_license_scan_proofs.recorded_at IS 'clock_timestamp() when the proof was written (informational: nothing compares it).';

ALTER TABLE public.doc201_license_scan_proofs ENABLE ROW LEVEL SECURITY;

-- Same audience as doc201_scan_history (doc201_scan_history_read): an active admin-tier user, an active supervisor, or the guard themself.
CREATE POLICY "doc201_license_scan_proofs_read" ON public.doc201_license_scan_proofs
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
      WHERE e.id = doc201_license_scan_proofs.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
    )
  );

-- service_role is revoked too: the schema default privileges would otherwise leave it ALL (R3-F3).
REVOKE ALL ON public.doc201_license_scan_proofs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc201_license_scan_proofs TO authenticated;
-- SELECT only (R3-F3): the reader uses the admin client; the writers and the helper run as the owner, so nothing writes this table as service_role.
GRANT SELECT ON public.doc201_license_scan_proofs TO service_role;
-- The identity sequence (public.doc201_license_scan_proofs_id_seq) is granted to no session role: GENERATED ALWAYS inserts need no sequence privilege.

-- Insert-only: no UPDATE, no DELETE and no TRUNCATE, whoever runs it (there is no FK cascade to allow for).
CREATE OR REPLACE FUNCTION public.doc201_license_scan_proofs_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'doc201_license_scan_proofs is insert-only';
END;
$$;

COMMENT ON FUNCTION public.doc201_license_scan_proofs_guard() IS
  'BEFORE UPDATE OR DELETE (row) and BEFORE TRUNCATE (statement) on doc201_license_scan_proofs (20261114100000): the table is insert-only. Writes nothing (SECURITY INVOKER is fine).';
REVOKE ALL ON FUNCTION public.doc201_license_scan_proofs_guard() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_license_scan_proofs_immutable
  BEFORE UPDATE OR DELETE ON public.doc201_license_scan_proofs
  FOR EACH ROW EXECUTE FUNCTION public.doc201_license_scan_proofs_guard();

-- A row trigger does not see TRUNCATE; this statement trigger closes it (R3-F3).
CREATE TRIGGER trg_license_scan_proofs_no_truncate
  BEFORE TRUNCATE ON public.doc201_license_scan_proofs
  FOR EACH STATEMENT EXECUTE FUNCTION public.doc201_license_scan_proofs_guard();

-- The recorder, called ONLY by the three validated writers (below) once the record and the employee's licence are final. It writes a proof
-- only when, right now, the record is a Security License record with a file and its licence stamp equals the employee's token; the proof names
-- the EMPLOYEE's licence expiry. p_match_record_expiry = true (manual writer, apply_renewal) also requires the record's expiry to equal it;
-- false (the scan-only writer, whose token comparison ran under the employee lock, R3-F1) does not, so a record whose expiry lags a licence
-- that moved on employees alone still gets its validated upload proven. Otherwise it does nothing. Idempotent per (record, file, token).
-- SECURITY DEFINER because the table has no session write grant; callable by nobody (the definer writers call it as the owner).
CREATE OR REPLACE FUNCTION public.doc201_record_license_scan_proof(p_record_id uuid, p_writer text, p_match_record_expiry boolean)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer)
  SELECT r.id, r.employee_id, r.file_path, e.license_generation, e.license_expiry_date, p_writer
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id AND dt.key = 'security_license'
    JOIN public.employees e ON e.id = r.employee_id
   WHERE r.id = p_record_id
     AND r.file_path IS NOT NULL AND r.file_path <> ''
     AND r.file_license_generation IS NOT NULL
     AND r.file_license_generation = e.license_generation
     AND e.license_expiry_date IS NOT NULL
     AND (NOT p_match_record_expiry OR r.expiry_date = e.license_expiry_date)
  ON CONFLICT (record_id, file_path, license_generation) DO NOTHING;
END;
$$;

COMMENT ON FUNCTION public.doc201_record_license_scan_proof(uuid, text, boolean) IS
  'Internal (20261114100000): records a doc201_license_scan_proofs row (against the employee''s licence expiry) for a Security License record when its file is stamped with the employee''s current licence token and, when p_match_record_expiry, its expiry equals the employee''s licence expiry; otherwise a no-op. Called only by doc201_apply_renewal, doc201_manual_record_write and doc201_license_scan_only_write at the end of their transaction body. EXECUTE granted to nobody.';
REVOKE ALL ON FUNCTION public.doc201_record_license_scan_proof(uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- ---- the three validated writers: the merged bodies of 20261109150100 + ONE marked proof call each ----------------------------------
-- Each CREATE OR REPLACE below is the body of 20261109150100_doc201_copy_writers.sql byte for byte (SET clauses, SECURITY DEFINER, COMMENT,
-- REVOKE / GRANT carried) plus one block marked "-- doc201-license-proof: begin" ... "-- doc201-license-proof: end"; removing the block
-- restores the previous body (__tests__/lib/doc201/license-proof-writers-parity.test.ts proves it).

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
  -- doc201-license-proof: begin
  -- Explicit evidence (R2-B1 / R2-B2): this call wrote a scan on a Security License record (v_lgen is set only then, and only when the
  -- employee holds a token); the record and the employee's licence are final here, so the helper records the proof only when they agree.
  IF v_has_a AND v_lgen IS NOT NULL THEN
    PERFORM public.doc201_record_license_scan_proof(v_a_id, 'manual_record_write', true);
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
  -- doc201-license-proof: begin
  -- Explicit evidence (R2-B1 / R2-B2): the scan and its stamp are final, the employee row is held FOR SHARE and its token equals the one the
  -- scan was stamped with. false = the proof names the employee's licence expiry even when the record's expiry lags it (R3-F1).
  PERFORM public.doc201_record_license_scan_proof(p_record_id, 'license_scan_only_write', false);
  -- doc201-license-proof: end
  RETURN jsonb_build_object('status', 'ok', 'id', p_record_id);
END;
$$;

COMMENT ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) IS
  'Scan-only update of an existing Security License record (20261109150100, R1-B2): locks the record, then the employee row, compares employees.license_generation with p_expected_generation (NULL = no licence) and, only when equal, replaces the four file columns and stamps file_license_generation. A moved token or a missing record writes nothing and returns {status: stale}. Service role only; authorization stays in the app.';
REVOKE ALL ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_license_scan_only_write(uuid, uuid, uuid, uuid, text, text, int, text, uuid) TO service_role;
