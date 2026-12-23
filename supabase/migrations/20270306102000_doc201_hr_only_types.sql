-- HR-only document types (owner decision 2026-12-23): the document types added from now on are readable by HR / the admin tier only,
-- plus the guard's own rows through the existing self arm. Every type that exists today keeps exactly today's read rule.
--
-- Sorts BEFORE 20270306103000_doc201_full_201_catalog on purpose: that file's plain INSERTs take the new default, so its types are
-- HR-only without naming the column.
--
-- COLUMN. document_types.hr_only boolean NOT NULL: added with DEFAULT false (existing rows read false), then the default
-- becomes true, so a type created later is HR-only until it is opened.
-- WRONG ORDER. If the catalog file ran first, the rows it inserted are set HR-only and not chased when the columns are first
-- created. They are one INSERT, so they share one created_at: the largest group sharing a created_at within its sort_order
-- 1010..2350, taken only at 20 rows or more (types made by hand never share a timestamp like that), whatever keys existed before.
-- No such group (the normal order) = nothing is touched. The first run is refused if any group of 2 or more there still has an
-- open or chased row. A re-run touches no row (a type opened since stays open).
-- HARD COPIES (owner decision 2026-12-23): originals of the new types are not chased. document_types.chase_hard_copy (existing rows
-- true, new rows false; independent of hr_only). doc201_copy_rows leaves such a paper out unless it has an active promise or
-- collected mark; p_whole_file (also on doc201_copy_status) lists everything, for the employee profile and HR's due-date dialog.
-- SUPERVISORS. For an hr_only type: no reminder notice goes to a supervisor (doc201_promise_notice_base) and a supervisor cannot be
-- named as the promiser (doc201_record_hard_copy_promise).
-- SCAN FOLDER. Storage hides an HR-only scan by its folder, so trigger zz_edr_hr_only_scan_folder refuses a record of an hr_only
-- type whose file_path is not <employee_id>/<its own type id>/<file>, and a record of any type whose file_path has another hr_only
-- type's id as its type folder (hr_only_scan_folder, 22023): once replaced, that scan would be archived under the record's open
-- type, whose history the supervisor is served. The app's reads alone miss a type change and a file attach that run together.
-- A renewals/... path never reaches a record (approval copies it into the type folder first). Checked on insert, and on update only when employee_id, document_type_id or
-- file_path changes, so an old row is never blocked on an unrelated edit. No function moves a record to another employee. zz_: it sorts after the other BEFORE triggers, so it reads their final NEW.
-- Functions are edited from their LIVE definition (each anchor found exactly once), grants restated on the two re-signed ones.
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
-- BACKOUT: DROP TRIGGER zz_edr_hr_only_scan_folder ON public.employee_document_records; DROP FUNCTION
-- public.edr_hr_only_scan_folder(); restore the four edited functions from their earlier definitions (drop the two p_whole_file
-- signatures first); drop the five *_hr_only_types policies; restore edr_audit_read and employee_documents_obj_select from
-- docs/rls/policies.snapshot.json at the parent commit. The column can stay (without the policies and the trigger nothing reads it
-- in the database).
-- Proof: supabase/tests/doc_register_read_scope.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  r          record;
  v_qual     text;
  v_old      constant text := $f$(dt.key = 'resignation_letter'::text)$f$;
  v_first    boolean;
  v_def      text;
  v_comment  text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  v_first := NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'document_types' AND column_name = 'hr_only');
  ALTER TABLE public.document_types ADD COLUMN IF NOT EXISTS hr_only boolean NOT NULL DEFAULT false;
  ALTER TABLE public.document_types ALTER COLUMN hr_only SET DEFAULT true;
  ALTER TABLE public.document_types ADD COLUMN IF NOT EXISTS chase_hard_copy boolean NOT NULL DEFAULT true;
  ALTER TABLE public.document_types ALTER COLUMN chase_hard_copy SET DEFAULT false;
  COMMENT ON COLUMN public.document_types.chase_hard_copy IS
    'TRUE: a missing original of this type is chased (Hard Copies lists, counts, exports, Bring original). FALSE (the default for new types): listed there only while HR has a due date or a collected mark on it.';
  IF v_first THEN
    UPDATE public.document_types SET hr_only = true, chase_hard_copy = false
     WHERE sort_order BETWEEN 1010 AND 2350
       AND created_at = (SELECT c.created_at FROM public.document_types c WHERE c.sort_order BETWEEN 1010 AND 2350
                          GROUP BY c.created_at HAVING count(*) >= 20 ORDER BY count(*) DESC LIMIT 1);
  END IF;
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

  -- the hard-copy projection and its paged reader gain p_whole_file (a new signature, so drop + recreate from the live definition)
  IF to_regprocedure('public.doc201_copy_rows(date, uuid, uuid[], boolean, boolean)') IS NULL THEN
    FOR r IN SELECT * FROM (VALUES
        ('public.doc201_copy_rows(date, uuid, uuid[], boolean)',
         'public.doc201_copy_rows(date, uuid, uuid[], boolean, boolean)',
         'p_include_cancelled boolean DEFAULT false)',
         'p_include_cancelled boolean DEFAULT false, p_whole_file boolean DEFAULT false)',
         ') ap ON NOT x.has_receipt',
         $b$) ap ON NOT x.has_receipt
  WHERE p_whole_file OR ap.promise_id IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.document_types ct WHERE ct.key = x.doc_key AND NOT ct.chase_hard_copy)$b$),
        ('public.doc201_copy_status(date, uuid, uuid[], text, text, integer, integer)',
         'public.doc201_copy_status(date, uuid, uuid[], text, text, integer, integer, boolean)',
         'p_offset integer DEFAULT 0)',
         'p_offset integer DEFAULT 0, p_whole_file boolean DEFAULT false)',
         'doc201_copy_rows(p_today, p_detachment_id, p_employee_ids) r',
         'doc201_copy_rows(p_today, p_detachment_id, p_employee_ids, false, p_whole_file) r')
      ) AS t(sig, newsig, a1, b1, a2, b2)
    LOOP
      v_def := pg_get_functiondef(r.sig::regprocedure);
      IF (length(v_def) - length(replace(v_def, r.a1, ''))) / length(r.a1) <> 1
         OR (length(v_def) - length(replace(v_def, r.a2, ''))) / length(r.a2) <> 1 THEN
        RAISE EXCEPTION 'doc201 hr-only types: anchor not found exactly once in %', r.sig;
      END IF;
      v_comment := obj_description(r.sig::regprocedure, 'pg_proc');
      EXECUTE format('DROP FUNCTION %s', r.sig);
      EXECUTE replace(replace(v_def, r.a1, r.b1), r.a2, r.b2);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', r.newsig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', r.newsig);
      EXECUTE format('COMMENT ON FUNCTION %s IS %L', r.newsig,
                     v_comment || ' p_whole_file also lists the types that are not chased (document_types.chase_hard_copy false) with no due date.');
    END LOOP;
  END IF;

  -- hr_only types: no supervisor reminder, no supervisor promiser (same signatures, so grants stay)
  FOR r IN SELECT * FROM (VALUES
      ('public.doc201_promise_notice_base(date, uuid[])',
       'r.promise_id, r.employee_id, r.detachment_id,',
       'r.promise_id, r.employee_id, r.document_type_id, r.detachment_id,',
       $a$ON pf.id = rt.user_id AND pf.status = 'active'$a$,
       $b$ON pf.id = rt.user_id AND pf.status = 'active'
   WHERE rt.recipient_role <> 'supervisor'
      OR NOT EXISTS (SELECT 1 FROM pr p2 JOIN public.document_types ht ON ht.id = p2.document_type_id WHERE p2.promise_id = rt.promise_id AND ht.hr_only)$b$),
      ('public.doc201_record_hard_copy_promise(uuid, text, text, date, text, uuid, uuid, uuid, uuid, uuid, date, uuid)',
       'v_chk := public.doc201_hard_copy_check_promise(',
       $b$IF p_promiser_role = 'supervisor' AND EXISTS (SELECT 1 FROM public.document_types ht WHERE ht.key = p_doc_key AND ht.hr_only) THEN
    RETURN jsonb_build_object('status', 'forbidden_promiser', 'reason', 'hr_only_type', 'promise_id', NULL, 'ledger_id', NULL);
  END IF;
  v_chk := public.doc201_hard_copy_check_promise($b$,
       NULL, NULL)
    ) AS t(sig, a1, b1, a2, b2)
  LOOP
    v_def := pg_get_functiondef(r.sig::regprocedure);
    IF position('ht.hr_only' IN v_def) = 0 THEN
      IF (length(v_def) - length(replace(v_def, r.a1, ''))) / length(r.a1) <> 1
         OR (r.a2 IS NOT NULL AND (length(v_def) - length(replace(v_def, r.a2, ''))) / length(r.a2) <> 1) THEN
        RAISE EXCEPTION 'doc201 hr-only types: anchor not found exactly once in %', r.sig;
      END IF;
      v_def := replace(v_def, r.a1, r.b1);
      IF r.a2 IS NOT NULL THEN v_def := replace(v_def, r.a2, r.b2); END IF;
      EXECUTE v_def;
    END IF;
  END LOOP;

  -- a scan in an HR-only type's folder stays with that type, and an HR-only record's scan stays in its own (header: SCAN FOLDER). DEFINER: the type lookup ignores the caller's RLS.
  CREATE OR REPLACE FUNCTION public.edr_hr_only_scan_folder()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id AND NEW.document_type_id IS NOT DISTINCT FROM OLD.document_type_id
         AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path THEN
        RETURN NEW;
      END IF;
    END IF;
    IF NEW.file_path IS NOT NULL AND (
         (EXISTS (SELECT 1 FROM public.document_types t WHERE t.id = NEW.document_type_id AND t.hr_only)
          AND NEW.file_path !~ ('^' || NEW.employee_id || '/' || NEW.document_type_id || '/[^/]+$'))
         -- compared as text, so a folder that is not a uuid is simply no type's id
         OR EXISTS (SELECT 1 FROM public.document_types t WHERE t.hr_only AND t.id IS DISTINCT FROM NEW.document_type_id
                     AND t.id::text = lower(split_part(NEW.file_path, '/', 2)))) THEN
      RAISE EXCEPTION 'hr_only_scan_folder' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION public.edr_hr_only_scan_folder() FROM PUBLIC, anon, authenticated, service_role;
  CREATE OR REPLACE TRIGGER zz_edr_hr_only_scan_folder
    BEFORE INSERT OR UPDATE ON public.employee_document_records
    FOR EACH ROW EXECUTE FUNCTION public.edr_hr_only_scan_folder();

  -- postconditions, accumulated and raised once
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'document_types'
                    AND column_name = 'chase_hard_copy' AND is_nullable = 'NO' AND column_default = 'false') THEN
    v_problems := v_problems || 'document_types.chase_hard_copy is not NOT NULL DEFAULT false'::text;
  END IF;
  -- independent of the UPDATE's choice of group: rows made together must all be HR-only and not chased
  IF v_first AND EXISTS (SELECT 1 FROM public.document_types WHERE sort_order BETWEEN 1010 AND 2350
                          GROUP BY created_at HAVING count(*) >= 2 AND bool_or(NOT hr_only OR chase_hard_copy)) THEN
    v_problems := v_problems || 'a catalog type present before this file is open or chased'::text;
  END IF;
  FOR r IN SELECT * FROM (VALUES
      ('public.doc201_copy_rows(date, uuid, uuid[], boolean, boolean)', 'chase_hard_copy', true),
      ('public.doc201_copy_status(date, uuid, uuid[], text, text, integer, integer, boolean)', 'p_whole_file', true),
      ('public.doc201_promise_notice_base(date, uuid[])', 'ht.hr_only', false),
      ('public.doc201_record_hard_copy_promise(uuid, text, text, date, text, uuid, uuid, uuid, uuid, uuid, date, uuid)', 'ht.hr_only', false)
    ) AS t(sig, needle, session_exec)
  LOOP
    IF to_regprocedure(r.sig) IS NULL OR position(r.needle IN pg_get_functiondef(to_regprocedure(r.sig))) = 0 THEN
      v_problems := v_problems || format('edit missing in %s', r.sig);
    ELSIF has_function_privilege('anon', r.sig, 'EXECUTE') OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE')
       OR has_function_privilege('authenticated', r.sig, 'EXECUTE') <> r.session_exec THEN
      v_problems := v_problems || format('grants changed on %s', r.sig);
    END IF;
  END LOOP;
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
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.employee_document_records'::regclass
                    AND tg.tgname = 'zz_edr_hr_only_scan_folder' AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
    v_problems := v_problems || 'trigger zz_edr_hr_only_scan_folder is not enabled'::text;
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = 'public.edr_hr_only_scan_folder()'::regprocedure)
     OR has_function_privilege('anon', 'public.edr_hr_only_scan_folder()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.edr_hr_only_scan_folder()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.edr_hr_only_scan_folder()', 'EXECUTE') THEN
    v_problems := v_problems || 'edr_hr_only_scan_folder must be DEFINER with a pinned search_path and EXECUTE closed'::text;
  END IF;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'doc201 hr-only types: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
