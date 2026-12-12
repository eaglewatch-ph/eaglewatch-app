-- 201 hard copy / soft copy: schema for the document-version identity, the receipts ledger, scan history, promises and the
-- notification outbox. Plan: docs/superpowers/plans/2026-11-06-doc201-hard-soft-copy.md (rev 9). ONE file for the whole feature; each
-- task of the build adds its own section below, under a header comment of the form "-- §N <name>".
--
-- §1 generation ---------------------------------------------------------------------------------------------------------------
-- WHY. "Is this scan / this paper copy of the CURRENT document?" needs an identity for a document version that an expiry date cannot
-- give (delete + recreate, a re-type, a repeated or NULL expiry). Rev 3/4: a uuid token minted whenever the version moves.
--
-- THE CHANGE (section 1 only).
--   employee_document_records.generation uuid NOT NULL DEFAULT gen_random_uuid()  -- the version token
--   employee_document_records.file_generation uuid NULL         -- the generation the stored scan is for (= generation: current scan;
--                                                                  a different uuid: "old scan", proven; NULL: no scan / unverified)
--   employee_document_records.file_license_generation uuid NULL -- Security License record only: the employees.license_generation the
--                                                                  scan is for (written by the writers, which CAS it; see below)
--   employees.license_generation uuid NULL                      -- the licence version token (the licence lives on employees)
--   BEFORE INSERT OR UPDATE OF expiry_date, document_type_id, issue_date, file_path, generation, file_generation ON records
--     (trg_edr_generation): an explicit change of generation is honoured; else a change of expiry_date or document_type_id mints; an
--     undated type (document_types.requires_expiry = false) also mints on issue_date. File rule: when file_path or file_generation
--     changes in the statement, file_generation survives only if it equals the FINAL generation, else NULL; file_path NULL clears
--     file_generation and file_license_generation. When neither changes, file_generation is left alone, so a version move that keeps the
--     same file reads "old scan" (file_generation <> generation), never a false tick. A fresh INSERT always has a fresh generation.
--   BEFORE INSERT OR UPDATE OF license_expiry_date, license_generation ON employees (trg_employees_license_generation): an explicit
--     change is honoured, else a change of license_expiry_date mints (NULL -> value mints; value -> NULL sets NULL). INSERT: a licence
--     gets a token, no licence gets NULL (so a new guard never carries a licence without one).
--   The employees column is readable by sessions exactly like license_expiry_date (column-level SELECT grant); writes need nothing new.
--   Backfill (public.doc201_backfill_copy_generations(), owner-only, idempotent, re-runnable): generation for every record, license_generation
--   for every non-NULL licence (zero NULLs where a licence exists is asserted), and the file tri-state from employee_document_records_audit:
--   the LAST file event (an INSERT snapshot with a file, or an UPDATE whose changed_fields include file_path) names the version the file
--   was stored under. Matches the row now -> file_generation = generation ("current"); proven older (a different expiry / type, issue date
--   for undated types) -> a fresh uuid <> generation ("old scan"); no evidence (no file event, or the last one is not the current path) ->
--   NULL ("unverified", never asserted current). Tied last timestamps agree or the record stays unverified. The Security License record's
--   file_license_generation is judged the same way against employees.license_expiry_date. Counts are emitted with RAISE NOTICE.
--   It runs with trg_edr_audit (and trg_edr_generation, when present) disabled and re-enabled in the same transaction: the backfill
--   writes no audit rows and changes no file_path, and the BEFORE trigger is created AFTER the backfill so it cannot rewrite the stamps.
--   Not prod-keyed: no ids, nothing to do on an empty stack beyond the DDL (lint:replay).
--
-- DEPLOY. Migration first; the deployed app ignores the new columns, never writes them, and its writes keep working (an old caller
-- that writes a file without a stamp leaves file_generation NULL = "unverified"). Production only on the owner's explicit go; apply via
-- apply_migration (never db push), then verify the EFFECT: the four columns, both triggers (pg_trigger), the backfill counts, zero NULL
-- license_generation where license_expiry_date is set, md5(prosrc) of the functions. The first statement block takes ACCESS EXCLUSIVE
-- on employee_document_records for the length of the backfill (~tens of thousands of rows): run it off-peak.
-- BACKOUT: DROP TRIGGER trg_edr_generation / trg_employees_license_generation, then DROP the four columns (and the functions); nothing else
-- depends on them until later sections ship.

-- ---------------------------------------------------------------------------
-- trigger functions (created before the columns exist: plpgsql bodies are not name-resolved at CREATE)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edr_stamp_generation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_undated boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A new row is a new version: the column default supplies a fresh uuid (a writer may pass its own).
    NEW.generation := COALESCE(NEW.generation, gen_random_uuid());
    IF NEW.file_path IS NULL THEN
      NEW.file_generation := NULL;
      NEW.file_license_generation := NULL;
    ELSIF NEW.file_generation IS DISTINCT FROM NEW.generation THEN
      NEW.file_generation := NULL;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. 1. the version token.
  IF NEW.generation IS DISTINCT FROM OLD.generation THEN
    NULL;   -- an explicit mint by the writer (doc201_apply_renewal, the hand-edit RPC): honoured as given
  ELSIF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date
     OR NEW.document_type_id IS DISTINCT FROM OLD.document_type_id THEN
    NEW.generation := gen_random_uuid();
  ELSIF NEW.issue_date IS DISTINCT FROM OLD.issue_date THEN
    -- An undated document has no expiry to tell versions apart: its issue date is the version.
    SELECT NOT dt.requires_expiry INTO v_undated FROM public.document_types dt WHERE dt.id = NEW.document_type_id;
    IF COALESCE(v_undated, false) THEN
      NEW.generation := gen_random_uuid();
    END IF;
  END IF;

  -- 2. the scan stamp: only judged when the file or its stamp is written in this statement.
  IF NEW.file_path IS DISTINCT FROM OLD.file_path OR NEW.file_generation IS DISTINCT FROM OLD.file_generation THEN
    IF NEW.file_path IS NULL OR NEW.file_generation IS DISTINCT FROM NEW.generation THEN
      NEW.file_generation := NULL;
    END IF;
  END IF;
  IF NEW.file_path IS NULL THEN
    NEW.file_license_generation := NULL;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.edr_stamp_generation() IS
  'BEFORE INSERT OR UPDATE OF expiry_date, document_type_id, issue_date, file_path, generation, file_generation on employee_document_records '
  '(20261109150000, section 1 generation). Mints generation when expiry_date / document_type_id changes (issue_date too for undated '
  'types) unless the writer set generation itself; keeps file_generation only if it equals the final generation, and only judges it when '
  'file_path or file_generation changes in the statement; file_path NULL clears file_generation and file_license_generation.';

REVOKE ALL ON FUNCTION public.edr_stamp_generation() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.employees_stamp_license_generation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.license_generation := CASE WHEN NEW.license_expiry_date IS NULL THEN NULL
                                   ELSE COALESCE(NEW.license_generation, gen_random_uuid()) END;
    RETURN NEW;
  END IF;
  IF NEW.license_generation IS DISTINCT FROM OLD.license_generation THEN
    RETURN NEW;   -- an explicit mint by the writer: honoured as given
  END IF;
  IF NEW.license_expiry_date IS DISTINCT FROM OLD.license_expiry_date THEN
    NEW.license_generation := CASE WHEN NEW.license_expiry_date IS NULL THEN NULL ELSE gen_random_uuid() END;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.employees_stamp_license_generation() IS
  'BEFORE INSERT OR UPDATE OF license_expiry_date, license_generation on employees (20261109150000, section 1 generation). The licence version '
  'token: an explicit change is honoured; otherwise a changed license_expiry_date mints (NULL -> value mints, value -> NULL sets NULL).';

REVOKE ALL ON FUNCTION public.employees_stamp_license_generation() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- the backfill, as a function so the same code is what the tests exercise (owner only: no EXECUTE for any role)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_backfill_copy_generations()
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_gen_trigger boolean := EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.employee_document_records'::regclass AND tgname = 'trg_edr_generation' AND NOT tgisinternal);
  v_gen_rows    int;
  v_lic_rows    int;
  v_counts      jsonb;
BEGIN
  -- The audit trigger would write one audit row per backfilled record; the generation trigger would rewrite the stamps.
  ALTER TABLE public.employee_document_records DISABLE TRIGGER trg_edr_audit;
  IF v_gen_trigger THEN
    ALTER TABLE public.employee_document_records DISABLE TRIGGER trg_edr_generation;
  END IF;

  -- 1. the version token of every record
  UPDATE public.employee_document_records SET generation = gen_random_uuid() WHERE generation IS NULL;
  GET DIAGNOSTICS v_gen_rows = ROW_COUNT;

  -- 2. the licence token of every guard that has a licence (only license_generation is in the SET list: no other employees trigger fires)
  UPDATE public.employees SET license_generation = gen_random_uuid() WHERE license_expiry_date IS NOT NULL AND license_generation IS NULL;
  GET DIAGNOSTICS v_lic_rows = ROW_COUNT;

  -- 3. the last file event of every record that has a file, tied timestamps kept together
  CREATE TEMP TABLE _doc201_file_ev ON COMMIT DROP AS
  WITH ev AS (
    SELECT a.document_record_id AS rid, a.changed_at, a.new_row AS s
      FROM public.employee_document_records_audit a
     WHERE (a.op = 'insert' AND a.new_row ->> 'file_path' IS NOT NULL)
        OR (a.op = 'update' AND a.changed_fields @> ARRAY['file_path']::text[])
  )
  SELECT e.rid,
         e.s ->> 'file_path'                    AS s_path,
         (e.s ->> 'document_type_id')::uuid     AS s_type,
         (e.s ->> 'expiry_date')::date          AS s_expiry,
         (e.s ->> 'issue_date')::date           AS s_issue
    FROM ev e
   WHERE e.changed_at = (SELECT max(x.changed_at) FROM ev x WHERE x.rid = e.rid);

  -- 4. record scans: the last file event's version against the row now
  UPDATE public.employee_document_records r
     SET file_generation = v.stamp
    FROM (
      SELECT r2.id,
             CASE WHEN bool_and(t.verdict = 'current') THEN r2.generation
                  WHEN bool_and(t.verdict = 'old') THEN gen_random_uuid()
             END AS stamp
        FROM public.employee_document_records r2
        JOIN public.document_types dt ON dt.id = r2.document_type_id
        JOIN _doc201_file_ev e ON e.rid = r2.id
        CROSS JOIN LATERAL (
          SELECT CASE
                   WHEN e.s_path IS DISTINCT FROM r2.file_path THEN 'unknown'
                   WHEN e.s_type IS DISTINCT FROM r2.document_type_id THEN 'old'
                   WHEN dt.requires_expiry THEN CASE WHEN e.s_expiry IS NOT DISTINCT FROM r2.expiry_date THEN 'current' ELSE 'old' END
                   ELSE CASE WHEN e.s_issue IS NOT DISTINCT FROM r2.issue_date THEN 'current' ELSE 'old' END
                 END AS verdict
        ) t
       WHERE r2.file_path IS NOT NULL
         AND r2.file_generation IS NULL
       GROUP BY r2.id, r2.generation
    ) v
   WHERE r.id = v.id AND v.stamp IS NOT NULL;

  -- 5. the Security License record's scan against the employee licence
  UPDATE public.employee_document_records r
     SET file_license_generation = v.stamp
    FROM (
      SELECT r2.id,
             CASE WHEN bool_and(t.verdict = 'current') THEN em.license_generation
                  WHEN bool_and(t.verdict = 'old') THEN gen_random_uuid()
             END AS stamp
        FROM public.employee_document_records r2
        JOIN public.document_types dt ON dt.id = r2.document_type_id AND dt.key = 'security_license'
        JOIN public.employees em ON em.id = r2.employee_id AND em.license_expiry_date IS NOT NULL AND em.license_generation IS NOT NULL
        JOIN _doc201_file_ev e ON e.rid = r2.id
        CROSS JOIN LATERAL (
          SELECT CASE
                   WHEN e.s_path IS DISTINCT FROM r2.file_path THEN 'unknown'
                   WHEN e.s_type IS DISTINCT FROM r2.document_type_id THEN 'unknown'
                   WHEN e.s_expiry IS NOT DISTINCT FROM em.license_expiry_date THEN 'current'
                   ELSE 'old'
                 END AS verdict
        ) t
       WHERE r2.file_path IS NOT NULL
         AND r2.file_license_generation IS NULL
       GROUP BY r2.id, em.license_generation
    ) v
   WHERE r.id = v.id AND v.stamp IS NOT NULL;

  DROP TABLE _doc201_file_ev;

  ALTER TABLE public.employee_document_records ENABLE TRIGGER trg_edr_audit;
  IF v_gen_trigger THEN
    ALTER TABLE public.employee_document_records ENABLE TRIGGER trg_edr_generation;
  END IF;

  SELECT jsonb_build_object(
           'generation_backfilled', v_gen_rows,
           'license_generation_backfilled', v_lic_rows,
           'licences_without_token', (SELECT count(*) FROM public.employees WHERE license_expiry_date IS NOT NULL AND license_generation IS NULL),
           'files', count(*) FILTER (WHERE r.file_path IS NOT NULL),
           'file_current', count(*) FILTER (WHERE r.file_path IS NOT NULL AND r.file_generation = r.generation),
           'file_old', count(*) FILTER (WHERE r.file_path IS NOT NULL AND r.file_generation IS NOT NULL AND r.file_generation <> r.generation),
           'file_unverified', count(*) FILTER (WHERE r.file_path IS NOT NULL AND r.file_generation IS NULL),
           'lesc_files', count(*) FILTER (WHERE r.file_path IS NOT NULL AND dt.key = 'security_license'),
           'lesc_current', count(*) FILTER (WHERE r.file_path IS NOT NULL AND dt.key = 'security_license'
                                              AND r.file_license_generation = em.license_generation),
           'lesc_old', count(*) FILTER (WHERE r.file_path IS NOT NULL AND dt.key = 'security_license'
                                          AND r.file_license_generation IS NOT NULL AND r.file_license_generation <> em.license_generation),
           'lesc_unverified', count(*) FILTER (WHERE r.file_path IS NOT NULL AND dt.key = 'security_license'
                                                 AND r.file_license_generation IS NULL))
    INTO v_counts
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    LEFT JOIN public.employees em ON em.id = r.employee_id;
  RETURN v_counts;
END;
$$;

COMMENT ON FUNCTION public.doc201_backfill_copy_generations() IS
  'One-off, re-runnable backfill of the section 1 generation columns (20261109150000). Owner only (no EXECUTE for any role). Returns the counts.';

REVOKE ALL ON FUNCTION public.doc201_backfill_copy_generations() FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- columns, backfill, constraints, triggers: ONE block, so lock_timeout (set INSIDE it; a top-level SET LOCAL is a no-op when a file is
-- applied statement by statement) covers the DDL and the audit/generation triggers are re-enabled in the same transaction.
-- ---------------------------------------------------------------------------
DO $gen$
DECLARE
  v_counts jsonb;
BEGIN
  SET LOCAL lock_timeout = '10s';

  ALTER TABLE public.employee_document_records
    ADD COLUMN IF NOT EXISTS generation uuid,
    ADD COLUMN IF NOT EXISTS file_generation uuid,
    ADD COLUMN IF NOT EXISTS file_license_generation uuid;
  ALTER TABLE public.employees
    ADD COLUMN IF NOT EXISTS license_generation uuid;

  -- Re-run safety: the BEFORE triggers go away for the backfill and come back after it.
  DROP TRIGGER IF EXISTS trg_edr_generation ON public.employee_document_records;
  DROP TRIGGER IF EXISTS trg_employees_license_generation ON public.employees;

  v_counts := public.doc201_backfill_copy_generations();

  IF (v_counts ->> 'licences_without_token')::int <> 0 THEN
    RAISE EXCEPTION 'doc201 generation backfill: % employee licence(s) still have no license_generation', v_counts ->> 'licences_without_token';
  END IF;

  -- NOT NULL + default only after the backfill (a volatile default on ADD COLUMN would rewrite the table before we can reason about it).
  ALTER TABLE public.employee_document_records ALTER COLUMN generation SET DEFAULT gen_random_uuid();
  ALTER TABLE public.employee_document_records ALTER COLUMN generation SET NOT NULL;

  CREATE TRIGGER trg_edr_generation
    BEFORE INSERT OR UPDATE OF expiry_date, document_type_id, issue_date, file_path, generation, file_generation
    ON public.employee_document_records
    FOR EACH ROW EXECUTE FUNCTION public.edr_stamp_generation();

  CREATE TRIGGER trg_employees_license_generation
    BEFORE INSERT OR UPDATE OF license_expiry_date, license_generation
    ON public.employees
    FOR EACH ROW EXECUTE FUNCTION public.employees_stamp_license_generation();

  RAISE NOTICE 'doc201 generation backfill: %', v_counts::text;
END;
$gen$;

COMMENT ON COLUMN public.employee_document_records.generation IS
  'The document version token (section 1 generation). Minted by trg_edr_generation / the renewal writer when expiry_date or document_type_id moves (issue_date too for undated types); a new row is a new version. Receipts and scans bind to it.';
COMMENT ON COLUMN public.employee_document_records.file_generation IS
  'The generation the stored scan is for. = generation: a current scan; a different uuid: a proven old scan; NULL: no scan, or unverified (never read as current).';
COMMENT ON COLUMN public.employee_document_records.file_license_generation IS
  'Security License record only: the employees.license_generation the stored scan is for (written by the writers, which compare-and-swap it).';
COMMENT ON COLUMN public.employees.license_generation IS
  'The Security License version token. Minted when license_expiry_date changes (NULL -> value mints, value -> NULL sets NULL) or by a writer that sets it explicitly.';

-- A session reads the token exactly like the licence date next to it (employees SELECT is column-level).
GRANT SELECT (license_generation) ON public.employees TO authenticated;

-- §2 hard-copy ledger --------------------------------------------------------------------------------------------------------
-- doc201_hard_copy_receipts: the insert-only ledger of paper-copy facts. FINAL shape: later sections (promises, collected marks, carry)
-- only write rows. A receipt certifies one document VERSION: "received" is DERIVED as "the latest received/cleared row of the key (by id)
-- is a 'received' bound to the CURRENT generation" (functions in 20261109150100 §2), so every path that moves the version makes it stale.
--   * employee_id carries NO FK (R9-2): the employee delete must never be blocked and the ledger outlives it, like
--     employee_document_records_audit. Indexed. for_record_id: no FK either (HR record deletes keep working), indexed.
--   * doc_key: the catalog key (document_types.key) of document_type_id, or 'lesc' with document_type_id NULL (the licence lives on
--     employees). The pairing is a CHECK; that the key IS the catalog key of the id is the writer's job. 'security_license' is never a
--     ledger key (the licence is 'lesc').
--   * ONE binding (R8-1): for_generation (the current version) XOR for_submission_id (a pending renewal).
--   * action received | promised | cleared. cleared.clears_id = the row it undoes. Promise columns are NULL unless action = 'promised'
--     (the promise_kind 'collected' is the supervisor's "original collected" mark); the window is relative to made_at, never now() (R6-1);
--     exactly the promiser column matching the role is set (R6-5). carried_from_id: a carry row (UNIQUE, idempotent); a carry of a promise
--     keeps promise_id, so the promise uniqueness covers uncarried rows only.
--   * SELECT policy = exactly edr_read's predicate (20260827090100, restated by 20261013090000 with the admin tier): an active admin tier
--     user OR an active supervisor OR the guard themself (user_id / linked_user_ids, the same asymmetric is_active_user as edr_read).
--     No write policies, no write grants: only the service role (the writers) inserts. The identity sequence is granted to nobody.
CREATE TABLE public.doc201_hard_copy_receipts (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id          uuid        NOT NULL,
  document_type_id     uuid        NULL,
  doc_key              text        NOT NULL,
  for_record_id        uuid        NULL,
  for_generation       uuid        NULL,
  for_submission_id    uuid        NULL,
  action               text        NOT NULL,
  clears_id            bigint      NULL REFERENCES public.doc201_hard_copy_receipts (id),
  received_on          date        NULL,
  note                 text        NULL,
  promise_id           uuid        NULL,
  promise_kind         text        NULL,
  promised_by          date        NULL,
  made_at              timestamptz NULL,
  collected_on         date        NULL,
  promiser_role        text        NULL,
  promiser_employee_id uuid        NULL,
  promiser_user_id     uuid        NULL,
  version_check        text        NULL,
  carried_from_id      bigint      NULL REFERENCES public.doc201_hard_copy_receipts (id),
  recorded_by          uuid        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doc201_hcr_carried_from_key UNIQUE (carried_from_id),
  CONSTRAINT doc201_hcr_action_chk CHECK (action IN ('received', 'promised', 'cleared')),
  CONSTRAINT doc201_hcr_key_chk CHECK (doc_key <> '' AND doc_key = btrim(doc_key) AND doc_key <> 'security_license'),
  CONSTRAINT doc201_hcr_key_pairing_chk CHECK ((doc_key = 'lesc') = (document_type_id IS NULL)),
  CONSTRAINT doc201_hcr_one_binding_chk CHECK ((for_generation IS NULL) <> (for_submission_id IS NULL)),
  CONSTRAINT doc201_hcr_clears_chk CHECK ((action = 'cleared') = (clears_id IS NOT NULL)),
  CONSTRAINT doc201_hcr_received_on_chk CHECK ((action = 'received') = (received_on IS NOT NULL)),
  CONSTRAINT doc201_hcr_note_chk CHECK (note IS NULL OR char_length(note) <= 200),
  CONSTRAINT doc201_hcr_promise_kind_chk CHECK (promise_kind IS NULL OR promise_kind IN ('will_submit', 'collected')),
  CONSTRAINT doc201_hcr_promiser_role_chk CHECK (promiser_role IS NULL OR promiser_role IN ('guard', 'supervisor', 'hr')),
  CONSTRAINT doc201_hcr_version_check_chk CHECK (version_check IS NULL OR version_check = 'mismatch'),
  -- Promise columns: all NULL unless action = 'promised'; a promise carries the whole set (collected_on iff kind = 'collected').
  CONSTRAINT doc201_hcr_promise_cols_chk CHECK (
    CASE WHEN action = 'promised'
      THEN promise_id IS NOT NULL AND promise_kind IS NOT NULL AND promised_by IS NOT NULL AND made_at IS NOT NULL
           AND promiser_role IS NOT NULL
           AND ((promise_kind = 'collected') = (collected_on IS NOT NULL))
      ELSE num_nonnulls(promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id,
                        promiser_user_id, version_check) = 0
    END),
  -- R6-5: exactly the promiser column that matches the role.
  CONSTRAINT doc201_hcr_promiser_chk CHECK (
    action <> 'promised'
    OR (promiser_role = 'guard' AND promiser_employee_id IS NOT NULL AND promiser_user_id IS NULL)
    OR (promiser_role IN ('supervisor', 'hr') AND promiser_user_id IS NOT NULL AND promiser_employee_id IS NULL)),
  -- R6-1: 0 <= promised_by - PHT day of made_at <= 30, relative to made_at (an approval days later keeps the promise as made).
  CONSTRAINT doc201_hcr_promise_window_chk CHECK (
    action <> 'promised'
    OR (promised_by - (made_at AT TIME ZONE 'Asia/Manila')::date) BETWEEN 0 AND 30)
);

COMMENT ON TABLE public.doc201_hard_copy_receipts IS
  'Insert-only ledger of 201 paper-copy facts (received / promised / cleared), bound to a document generation or a pending renewal. No FK on employee_id or for_record_id (an employee or record delete is never blocked; the ledger survives). Readable like employee_document_records (edr_read); written only by the SECURITY DEFINER writers (service role).';
COMMENT ON COLUMN public.doc201_hard_copy_receipts.doc_key IS
  'document_types.key of document_type_id, or ''lesc'' (document_type_id NULL) for the Security License, which lives on employees. Never ''security_license''.';
COMMENT ON COLUMN public.doc201_hard_copy_receipts.for_generation IS
  'The document generation (employee_document_records.generation; LESC: employees.license_generation) this row is for. Exactly one of for_generation / for_submission_id is set.';

CREATE INDEX doc201_hcr_emp_key_idx ON public.doc201_hard_copy_receipts (employee_id, doc_key, id DESC);
CREATE INDEX doc201_hcr_record_idx ON public.doc201_hard_copy_receipts (for_record_id) WHERE for_record_id IS NOT NULL;
CREATE INDEX doc201_hcr_submission_idx ON public.doc201_hard_copy_receipts (for_submission_id) WHERE for_submission_id IS NOT NULL;
CREATE INDEX doc201_hcr_clears_idx ON public.doc201_hard_copy_receipts (clears_id) WHERE clears_id IS NOT NULL;
CREATE UNIQUE INDEX doc201_hcr_promise_uniq ON public.doc201_hard_copy_receipts (promise_id)
  WHERE action = 'promised' AND carried_from_id IS NULL;

ALTER TABLE public.doc201_hard_copy_receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "doc201_hard_copy_receipts_read" ON public.doc201_hard_copy_receipts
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
      WHERE e.id = doc201_hard_copy_receipts.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
    )
  );

REVOKE ALL ON public.doc201_hard_copy_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.doc201_hard_copy_receipts TO authenticated;
GRANT ALL ON public.doc201_hard_copy_receipts TO service_role;
-- The identity sequence (public.doc201_hard_copy_receipts_id_seq) is granted to nobody: GENERATED ALWAYS inserts need no sequence privilege.

-- §3 scan history -------------------------------------------------------------------------------------------------------------
-- doc201_scan_history: the insert-only archive of 201 scans that stopped being a record's current file (R7-1). Captured by the database,
-- not by each app path: a trigger on employee_document_records inserts the OLD file's metadata whenever file_path moves or the record
-- goes, so every writer (renewal approval, dialog save, attach, bulk attach, import, delete, the employee cascade) is covered. The
-- table OWNS the storage object from then on; the app stops deleting replaced objects (T6).
--   * employee_id and record_id carry NO FK (R9-2, like the receipts ledger and employee_document_records_audit): the AFTER DELETE
--     capture fires inside the employees -> records cascade and must not fail an RI check against the employee being deleted; an
--     employee delete is never blocked and the history survives it. Both indexed.
--   * Insert-only. The ONLY columns that ever change are the purge_* group, written by the service-role purge writers
--     (20261109150100 section 3); trg_scan_history_immutable refuses any other change and any backwards purge step (R9-11 b: no session
--     UPDATE grant either). purge_state NULL = kept; 'pending' = the purge was requested and the object delete may be in flight;
--     'purged' = the object is gone. CHECKs tie the purge columns together.
--   * SELECT policy = exactly the receipts ledger's (edr_read audience: an active admin tier user, an active supervisor, or the guard
--     themself via user_id / linked_user_ids). The APP gate (getScanHistoryUrl, T6) is the effective one for signing a URL.
--   * Refusal (R8-3): trg_edr_scan_history_refuse rejects any records INSERT/UPDATE that points file_path at an object whose history
--     row is purge pending/purged (defensive: upload keys are unique per upload, so a normal path never collides).
--   * Trigger order on employee_document_records: BEFORE triggers fire alphabetically, trg_edr_generation (section 1) first, then
--     trg_edr_scan_history_capture, then trg_edr_scan_history_refuse. The capture does not depend on that order: "the generation moved
--     in this statement" is judged from NEW.generation AND from the inputs that mint it (expiry_date / document_type_id / issue_date of
--     an undated type), so it reads the same whether or not the minting trigger has already run.
--   * uploaded_at = the record's last file write: the newest audit row that inserted a file or changed file_path (the record itself
--     has no upload timestamp), else the record's created_at.
--   * Backfill (doc201_backfill_scan_history, owner-only, re-runnable): runs after the audit trigger is back on and after the section 1
--     generation backfill (which writes no file_path), as plain INSERTs. Only real file transitions in employee_document_records_audit
--     count (an UPDATE that changed file_path away from a non-NULL path, or a DELETE of a record with a file), deduped by object path
--     (earliest transition), and a path is skipped when a record still points at it, a pending renewal submission points at it, its
--     object is not in storage.objects, or it is already archived. Not prod-keyed; a no-op on an empty stack (lint:replay).
-- DEPLOY. Migration first; old app code keeps deleting replaced objects after the trigger archived them, so such rows read "file no
-- longer available" and the daily sweep stamps them purged (reason 'missing'). Deploy the app right after the migration.
-- BACKOUT: DROP TRIGGER trg_edr_scan_history_capture / _delete / _refuse ON employee_document_records, then DROP TABLE doc201_scan_history
-- (the archive is derived data; the objects stay in storage).
CREATE TABLE public.doc201_scan_history (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id         uuid        NOT NULL,
  record_id           uuid        NULL,
  document_type_id    uuid        NULL,
  doc_key             text        NULL,
  file_generation     uuid        NULL,
  for_expiry          date        NULL,
  file_path           text        NOT NULL,
  file_name           text        NULL,
  file_size           bigint      NULL,
  mime_type           text        NULL,
  uploaded_at         timestamptz NULL,
  superseded_at       timestamptz NOT NULL DEFAULT now(),
  superseded_by       uuid        NULL,
  reason              text        NOT NULL,
  purge_state         text        NULL,
  purge_reason        text        NULL,
  purge_requested_at  timestamptz NULL,
  purge_requested_by  uuid        NULL,
  purged_at           timestamptz NULL,
  purged_by           uuid        NULL,
  CONSTRAINT doc201_sh_reason_chk CHECK (reason IN ('renewal', 'replaced', 'record_deleted', 'backfill')),
  CONSTRAINT doc201_sh_purge_state_chk CHECK (purge_state IS NULL OR purge_state IN ('pending', 'purged')),
  CONSTRAINT doc201_sh_purge_reason_chk CHECK (purge_reason IS NULL OR purge_reason IN ('manual', 'missing', 'employee_deleted', 'retention')),
  CONSTRAINT doc201_sh_file_path_chk CHECK (file_path <> ''),
  CONSTRAINT doc201_sh_purge_cols_chk CHECK (
    CASE
      WHEN purge_state IS NULL
        THEN num_nonnulls(purge_reason, purge_requested_at, purge_requested_by, purged_at, purged_by) = 0
      WHEN purge_state = 'pending'
        THEN purge_reason IS NOT NULL AND purge_requested_at IS NOT NULL AND purged_at IS NULL AND purged_by IS NULL
      ELSE purge_reason IS NOT NULL AND purge_requested_at IS NOT NULL AND purged_at IS NOT NULL
    END)
);

COMMENT ON TABLE public.doc201_scan_history IS
  'Insert-only archive of 201 scans that stopped being a record''s current file (renewal, replace, record delete, backfill). Written by trg_edr_scan_history_* (SECURITY DEFINER) on employee_document_records; only the purge_* columns ever change, via the service-role purge writers. No FK on employee_id / record_id (an employee delete is never blocked and the archive outlives it). Readable like employee_document_records (edr_read).';
COMMENT ON COLUMN public.doc201_scan_history.file_generation IS
  'The version the archived scan was for: employee_document_records.file_generation, or file_license_generation for the Security License record. NULL = unverified.';
COMMENT ON COLUMN public.doc201_scan_history.uploaded_at IS
  'When the scan was stored: the newest audit row that inserted a file or changed file_path for the record, else the record''s created_at.';
COMMENT ON COLUMN public.doc201_scan_history.purge_state IS
  'NULL = kept; pending = purge requested (object delete may be in flight, completed by the next attempt or the daily sweep); purged = the storage object is gone.';

CREATE INDEX doc201_sh_emp_key_idx ON public.doc201_scan_history (employee_id, doc_key, superseded_at DESC);
CREATE INDEX doc201_sh_record_idx ON public.doc201_scan_history (record_id) WHERE record_id IS NOT NULL;
CREATE INDEX doc201_sh_path_idx ON public.doc201_scan_history (file_path);
CREATE INDEX doc201_sh_purge_pending_idx ON public.doc201_scan_history (id) WHERE purge_state = 'pending';

ALTER TABLE public.doc201_scan_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY "doc201_scan_history_read" ON public.doc201_scan_history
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
      WHERE e.id = doc201_scan_history.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])
    )
  );

REVOKE ALL ON public.doc201_scan_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.doc201_scan_history TO authenticated;
GRANT ALL ON public.doc201_scan_history TO service_role;
-- The identity sequence (public.doc201_scan_history_id_seq) is granted to nobody: GENERATED ALWAYS inserts need no sequence privilege.

-- Only the purge_* columns change, and only forwards (NULL -> pending -> purged; NULL -> purged is not allowed either: a purge is requested first).
CREATE OR REPLACE FUNCTION public.doc201_scan_history_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_old int := CASE OLD.purge_state WHEN 'purged' THEN 2 WHEN 'pending' THEN 1 ELSE 0 END;
  v_new int := CASE NEW.purge_state WHEN 'purged' THEN 2 WHEN 'pending' THEN 1 ELSE 0 END;
BEGIN
  IF (NEW.id, NEW.employee_id, NEW.record_id, NEW.document_type_id, NEW.doc_key, NEW.file_generation, NEW.for_expiry, NEW.file_path,
      NEW.file_name, NEW.file_size, NEW.mime_type, NEW.uploaded_at, NEW.superseded_at, NEW.superseded_by, NEW.reason)
     IS DISTINCT FROM
     (OLD.id, OLD.employee_id, OLD.record_id, OLD.document_type_id, OLD.doc_key, OLD.file_generation, OLD.for_expiry, OLD.file_path,
      OLD.file_name, OLD.file_size, OLD.mime_type, OLD.uploaded_at, OLD.superseded_at, OLD.superseded_by, OLD.reason) THEN
    RAISE EXCEPTION 'doc201_scan_history is insert-only: only the purge_* columns can change';
  END IF;
  IF v_new < v_old OR (v_new = v_old AND v_old > 0 AND
       (NEW.purge_reason, NEW.purge_requested_at, NEW.purge_requested_by, NEW.purged_at, NEW.purged_by, NEW.purge_state)
       IS DISTINCT FROM
       (OLD.purge_reason, OLD.purge_requested_at, OLD.purge_requested_by, OLD.purged_at, OLD.purged_by, OLD.purge_state)) THEN
    RAISE EXCEPTION 'doc201_scan_history purge state only moves forward (kept -> pending -> purged)';
  END IF;
  IF v_old = 0 AND v_new = 2 THEN
    RAISE EXCEPTION 'doc201_scan_history purge must be requested (pending) before it is stamped purged';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.doc201_scan_history_guard_update() IS
  'BEFORE UPDATE on doc201_scan_history (20261109150000, section 3 scan history): the table is insert-only apart from the purge_* columns, which only move forward. Writes nothing (SECURITY INVOKER is fine).';
REVOKE ALL ON FUNCTION public.doc201_scan_history_guard_update() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_scan_history_immutable
  BEFORE UPDATE ON public.doc201_scan_history
  FOR EACH ROW EXECUTE FUNCTION public.doc201_scan_history_guard_update();

-- ---------------------------------------------------------------------------
-- capture: archive the OLD scan when file_path moves or the record goes (BEFORE UPDATE OF file_path, AFTER DELETE)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edr_capture_scan_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key      text;
  v_requires boolean;
  v_reason   text;
  v_moved    boolean;
  v_uploaded timestamptz;
BEGIN
  IF OLD.file_path IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  SELECT dt.key, dt.requires_expiry INTO v_key, v_requires FROM public.document_types dt WHERE dt.id = OLD.document_type_id;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.file_path IS NOT DISTINCT FROM OLD.file_path THEN
      RETURN NEW;
    END IF;
    -- "The version moved in this statement": the generation trigger may or may not have run yet, so judge the inputs too.
    v_moved := NEW.generation IS DISTINCT FROM OLD.generation
            OR NEW.expiry_date IS DISTINCT FROM OLD.expiry_date
            OR NEW.document_type_id IS DISTINCT FROM OLD.document_type_id
            OR (NOT COALESCE(v_requires, true) AND NEW.issue_date IS DISTINCT FROM OLD.issue_date);
    v_reason := CASE WHEN v_moved THEN 'renewal' ELSE 'replaced' END;
  ELSE
    v_reason := 'record_deleted';
  END IF;

  SELECT max(a.changed_at) INTO v_uploaded
    FROM public.employee_document_records_audit a
   WHERE a.document_record_id = OLD.id
     AND ((a.op = 'insert' AND a.new_row ->> 'file_path' IS NOT NULL)
          OR (a.op = 'update' AND a.changed_fields @> ARRAY['file_path']::text[]));

  INSERT INTO public.doc201_scan_history
    (employee_id, record_id, document_type_id, doc_key, file_generation, for_expiry, file_path, file_name, file_size, mime_type,
     uploaded_at, superseded_by, reason)
  VALUES
    (OLD.employee_id, OLD.id, OLD.document_type_id, v_key,
     CASE WHEN v_key = 'security_license' THEN OLD.file_license_generation ELSE OLD.file_generation END,
     OLD.expiry_date, OLD.file_path, OLD.file_name, OLD.file_size, OLD.mime_type,
     COALESCE(v_uploaded, OLD.created_at), auth.uid(), v_reason);

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

COMMENT ON FUNCTION public.edr_capture_scan_history() IS
  'BEFORE UPDATE OF file_path / AFTER DELETE on employee_document_records (20261109150000, section 3 scan history). Archives the OLD scan into doc201_scan_history: renewal when the version moves in the same statement, replaced otherwise (including file_path -> NULL), record_deleted on a delete (also the employees cascade). SECURITY DEFINER: the table has no session write grants.';
REVOKE ALL ON FUNCTION public.edr_capture_scan_history() FROM PUBLIC, anon, authenticated;

-- refusal: a path whose history row is purge pending/purged can never become a record's file again
CREATE OR REPLACE FUNCTION public.edr_refuse_purged_file_path()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.file_path IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path THEN
    RETURN NEW;
  END IF;
  -- Serialise with doc201_scan_history_purge_begin on the PATH: each side's check cannot see the other's uncommitted write, so without a
  -- shared lock an attach and a purge could both pass and the purge then deletes a file a record points at. The transaction-scoped lock is
  -- held until commit, so whichever comes second re-reads (new statement snapshot) the first one's committed state.
  PERFORM pg_advisory_xact_lock(hashtextextended('doc201_scan_path|' || NEW.file_path, 0));
  IF EXISTS (SELECT 1 FROM public.doc201_scan_history h WHERE h.file_path = NEW.file_path AND h.purge_state IN ('pending', 'purged')) THEN
    RAISE EXCEPTION 'file_path % belongs to a purged (or purging) scan and cannot be attached to a record again', NEW.file_path
      USING ERRCODE = '23514', HINT = 'Upload the scan again; every upload gets a new storage key.';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.edr_refuse_purged_file_path() IS
  'BEFORE INSERT OR UPDATE OF file_path on employee_document_records (20261109150000, section 3 scan history): refuses a file_path whose doc201_scan_history row is purge pending or purged. SECURITY DEFINER: reads a table the session cannot.';
REVOKE ALL ON FUNCTION public.edr_refuse_purged_file_path() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_edr_scan_history_capture
  BEFORE UPDATE OF file_path ON public.employee_document_records
  FOR EACH ROW WHEN (OLD.file_path IS NOT NULL AND NEW.file_path IS DISTINCT FROM OLD.file_path)
  EXECUTE FUNCTION public.edr_capture_scan_history();

CREATE TRIGGER trg_edr_scan_history_delete
  AFTER DELETE ON public.employee_document_records
  FOR EACH ROW WHEN (OLD.file_path IS NOT NULL)
  EXECUTE FUNCTION public.edr_capture_scan_history();

CREATE TRIGGER trg_edr_scan_history_refuse
  BEFORE INSERT OR UPDATE OF file_path ON public.employee_document_records
  FOR EACH ROW WHEN (NEW.file_path IS NOT NULL)
  EXECUTE FUNCTION public.edr_refuse_purged_file_path();

-- ---------------------------------------------------------------------------
-- backfill (owner only: no EXECUTE for any role), as a function so the tests exercise the real code
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_backfill_scan_history()
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_candidates int;
  v_live       int;
  v_submission int;
  v_missing    int;
  v_already    int;
  v_inserted   int;
BEGIN
  -- real file transitions only, one per object path (the earliest: when it first stopped being current)
  CREATE TEMP TABLE _doc201_sh_ev ON COMMIT DROP AS
  SELECT DISTINCT ON (x.file_path) x.*
    FROM (
      SELECT a.old_row ->> 'file_path'                          AS file_path,
             a.document_record_id                               AS record_id,
             COALESCE(a.employee_id, (a.old_row ->> 'employee_id')::uuid) AS employee_id,
             (a.old_row ->> 'document_type_id')::uuid           AS document_type_id,
             a.old_row                                          AS old_row,
             a.changed_at, a.changed_by, a.id AS audit_id
        FROM public.employee_document_records_audit a
       WHERE a.old_row ->> 'file_path' IS NOT NULL
         AND ((a.op = 'update' AND a.old_row ->> 'file_path' IS DISTINCT FROM a.new_row ->> 'file_path')
              OR a.op = 'delete')
    ) x
   WHERE x.employee_id IS NOT NULL
   ORDER BY x.file_path, x.changed_at, x.audit_id;

  SELECT count(*) INTO v_candidates FROM _doc201_sh_ev;

  SELECT count(*) INTO v_live FROM _doc201_sh_ev e
   WHERE EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = e.file_path);
  SELECT count(*) INTO v_submission FROM _doc201_sh_ev e
   WHERE NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = e.file_path)
     AND EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.status = 'pending' AND s.file_path = e.file_path);
  SELECT count(*) INTO v_missing FROM _doc201_sh_ev e
   WHERE NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = e.file_path);
  SELECT count(*) INTO v_already FROM _doc201_sh_ev e
   WHERE EXISTS (SELECT 1 FROM public.doc201_scan_history h WHERE h.file_path = e.file_path);

  INSERT INTO public.doc201_scan_history
    (employee_id, record_id, document_type_id, doc_key, file_generation, for_expiry, file_path, file_name, file_size, mime_type,
     uploaded_at, superseded_at, superseded_by, reason)
  SELECT e.employee_id, e.record_id, e.document_type_id, dt.key,
         CASE WHEN dt.key = 'security_license' THEN (e.old_row ->> 'file_license_generation')::uuid
              ELSE (e.old_row ->> 'file_generation')::uuid END,
         (e.old_row ->> 'expiry_date')::date, e.file_path, e.old_row ->> 'file_name', (e.old_row ->> 'file_size')::bigint,
         e.old_row ->> 'mime_type',
         COALESCE(
           (SELECT max(p.changed_at) FROM public.employee_document_records_audit p
             WHERE p.document_record_id = e.record_id AND p.changed_at < e.changed_at
               AND ((p.op = 'insert' AND p.new_row ->> 'file_path' IS NOT NULL)
                    OR (p.op = 'update' AND p.changed_fields @> ARRAY['file_path']::text[]))),
           (e.old_row ->> 'created_at')::timestamptz),
         e.changed_at, e.changed_by, 'backfill'
    FROM _doc201_sh_ev e
    LEFT JOIN public.document_types dt ON dt.id = e.document_type_id
   WHERE NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = e.file_path)
     AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.status = 'pending' AND s.file_path = e.file_path)
     AND EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = e.file_path)
     AND NOT EXISTS (SELECT 1 FROM public.doc201_scan_history h WHERE h.file_path = e.file_path)
   ORDER BY e.changed_at, e.audit_id;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  DROP TABLE _doc201_sh_ev;

  RETURN jsonb_build_object(
    'candidate_paths', v_candidates,
    'skipped_live_record', v_live,
    'skipped_pending_submission', v_submission,
    'skipped_object_missing', v_missing,
    'skipped_already_archived', v_already,
    'inserted', v_inserted);
END;
$$;

COMMENT ON FUNCTION public.doc201_backfill_scan_history() IS
  'One-off, re-runnable backfill of doc201_scan_history (20261109150000, section 3): real file transitions from employee_document_records_audit, deduped by object path, skipping live / pending-submission paths and objects missing from storage. Owner only (no EXECUTE for any role). Returns the counts.';
REVOKE ALL ON FUNCTION public.doc201_backfill_scan_history() FROM PUBLIC, anon, authenticated, service_role;

-- Runs here, after the section 1 generation backfill and with trg_edr_audit enabled again (that backfill disables it only inside its own call).
DO $sh$
DECLARE
  v_counts jsonb;
BEGIN
  v_counts := public.doc201_backfill_scan_history();
  RAISE NOTICE 'doc201 scan history backfill: %', v_counts::text;
END;
$sh$;

-- §4 promises ------------------------------------------------------------------------------------------------------------------
-- The submission lane of a "hard copy to follow" promise (R6-1, R7-2, R9-1, R9-4). A promise made WITH a renewal submission (guard
-- self-upload, supervisor submit, or HR on the Renewals row) lives on the submission row while it is pending; T4b materialises it ONCE into
-- the ledger at confirmation with the same promise_id. A promise on the CURRENT document is a ledger 'promised' row (section 2) written by
-- doc201_record_hard_copy_promise (20261109150100 section 4).
--   * ONE promise per submission row: hard_copy_promise_id and its siblings are all NULL or all set (collected_on only for kind
--     'collected', which is only ever a supervisor's "original collected" mark: R7-2). The promiser columns follow R6-5: exactly the one
--     that matches the role. The window 0 <= promised_by - (PHT day of made_at) <= 30 is relative to made_at, validated once when the
--     promise is made (a replacement mints a new promise_id and a new made_at; the old one is only in the audit log).
--   * NO disposition column (R9-4): the lifecycle of a submission-bound commitment is DERIVED from the submission status
--     (pending = tracked, rejected / withdrawn = cancelled, reopen restores it with the same id and date).
--   * No FK on the promiser / recorded_by columns (like the ledger): a profile delete is never blocked by a promise.
--   * Grants / RLS of doc201_renewal_submissions are NOT touched: the submit path inserts through the service-role client (it has
--     GRANT ALL), so the new columns need no column grant. The table's SELECT policy is USING (true) for every authenticated user, so the
--     new columns are as readable as the rest of the row; the projection (doc201_copy_rows) narrows the pending lane to the ledger's audience.
-- The ledger gets the matching rule for kind 'collected' (a supervisor promiser), which the section 2 CHECKs did not state.
-- DEPLOY. Migration first; the deployed app ignores the columns. Production only on the owner's explicit go. BACKOUT: DROP the two
-- constraints and the indexes, then the nine columns.
DO $promises$
BEGIN
  SET LOCAL lock_timeout = '10s';

  ALTER TABLE public.doc201_renewal_submissions
    ADD COLUMN IF NOT EXISTS hard_copy_promise_id            uuid,
    ADD COLUMN IF NOT EXISTS hard_copy_promised_by           date,
    ADD COLUMN IF NOT EXISTS hard_copy_promise_made_at       timestamptz,
    ADD COLUMN IF NOT EXISTS hard_copy_promise_kind          text,
    ADD COLUMN IF NOT EXISTS hard_copy_collected_on          date,
    ADD COLUMN IF NOT EXISTS hard_copy_promiser_role         text,
    ADD COLUMN IF NOT EXISTS hard_copy_promiser_employee_id  uuid,
    ADD COLUMN IF NOT EXISTS hard_copy_promiser_user_id      uuid,
    ADD COLUMN IF NOT EXISTS hard_copy_promise_recorded_by   uuid;

  ALTER TABLE public.doc201_renewal_submissions
    ADD CONSTRAINT drs_hard_copy_promise_chk CHECK (
      CASE WHEN hard_copy_promise_id IS NULL
        THEN num_nonnulls(hard_copy_promised_by, hard_copy_promise_made_at, hard_copy_promise_kind, hard_copy_collected_on,
                          hard_copy_promiser_role, hard_copy_promiser_employee_id, hard_copy_promiser_user_id,
                          hard_copy_promise_recorded_by) = 0
        ELSE hard_copy_promised_by IS NOT NULL AND hard_copy_promise_made_at IS NOT NULL
             AND hard_copy_promise_kind IN ('will_submit', 'collected')
             AND hard_copy_promiser_role IN ('guard', 'supervisor', 'hr')
             AND hard_copy_promise_recorded_by IS NOT NULL
             AND ((hard_copy_promise_kind = 'collected') = (hard_copy_collected_on IS NOT NULL))
             AND (hard_copy_promise_kind <> 'collected' OR hard_copy_promiser_role = 'supervisor')
             -- R6-5: exactly the promiser column that matches the role
             AND ((hard_copy_promiser_role = 'guard' AND hard_copy_promiser_employee_id IS NOT NULL AND hard_copy_promiser_user_id IS NULL)
                  OR (hard_copy_promiser_role IN ('supervisor', 'hr') AND hard_copy_promiser_user_id IS NOT NULL
                      AND hard_copy_promiser_employee_id IS NULL))
             -- R6-1: 0 <= promised_by - PHT day of made_at <= 30
             AND (hard_copy_promised_by - (hard_copy_promise_made_at AT TIME ZONE 'Asia/Manila')::date) BETWEEN 0 AND 30
      END);

  ALTER TABLE public.doc201_hard_copy_receipts
    ADD CONSTRAINT doc201_hcr_collected_supervisor_chk CHECK (
      action <> 'promised' OR promise_kind <> 'collected' OR promiser_role = 'supervisor');
END;
$promises$;

CREATE UNIQUE INDEX IF NOT EXISTS drs_hard_copy_promise_id_uniq
  ON public.doc201_renewal_submissions (hard_copy_promise_id) WHERE hard_copy_promise_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS drs_hard_copy_promised_by_idx
  ON public.doc201_renewal_submissions (hard_copy_promised_by) WHERE status = 'pending' AND hard_copy_promise_id IS NOT NULL;

COMMENT ON COLUMN public.doc201_renewal_submissions.hard_copy_promise_id IS
  'The hard-copy promise made with this submission (section 4 promises): stable id minted by the writer; all hard_copy_* promise columns are NULL or all set. Materialised once into doc201_hard_copy_receipts at confirmation with the same id. Lifecycle is derived from status, never stored.';
COMMENT ON COLUMN public.doc201_renewal_submissions.hard_copy_promise_kind IS
  'will_submit = the promiser will hand the paper in by hard_copy_promised_by; collected = a supervisor holds the original and will hand it to HR by that date (hard_copy_collected_on = the day it was collected).';

-- §5 outbox ----------------------------------------------------------------------------------------------------------------------
-- doc201_hard_copy_promise_notices: the durable outbox of the hard-copy promise reminders (R6-3, R8-4, R9-5..R9-7). One row per
-- (promise, kind, recipient, channel); the UNIQUE key has no date in it, so a retry on a later day can never deliver twice. Written ONLY
-- by the SECURITY DEFINER outbox RPCs (20261109150100 section 5); the session roles have no policy and no grant.
--   * promise_id: the stable promise id (ledger 'promised' row or submission-row promise). No FK: it is not unique across carried rows.
--   * employee_id carries NO FK (R9-2): an employee delete is never blocked; the rows of a deleted employee are suppressed ('lifecycle')
--     at the next enqueue / send. recipient_user_id has no FK either (a profile delete is never blocked by a reminder).
--   * state: pending -> sending (claimed, claim_token + claimed_at) -> sent | pending again (email retry) | failed (3 attempts) |
--     suppressed. suppressed_reason is set exactly while suppressed: lifecycle (promise no longer eligible / recipient routing lost /
--     employee gone) and opt_out are REVERSIBLE (the enqueue upsert returns them to pending when the promise is eligible / the
--     recipient opted back in); obsolete, registry_off and email_suppressed are terminal (no re-enable flood).
--   * claim_token: a fresh uuid per claim (lease fencing): the deliver / result RPCs require state 'sending' AND the same token, so a
--     reclaimed row's old worker becomes a no-op.
--   * last_error_code: constant codes only (h14), never an exception message.
-- DEPLOY. Migration first; the deployed app ignores the table. Production only on the owner's explicit go. BACKOUT: DROP TABLE.
CREATE TABLE public.doc201_hard_copy_promise_notices (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  promise_id        uuid        NOT NULL,
  employee_id       uuid        NOT NULL,
  kind              text        NOT NULL,
  recipient_user_id uuid        NOT NULL,
  recipient_role    text        NOT NULL,
  channel           text        NOT NULL,
  state             text        NOT NULL DEFAULT 'pending',
  suppressed_reason text        NULL,
  attempts          int         NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  claimed_at        timestamptz NULL,
  claim_token       uuid        NULL,
  sent_at           timestamptz NULL,
  notification_id   uuid        NULL,
  last_error_code   text        NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doc201_hcpn_key UNIQUE (promise_id, kind, recipient_user_id, channel),
  CONSTRAINT doc201_hcpn_kind_chk CHECK (kind IN ('due_soon', 'due', 'overdue')),
  CONSTRAINT doc201_hcpn_role_chk CHECK (recipient_role IN ('guard', 'supervisor')),
  CONSTRAINT doc201_hcpn_channel_chk CHECK (channel IN ('in_app', 'email')),
  CONSTRAINT doc201_hcpn_state_chk CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'suppressed')),
  CONSTRAINT doc201_hcpn_reason_chk CHECK (
    (state = 'suppressed') = (suppressed_reason IS NOT NULL)
    AND (suppressed_reason IS NULL OR suppressed_reason IN ('lifecycle', 'obsolete', 'opt_out', 'registry_off', 'email_suppressed'))),
  CONSTRAINT doc201_hcpn_sent_chk CHECK ((state = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT doc201_hcpn_attempts_chk CHECK (attempts >= 0),
  CONSTRAINT doc201_hcpn_error_code_chk CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,40}$')
);

COMMENT ON TABLE public.doc201_hard_copy_promise_notices IS
  'Outbox of the hard-copy promise reminders (due_soon / due / overdue), one row per promise x kind x recipient x channel. Service-role / SECURITY DEFINER RPCs only: no policy, no session grant. employee_id and recipient_user_id carry no FK (deletes are never blocked).';
COMMENT ON COLUMN public.doc201_hard_copy_promise_notices.claim_token IS
  'Fresh uuid per claim (lease fencing): the deliver / result RPCs need state sending AND this token, so a reclaimed row''s old worker is a no-op.';
COMMENT ON COLUMN public.doc201_hard_copy_promise_notices.suppressed_reason IS
  'lifecycle and opt_out are reversible (the enqueue upsert reactivates them); obsolete, registry_off and email_suppressed are terminal.';

CREATE INDEX doc201_hcpn_due_idx ON public.doc201_hard_copy_promise_notices (next_attempt_at, id) WHERE state IN ('pending', 'sending');
CREATE INDEX doc201_hcpn_employee_idx ON public.doc201_hard_copy_promise_notices (employee_id);
CREATE INDEX doc201_hcpn_promise_idx ON public.doc201_hard_copy_promise_notices (promise_id);

ALTER TABLE public.doc201_hard_copy_promise_notices ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: doc201_hard_copy_promise_notices — an outbox read and written only by the SECURITY DEFINER outbox RPCs and the promise-sweep cron via service_role; no policy, no session grant (HR sees delivery state through doc201_promise_delivery_state).
REVOKE ALL ON public.doc201_hard_copy_promise_notices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_hard_copy_promise_notices TO service_role;
-- The identity sequence is granted to nobody: GENERATED ALWAYS inserts need no sequence privilege.

-- Registry (R6-4, R8-5): EVERY (source, kind) pair the sweep uses is seeded, mandatory false, because an unseeded kind defaults to
-- mandatory (metaOrDefault) and would bypass the opt-outs. Guard-personal source: due_soon, due. Supervisor source: due_soon, due,
-- overdue (the guard's overdue escalation and the collected hand-over reminders). route_via_registry stays false: the recipients are
-- decided in SQL (the promiser / the guard's accounts / the assigned + covering supervisors), the registry audience is informational and
-- the enabled switch, channels and the kill switch (dispatcher 'documents') still apply. DATA ONLY; the fixture
-- lib/notifications/__fixtures__/registry-audience.json mirrors it (T8).
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'doc201.hard_copy_due_soon', 'Hard copy of your document is due tomorrow',
   'Reminds a guard that the paper copy they promised to hand in is due tomorrow. Sent by the daily promise sweep.',
   'Deployment', 'low', false, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"subject_guard"}]'::jsonb, false, '2026-11-09'),
  ('personal', 'doc201.hard_copy_due', 'Hard copy of your document is due today',
   'Reminds a guard that the paper copy they promised to hand in is due today. Sent by the daily promise sweep.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"subject_guard"}]'::jsonb, false, '2026-11-09'),
  ('supervisor', 'doc201.hard_copy_due_soon', 'A hard copy you are accountable for is due tomorrow',
   'Reminds the accountable supervisor (they hold or promised the original) that the hand-over to HR is due tomorrow.',
   'Deployment', 'low', false, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-09'),
  ('supervisor', 'doc201.hard_copy_due', 'A hard copy you are accountable for is due today',
   'Reminds the accountable supervisor that the hand-over of the original to HR is due today.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-09'),
  ('supervisor', 'doc201.hard_copy_overdue', 'A promised hard copy is overdue',
   'Tells the guard''s assigned and covering supervisors that a guard''s promised paper copy is overdue, or the accountable supervisor that their hand-over to HR is overdue.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-09')
ON CONFLICT (source, key) DO NOTHING;

-- The optional (user-switchable) kinds: the FULL current list (20261104150100) plus the three new kinds. The parity test reads the latest
-- migration's ARRAY[...] and compares it to OPTIONAL_NOTIFICATIONS (lib/guard-requests/types.ts).
CREATE OR REPLACE FUNCTION public.optional_notification_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'vote_cast_disagree', 'request_cancelled', 'request_materialized', 'movement_discipline_case_filed',
    'movement_acknowledged', 'movement_approved_back_to_duty', 'movement_back_to_duty', 'dar.coverage_granted',
    'arrival_soundoff_reminder', 'training.exam_failed_final', 'training.invite_sent', 'training.onboarding_completed',
    'training.refresher_due', 'training.refresher_due_personal', 'training.guard_stuck_personal',
    'training.onboarding_completed_personal', 'training.retro_warning', 'website.lead_assigned',
    'critical_incident.assigned', 'critical_incident.owner_digest', 'idof.accounting_notice',
    'sa_payroll.open_duty_nudge', 'sa_payroll.unsubmitted_nudge', 'sa_payroll.correction_decided', 'sa_payroll.period_digest',
    'sa_payroll.day_flagged',
    'doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue'
  ]::text[]
$$;
COMMENT ON FUNCTION public.optional_notification_kinds() IS
  'The OPTIONAL (user-switchable) notification kinds. Must equal OPTIONAL_NOTIFICATIONS in lib/guard-requests/types.ts (parity test: lib/notifications/__tests__/optional-kinds-parity.test.ts). A change ships as a new migration.';
REVOKE EXECUTE ON FUNCTION public.optional_notification_kinds() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.optional_notification_kinds() TO authenticated, service_role;

-- §7 digest + retention ----------------------------------------------------------------------------------------------------------
-- Owner extras (c) the weekly HR digest of overdue hard-copy promises and (f) the retention policy for old scans.
--   (c) doc201_digest_claims: one row per (kind, ISO week) -- the claim of a once-per-window send, taken INSIDE the RPC (the
--       dq_notify_claims shape, never an app read-then-insert): two concurrent runs insert the same primary key, one waits for the other's
--       commit and then finds the row, so exactly one run sends. doc201_overdue_digest_claim also builds the digest's numbers from the
--       SAME projection as the badges and the Overview card (doc201_copy_rows through the 'promise_overdue' filter predicate, non-expired
--       documents of guards with a detachment: equals doc201_hard_copy_counts_by_detachment.overdue), so the email and the list agree.
--       It claims only when there is something to say and only on a Monday; the cron releases the claim (doc201_overdue_digest_release,
--       token-fenced) when the send itself failed, so a failed send is retried by a manual re-run the same day.
--   (f) doc201_scan_retention_candidates: history rows superseded more than N years ago (PHT day arithmetic), purge_state NULL (not purged,
--       not mid-purge), whose path no record and no pending renewal points at. NOTHING is deleted by the database or the sweep: the sweep only
--       counts them, an admin with 201 edit rights removes a selection by hand through the existing purge sequence (reason 'retention').
-- Both RPCs are SECURITY DEFINER with a pinned search_path and EXECUTE for service_role only (callers gate in the app).
-- The digest RPC is plpgsql on purpose: doc201_copy_rows / doc201_copy_filter_match are created by the NEXT migration (20261109150100),
-- and a plpgsql body is resolved at call time, so this file still replays on its own.
-- DEPLOY. Migration first; the deployed app ignores both. Production only on the owner's explicit go.
-- BACKOUT: DROP FUNCTION doc201_overdue_digest_claim(date), doc201_overdue_digest_release(text, uuid), doc201_scan_retention_candidates(date, int, int, int);
--          DROP TABLE doc201_digest_claims; DELETE FROM notification_registry WHERE source = 'admin' AND key = 'doc201.overdue_promises_digest'.
CREATE TABLE public.doc201_digest_claims (
  kind        text        NOT NULL,
  window_key  text        NOT NULL,
  claim_token uuid        NOT NULL DEFAULT gen_random_uuid(),
  claimed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, window_key),
  CONSTRAINT doc201_digest_claims_kind_chk CHECK (kind ~ '^[a-z0-9_.]{1,60}$'),
  CONSTRAINT doc201_digest_claims_window_chk CHECK (window_key ~ '^[0-9]{4}-W[0-9]{2}$')
);

COMMENT ON TABLE public.doc201_digest_claims IS
  'Once-per-window claims of the doc201 digests (one row per kind x ISO week, e.g. 2026-W46). Written only by the SECURITY DEFINER digest RPCs; claim_token fences the release after a failed send.';

ALTER TABLE public.doc201_digest_claims ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: doc201_digest_claims — no session role holds any privilege (no policy either); the SECURITY DEFINER digest RPCs write it and the cron reads it as service_role.
REVOKE ALL ON public.doc201_digest_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.doc201_digest_claims TO service_role;

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'doc201.overdue_promises_digest', 'Overdue hard copies (weekly)',
   'Monday 08:00 (PHT): how many promised paper copies are overdue, which detachments carry the most and the longest wait. Counts only, no names. Sent by the daily promise sweep, once per ISO week, and only when something is overdue.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
   true, '2026-11-09')
ON CONFLICT (source, key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.doc201_overdue_digest_claim(p_today date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_week    text;
  v_totals  jsonb;
  v_top     jsonb;
  v_token   uuid;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'doc201_overdue_digest_claim: p_today is required' USING ERRCODE = '22023';
  END IF;
  IF extract(isodow FROM p_today) <> 1 THEN
    RETURN jsonb_build_object('status', 'not_monday');
  END IF;
  v_week := to_char(p_today, 'IYYY') || '-W' || to_char(p_today, 'IW');

  -- the projection the badges and the Overview card read: overdue promises (guard-held and with-supervisor, both lanes) of
  -- non-expired documents of active guards that have a detachment
  WITH o AS MATERIALIZED (
    SELECT r.detachment_id, COALESCE(NULLIF(r.detachment_name, ''), 'Unnamed detachment') AS detachment_name, r.employee_id, r.lane,
           (r.possession = 'with_supervisor') AS with_supervisor, r.overdue_days
      FROM public.doc201_copy_rows(p_today) r
     WHERE r.detachment_id IS NOT NULL
       AND NOT r.is_expired
       AND public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)
  ), per AS (
    SELECT d.detachment_id, max(d.detachment_name) AS detachment_name, count(*) AS overdue,
           count(*) FILTER (WHERE d.with_supervisor) AS ws, COALESCE(max(d.overdue_days), 0) AS worst
      FROM o d
     GROUP BY d.detachment_id
  )
  SELECT (SELECT jsonb_build_object(
                   'overdue', count(*),
                   'with_supervisor_overdue', count(*) FILTER (WHERE x.with_supervisor),
                   'current_lane', count(*) FILTER (WHERE x.lane = 'current'),
                   'pending_lane', count(*) FILTER (WHERE x.lane = 'pending'),
                   'guards', count(DISTINCT x.employee_id),
                   'detachments', count(DISTINCT x.detachment_id),
                   'worst_overdue_days', COALESCE(max(x.overdue_days), 0))
            FROM o x),
         (SELECT COALESCE(jsonb_agg(t.j ORDER BY t.rn), '[]'::jsonb)
            FROM (
              SELECT row_number() OVER (ORDER BY g.overdue DESC, g.worst DESC, g.detachment_name, g.detachment_id) AS rn,
                     jsonb_build_object('detachment_id', g.detachment_id, 'name', g.detachment_name, 'overdue', g.overdue,
                                        'with_supervisor_overdue', g.ws, 'worst_overdue_days', g.worst) AS j
                FROM per g
               ORDER BY g.overdue DESC, g.worst DESC, g.detachment_name, g.detachment_id
               LIMIT 5
            ) t)
    INTO v_totals, v_top;

  IF (v_totals ->> 'overdue')::int = 0 THEN
    RETURN jsonb_build_object('status', 'nothing', 'week', v_week);   -- nothing to say: no claim, a later run this week may still send
  END IF;

  -- the claim: exactly one of any number of concurrent runs inserts the row
  INSERT INTO public.doc201_digest_claims (kind, window_key)
  VALUES ('overdue_digest', v_week)
  ON CONFLICT (kind, window_key) DO NOTHING
  RETURNING claim_token INTO v_token;
  IF v_token IS NULL THEN
    RETURN jsonb_build_object('status', 'already_sent', 'week', v_week);
  END IF;

  RETURN jsonb_build_object('status', 'claimed', 'week', v_week, 'claim_token', v_token, 'totals', v_totals, 'top', v_top);
END;
$$;

COMMENT ON FUNCTION public.doc201_overdue_digest_claim(date) IS
  'Weekly HR digest of overdue hard-copy promises (20261109150000, section 7). Monday only (not_monday otherwise). Builds the numbers from doc201_copy_rows (promise_overdue, non-expired, both lanes; with-supervisor included) and returns {status:nothing} without claiming when none are overdue; otherwise claims (overdue_digest, ISO week) in doc201_digest_claims -- already_sent when another run holds it, claimed with {week, claim_token, totals, top 5 detachments} to the single winner. Counts and detachment names only. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_overdue_digest_claim(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_overdue_digest_claim(date) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_overdue_digest_release(p_week text, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows int;
BEGIN
  DELETE FROM public.doc201_digest_claims
   WHERE kind = 'overdue_digest' AND window_key = p_week AND claim_token = p_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

COMMENT ON FUNCTION public.doc201_overdue_digest_release(text, uuid) IS
  'Gives back a digest claim after the send itself failed (20261109150000, section 7). Token-fenced: only the run that holds the claim_token can release it. Returns whether a row was released. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_overdue_digest_release(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_overdue_digest_release(text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_scan_retention_candidates(
  p_today date, p_years int, p_limit int DEFAULT 200, p_offset int DEFAULT 0)
RETURNS TABLE (
  history_id    bigint,
  employee_id   uuid,
  guard_name    text,
  guard_code    text,
  doc_key       text,
  doc_label     text,
  for_expiry    date,
  file_size     bigint,
  superseded_at timestamptz,
  reason        text,
  total_count   bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_today IS NULL OR p_years IS NULL OR p_years < 1 OR p_years > 100 THEN
    RAISE EXCEPTION 'doc201_scan_retention_candidates: p_today and p_years (1..100) are required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'doc201_scan_retention_candidates: limit must be 1..1000 and offset >= 0' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT h.id, h.employee_id,
         COALESCE(NULLIF(e.full_name, ''), NULLIF(btrim(concat_ws(' ', e.first_name, e.last_name)), '')),
         e.guard_code,
         h.doc_key,
         COALESCE(dt.label, h.doc_key, 'Document'),
         h.for_expiry, h.file_size, h.superseded_at, h.reason,
         count(*) OVER ()
    FROM public.doc201_scan_history h
    LEFT JOIN public.employees e ON e.id = h.employee_id
    LEFT JOIN public.document_types dt ON dt.id = h.document_type_id
   WHERE h.purge_state IS NULL
     -- "more than N years ago" on the PHT calendar day: replaced on 2021-11-09 is exactly 5 years old on 2026-11-09 (not yet), 2021-11-08 is past
     AND ((h.superseded_at AT TIME ZONE 'Asia/Manila')::date + make_interval(years => p_years))::date < p_today
     AND NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = h.file_path)
     AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s WHERE s.status = 'pending' AND s.file_path = h.file_path)
   ORDER BY h.superseded_at, h.id
   LIMIT p_limit OFFSET p_offset;
END;
$$;

COMMENT ON FUNCTION public.doc201_scan_retention_candidates(date, int, int, int) IS
  'Past-retention old scans (20261109150000, section 7): doc201_scan_history rows superseded more than p_years years before p_today (PHT day), purge_state NULL, whose path no record and no pending renewal submission points at. Oldest first, with the full count in total_count. Read-only: nothing is deleted by this or by the sweep; an admin with 201 edit rights removes rows by hand through doc201_scan_history_purge_begin / finish (reason retention). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_scan_retention_candidates(date, int, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_scan_retention_candidates(date, int, int, int) TO service_role;

-- §6 renewals view ----------------------------------------------------------------------------------------------------------------
-- The Renewals tab reads v_doc201_renewal_submissions (flat, sortable). Its pending rows now show the hard-copy promise that lives on the
-- submission (section 4), so the six display columns are APPENDED to the view; every existing column keeps its name and position (CREATE OR
-- REPLACE VIEW only allows additions at the end). The select list is restated verbatim from 20260911140000 (the last definition; the
-- later 20261107140000 only mentions the view in a comment). security_invoker stays on, so the base table's RLS still applies to the caller;
-- grants are unchanged (CREATE OR REPLACE keeps them): SELECT for authenticated and service_role, nothing for anon.
-- The promiser's ids (employee / user) and recorded_by are deliberately NOT exposed: the row shows a role, a date and a kind.
-- BACKOUT: CREATE OR REPLACE the view again without the six trailing columns (only valid while nothing selects them), or DROP and recreate.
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
    r.hard_copy_promiser_role
   FROM doc201_renewal_submissions r
     JOIN employees e ON e.id = r.employee_id
     LEFT JOIN detachments d ON d.id = r.detachment_id
     JOIN document_types dt ON dt.id = r.document_type_id;

-- §8 clinic planner ---------------------------------------------------------------------------------------------------------------
-- WHY. The Expiring Files Overview clinic capacity planner mixed units: its backlog and cohorts counted DOCUMENTS (APE + Chest PA summed
-- per type from doc201_due_by_month), its measured rate counted renewal EVENTS over every clinic type, and the copy said "guards a week".
-- Plan R7-3 / R8-7 / R9-9: ONE unit, a guard clinic episode over APE (medical_cert) + Chest PA (chest_xray), one visit per guard.
-- Two read-only functions, SECURITY INVOKER (the caller's RLS applies; employee_document_records / _events / employees are readable by an
-- admin session exactly as for doc201_due_by_month), search_path pinned to '' (everything qualified), EXECUTE to authenticated +
-- service_role only. Nothing is written; no existing function changes.
--
-- doc201_clinic_episodes(p_from, p_months): backlog and cohorts as DISTINCT ACTIVE GUARDS.
--   A guard's date = the EARLIEST expiry among their (up to two) APE / Chest PA records that count as work for the clinic: expiry set,
--   no pending renewal submission (pending_renewal_id IS NULL, same renewal-aware rule as doc201_due_by_month), active status (same
--   inactive list). A guard with no record of one of the two simply has one date (not overdue for the missing one: matches medical.overdue).
--   month = 'overdue' when that earliest date is before p_from (the guard has at least one overdue document: ONE overdue guard, however
--   many of the two are late), else 'YYYY-MM' of the earliest date (one visit renews both, so the guard is a cohort member of the month
--   the FIRST falls due only). Horizon = p_months calendar months from p_from's month, like doc201_due_by_month.
--
-- doc201_clinic_flow(p_from, p_to): the measured clearances and inflow per Manila day, as GUARD episodes, reconstructed from the events.
--   `newly_expired` is written only by imports, so it is NOT used. For each guard and each of the two documents the expiry timeline is
--   rebuilt by walking the CURRENT expiry backwards through the renewal events (public.doc201_is_renewal: `renewed` or a hand-renewal
--   `manual_edit`) from p_from on: the expiry before an event is its old_expiry, the expiry after the newest event is the current one.
--   No event => the current expiry holds. Evaluated at day granularity: the state at the START of Manila day D is the old_expiry of the
--   first renewal event of that document on a day >= D (else current); at the END of D it is the first event on a day > D (else current).
--   overdue at D means expiry < D (the live rule). A document with no record is never overdue.
--   clearances(D) = guards with a renewal event on D whose state was overdue at the start of D (>= 1 of the two) and is overdue for
--                   neither at the end of D. APE on Monday while Chest PA is still expired is NOT a clearance; Chest PA on Friday is the
--                   one. Both documents the same day = one. A batch import lands on its import day (event dates are administrative).
--   inflow(D)     = guards that became overdue by an expiry date crossing into the past on D: the earliest expiry in effect at the start
--                   of D is D - 1 (no event needed, so it is independent of what imports happened to record).
--   Only guards active today are counted (a guard who has since left is not clinic work). Days with nothing are omitted.
--   Events older than p_from are not read; events after p_to still are (they are what the walk-back needs).
-- RELEASE. Migration first; nothing reads these functions until the app change that calls them ships. Production only on the owner's go.
-- BACKOUT: DROP FUNCTION both (no dependants).
CREATE OR REPLACE FUNCTION public.doc201_clinic_episodes(p_from date, p_months int)
RETURNS TABLE(month text, guards bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH due AS (
    SELECT r.employee_id, MIN(r.expiry_date) AS first_due
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id AND dt.key IN ('medical_cert', 'chest_xray')
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.pending_renewal_id IS NULL
      AND e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
      AND r.expiry_date < (date_trunc('month', p_from) + make_interval(months => p_months))::date
    GROUP BY r.employee_id
  )
  SELECT CASE WHEN d.first_due < p_from THEN 'overdue' ELSE to_char(d.first_due, 'YYYY-MM') END AS month,
         COUNT(*)::bigint AS guards
  FROM due d
  GROUP BY 1
  ORDER BY 1
$$;

CREATE OR REPLACE FUNCTION public.doc201_clinic_flow(p_from date, p_to date)
RETURNS TABLE(day date, clearances bigint, inflow bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH docs AS (
    SELECT dt.id FROM public.document_types dt WHERE dt.key IN ('medical_cert', 'chest_xray')
  ),
  act AS (
    SELECT e.id FROM public.employees e
    WHERE e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
  ),
  cur AS (
    SELECT r.employee_id AS emp, r.document_type_id AS doc, r.expiry_date AS expiry
    FROM public.employee_document_records r
    JOIN docs ON docs.id = r.document_type_id
    JOIN act ON act.id = r.employee_id
  ),
  -- the first renewal event of each (guard, document, Manila day): its old_expiry is the state at the start of that day
  ev AS (
    SELECT DISTINCT ON (x.employee_id, x.document_type_id, x.d)
           x.employee_id AS emp, x.document_type_id AS doc, x.d AS day, x.old_expiry AS first_old
    FROM (
      SELECT e.*, (e.created_at AT TIME ZONE 'Asia/Manila')::date AS d
      FROM public.employee_document_events e
      JOIN docs ON docs.id = e.document_type_id
      JOIN act ON act.id = e.employee_id
      WHERE e.kind IN ('renewed', 'manual_edit')
        AND e.created_at >= (p_from::timestamp AT TIME ZONE 'Asia/Manila')
        AND public.doc201_is_renewal(e)
    ) x
    ORDER BY x.employee_id, x.document_type_id, x.d, x.created_at, x.id
  ),
  ev2 AS (
    SELECT ev.*, COALESCE(LAG(ev.day) OVER (PARTITION BY ev.emp, ev.doc ORDER BY ev.day), '-infinity'::date) AS prev_day
    FROM ev
  ),
  -- days worth evaluating: a day with a renewal event, or a day an expiry in effect crosses into the past
  cand AS (
    SELECT t.emp, t.d, bool_or(t.has_ev) AS has_ev
    FROM (
      SELECT ev.emp, ev.day AS d, true AS has_ev FROM ev WHERE ev.day BETWEEN p_from AND p_to
      UNION ALL
      SELECT cur.emp, cur.expiry + 1, false FROM cur WHERE cur.expiry + 1 BETWEEN p_from AND p_to
      UNION ALL
      SELECT ev.emp, ev.first_old + 1, false FROM ev WHERE ev.first_old + 1 BETWEEN p_from AND p_to
    ) t
    GROUP BY t.emp, t.d
  ),
  st AS (
    SELECT c.emp, c.d, c.has_ev,
           MIN(CASE WHEN s.day IS NOT NULL THEN s.first_old ELSE cur.expiry END) AS min_start,
           MIN(CASE WHEN n.day IS NOT NULL THEN n.first_old ELSE cur.expiry END) AS min_end
    FROM cand c
    CROSS JOIN docs
    LEFT JOIN cur ON cur.emp = c.emp AND cur.doc = docs.id
    LEFT JOIN ev2 s ON s.emp = c.emp AND s.doc = docs.id AND c.d > s.prev_day AND c.d <= s.day
    LEFT JOIN ev2 n ON n.emp = c.emp AND n.doc = docs.id AND c.d >= n.prev_day AND c.d < n.day
    GROUP BY c.emp, c.d, c.has_ev
  ),
  per_day AS (
    SELECT st.d AS day,
           COUNT(*) FILTER (WHERE st.has_ev AND st.min_start < st.d AND NOT COALESCE(st.min_end < st.d, false))::bigint AS clearances,
           COUNT(*) FILTER (WHERE st.min_start = st.d - 1)::bigint AS inflow
    FROM st
    GROUP BY st.d
  )
  SELECT p.day, p.clearances, p.inflow FROM per_day p WHERE p.clearances > 0 OR p.inflow > 0 ORDER BY p.day
$$;

COMMENT ON FUNCTION public.doc201_clinic_episodes(date, int) IS
  'Clinic planner backlog + cohorts as distinct ACTIVE GUARDS over APE + Chest PA (20261109150000, section 8): month = overdue (earliest of the two due dates before p_from) or YYYY-MM of the earliest due date within p_months. Renewal-aware like doc201_due_by_month. SECURITY INVOKER.';
COMMENT ON FUNCTION public.doc201_clinic_flow(date, date) IS
  'Measured clinic clearances and inflow per Manila day, as guard episodes over APE + Chest PA (20261109150000, section 8): the expiry timeline is rebuilt by walking the current expiry back through renewal events (doc201_is_renewal); a clearance is a guard-day whose renewal events take them from >= 1 overdue to neither; inflow is a guard whose earliest expiry crossed into the past that day. newly_expired is not used. SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.doc201_clinic_episodes(date, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_clinic_episodes(date, int) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.doc201_clinic_flow(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_clinic_flow(date, date) TO authenticated, service_role;
