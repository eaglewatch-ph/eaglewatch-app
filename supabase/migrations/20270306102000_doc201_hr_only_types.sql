-- HR-only document types (owner decision 2026-12-23): the document types added from now on are readable by HR / the admin tier only,
-- plus the guard's own rows through the existing self arm. Every type that exists today keeps exactly today's read rule.
--
-- Sorts BEFORE 20270306103000_doc201_full_201_catalog on purpose: that file's plain INSERTs take the new default, so its types are
-- HR-only without naming the column.
--
-- COLUMN. document_types.hr_only boolean NOT NULL: added with DEFAULT false (existing rows read false, no UPDATE), then the default
-- becomes true, so a type created later is HR-only until it is opened.
-- TABLES with a document_type_id (records, scan history, hard-copy receipts, import events, renewal submissions): their permissive
-- read policies stay byte for byte (drift tests compare them with edr_read). Each gets one RESTRICTIVE SELECT policy: admin tier,
-- or the caller's own row (doc201_caller_employee_id), or a type in the hr_only = false set. IN over the open set, so an unknown or
-- unreadable type is denied. A row with no type (the 'lesc' licence key; history rows with no type) keeps today's visibility.
-- AUDIT + SCANS (edr_audit_read, storage employee_documents_obj_select) already keep the resignation letter for the admin tier:
-- the same NOT EXISTS carve-out now also matches hr_only types, edited into the LIVE predicate (anchor found exactly once, else
-- refused; a re-run finds the edit and leaves it). In the audit policy the hr_only arm skips the caller's own rows, so the guard's
-- self arm still works (the letter arm is unchanged: admin tier only). Scans have no self arm. No restrictive policy on
-- storage.objects: it would apply to every bucket.
-- APP: service-role readers bypass RLS; the two that reach a supervisor (old-scan link, supervisor expiry digest) check hr_only
-- themselves and treat a missing column as "no HR-only types", so the app works before this file is applied.
-- LOCKS: brief ACCESS EXCLUSIVE on document_types, the five tables and the two policied tables: caps 2 s lock / 20 s transaction.
-- BACKOUT: drop the five *_hr_only_types policies; restore edr_audit_read and employee_documents_obj_select from
-- docs/rls/policies.snapshot.json at the parent commit. The column can stay (without the policies nothing reads it in the database).
-- Proof: supabase/tests/doc_register_read_scope.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  r          record;
  v_qual     text;
  v_old      constant text := $f$(dt.key = 'resignation_letter'::text)$f$;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  ALTER TABLE public.document_types ADD COLUMN IF NOT EXISTS hr_only boolean NOT NULL DEFAULT false;
  ALTER TABLE public.document_types ALTER COLUMN hr_only SET DEFAULT true;
  COMMENT ON COLUMN public.document_types.hr_only IS
    'TRUE: records, scans and history of this type are readable by HR / the admin tier only (and the guard''s own rows). New types default to TRUE; set FALSE to open a type to the in-scope supervisor and Security Assistant.';

  -- the employee-keyed tables that carry a type: narrow them, leave their permissive policies alone
  FOR r IN SELECT * FROM (VALUES
      ('employee_document_records',  'edr_hr_only_types',                        false),
      ('doc201_scan_history',        'doc201_scan_history_hr_only_types',        true),
      ('doc201_hard_copy_receipts',  'doc201_hard_copy_receipts_hr_only_types',  true),
      ('employee_document_events',   'employee_document_events_hr_only_types',   false),
      ('doc201_renewal_submissions', 'doc201_renewal_submissions_hr_only_types', false)
    ) AS t(tbl, pol, type_nullable)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.pol, r.tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING ('
                   || '(SELECT public.is_admin_tier())'
                   || ' OR %I.employee_id = (SELECT public.doc201_caller_employee_id())'
                   || CASE WHEN r.type_nullable THEN format(' OR %I.document_type_id IS NULL', r.tbl) ELSE '' END
                   || ' OR %I.document_type_id IN (SELECT dt.id FROM public.document_types dt WHERE NOT dt.hr_only))',
                   r.pol, r.tbl, r.tbl, r.tbl);
  END LOOP;

  -- the audit trail and the scans: widen the resignation-letter carve-out to every hr_only type
  FOR r IN SELECT * FROM (VALUES
      ('public',  'employee_document_records_audit', 'edr_audit_read',
       $f$((dt.key = 'resignation_letter'::text) OR (dt.hr_only AND (employee_document_records_audit.employee_id IS DISTINCT FROM (SELECT public.doc201_caller_employee_id()))))$f$),
      ('storage', 'objects',                         'employee_documents_obj_select',
       $f$((dt.key = 'resignation_letter'::text) OR dt.hr_only)$f$)
    ) AS t(sch, tbl, pol, carve)
  LOOP
    SELECT qual INTO v_qual FROM pg_policies WHERE schemaname = r.sch AND tablename = r.tbl AND policyname = r.pol AND cmd = 'SELECT';
    IF v_qual IS NULL THEN
      RAISE EXCEPTION 'doc201 hr-only types: policy % not found', r.pol;
    END IF;
    IF position('dt.hr_only' IN v_qual) = 0 THEN
      IF (length(v_qual) - length(replace(v_qual, v_old, ''))) / length(v_old) <> 1 THEN
        RAISE EXCEPTION 'doc201 hr-only types: resignation-letter anchor not found exactly once in %', r.pol;
      END IF;
      EXECUTE format('ALTER POLICY %I ON %I.%I USING (%s)', r.pol, r.sch, r.tbl, replace(v_qual, v_old, r.carve));
    END IF;
  END LOOP;

  -- postconditions, accumulated and raised once
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'document_types'
                    AND column_name = 'hr_only' AND is_nullable = 'NO' AND column_default = 'true') THEN
    v_problems := v_problems || 'document_types.hr_only is not NOT NULL DEFAULT true'::text;
  END IF;
  FOR r IN SELECT * FROM (VALUES
      ('employee_document_records', 'edr_hr_only_types'), ('doc201_scan_history', 'doc201_scan_history_hr_only_types'),
      ('doc201_hard_copy_receipts', 'doc201_hard_copy_receipts_hr_only_types'),
      ('employee_document_events', 'employee_document_events_hr_only_types'),
      ('doc201_renewal_submissions', 'doc201_renewal_submissions_hr_only_types')
    ) AS t(tbl, pol)
  LOOP
    SELECT qual INTO v_qual FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol
       AND cmd = 'SELECT' AND permissive = 'RESTRICTIVE';
    IF v_qual IS NULL OR v_qual !~ 'is_admin_tier\(\)' OR v_qual !~ 'doc201_caller_employee_id' OR v_qual !~ 'hr_only' THEN
      v_problems := v_problems || format('restrictive hr-only rule missing on %s', r.tbl);
    END IF;
  END LOOP;
  FOR r IN SELECT * FROM (VALUES ('public', 'edr_audit_read'), ('storage', 'employee_documents_obj_select')) AS t(sch, pol)
  LOOP
    SELECT qual INTO v_qual FROM pg_policies WHERE schemaname = r.sch AND policyname = r.pol AND cmd = 'SELECT';
    IF v_qual IS NULL OR v_qual !~ 'dt\.hr_only' OR v_qual !~ 'resignation_letter' THEN
      v_problems := v_problems || format('hr-only carve-out missing in %s', r.pol);
    END IF;
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'doc201 hr-only types: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
