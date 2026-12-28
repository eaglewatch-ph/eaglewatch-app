-- Closing a document type to HR only must not leave its scans readable (issue #399).
--
-- WHY. document_types.hr_only hides a type's scans by their FOLDER only: storage policy employee_documents_obj_select matches segment
-- 2 of the object name to an hr_only type id. zz_edr_hr_only_scan_folder (20270306102000) holds the folder rule when a RECORD is
-- written; nothing checked it when a TYPE is flipped to hr_only, so a scan moved earlier between two open types stayed readable by
-- the in-scope supervisor after its type was closed.
--
-- RENEWAL SCANS are renewals/<employee_id>/<doc key>/<file> (the licence, key security_license, is filed as lesc): segment 2 is the
-- guard, not the type, so the policy hid none of them. One filed AFTER a close still lands there, so the read rule itself is widened:
-- the carve-out for HR-only types and the resignation letter also matches segment 1 = renewals with segment 3 equal to
-- the type's key, both lower-cased (the catalog accepts capitals). It covers old and new renewals, and the moment between upload and submit. Edited into the LIVE predicate (anchor
-- found exactly once, else refused; a re-run finds the edit and leaves it). The admin-tier arm, the supervisor / SA scope and every
-- open type are unchanged.
--
-- REFUSED (22023 document_type_key_locked) when the key of ANY type changes, open or closed: renewal folders carry the key, and an
-- uploaded, not yet submitted scan has no row to count, so after a rename (even one made before the close) the read rule would miss it.
-- REFUSED (22023 hr_only_type_open_scans; DETAIL carries counts only, no ids or paths) when hr_only goes false -> true and any of these
-- is not zero:
--   records_outside_folder   records of the type whose scan is not <employee_id>/<type id>/<file>
--   other_records_in_folder  records of another type whose scan is in this type's folder (once replaced it is archived under the
--                            open type)
--   history_outside_folder   old scans of the type outside its own folder, not yet purged
--   renewals_outside_folder  renewal submissions of the type whose scan is not renewals/<employee_id>/<doc key, or lesc>/<file>:
--                            the widened read rule would not hide it
--   other_history_in_folder  old scans of another type in this type's folder, not yet purged: getScanHistoryUrl
--                            (lib/doc201/copy-actions.ts) checks only the history row's own type, so a supervisor would still be
--                            served the file
-- Opening a type, and any update that neither closes it nor changes its key, is not checked.
--
-- ISOLATION. A close is refused (22023 hr_only_close_needs_read_committed) unless the transaction is READ COMMITTED: an older snapshot
-- would miss a move that committed after it. Both folder triggers, on records (with a scan) and on renewal submissions, refuse likewise
-- (22023 hr_only_scan_folder_needs_read_committed): an older snapshot would still see an open type. An update that changes none of
-- employee_id, document_type_id and file_path is not checked.
--
-- WRITES AFTER A CLOSE. Records: zz_edr_hr_only_scan_folder, whose function is re-created here with the isolation refusal (nothing else
-- changes). Renewals: zz_drs_hr_only_scan_folder on doc201_renewal_submissions (its twin) refuses
-- (22023 hr_only_scan_folder) a submission of an hr_only type whose file_path is not renewals/<employee_id>/<doc key, or lesc>/<file>:
-- the same path rule as renewals_outside_folder. Checked on insert, and on update only when employee_id, document_type_id or
-- file_path changes, so a status change of an older row is never blocked.
--
-- CONCURRENCY (two sessions). The function takes SHARE on the three tables before it counts. A save that moves a record into this
-- type, or attaches a scan, holds ROW EXCLUSIVE until it commits: the close waits, then counts it. A save that starts after the lock
-- waits for the close to commit, then meets the closed type in edr_hr_only_scan_folder (VOLATILE and READ COMMITTED only, so it reads
-- a fresh snapshot).
-- A lock timeout or deadlock aborts one side, which is retried.
--
-- NO DATA CHANGE. On 2026-12-28 production had no record and no old scan out of place, and no HR-only type had a renewal submission.
-- LOCKS: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on document_types and doc201_renewal_submissions and ALTER POLICY a brief ACCESS
-- EXCLUSIVE on storage.objects: caps 2 s lock / 20 s transaction.
-- BACKOUT: DROP TRIGGER zz_dt_close_scan_check ON public.document_types; DROP FUNCTION public.document_types_close_scan_check();
-- DROP TRIGGER zz_drs_hr_only_scan_folder ON public.doc201_renewal_submissions; DROP FUNCTION public.doc201_renewal_hr_only_scan_folder();
-- restore the body of public.edr_hr_only_scan_folder() from 20270306102000; restore employee_documents_obj_select from
-- docs/rls/policies.snapshot.json at the parent commit.
-- Proof: supabase/tests/doc_register_read_scope.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  v_fn       constant text := 'public.document_types_close_scan_check()';
  v_drs_fn   constant text := 'public.doc201_renewal_hr_only_scan_folder()';
  v_edr_fn   constant text := 'public.edr_hr_only_scan_folder()';
  f          text;
  r          text;
  v_qual     text;
  v_old      constant text := $f$((dt.id)::text = (storage.foldername(objects.name))[2])$f$;
  v_new      constant text := $f$(((dt.id)::text = (storage.foldername(objects.name))[2]) OR (((storage.foldername(objects.name))[1] = 'renewals'::text) AND (lower((storage.foldername(objects.name))[3]) = CASE WHEN (dt.key = 'security_license'::text) THEN 'lesc'::text ELSE lower(dt.key) END)))$f$;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  -- DEFINER: the counts must see every row, whatever the caller's RLS shows
  CREATE OR REPLACE FUNCTION public.document_types_close_scan_check()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $fn$
  DECLARE
    v_records       bigint;
    v_other_records bigint;
    v_history       bigint;
    v_renewals      bigint;
    v_other_history bigint;
  BEGIN
    -- any type: its renewal folder carries the key, and an uploaded, not yet submitted scan has no row to count
    IF NEW.key IS DISTINCT FROM OLD.key THEN
      RAISE EXCEPTION 'document_type_key_locked' USING ERRCODE = '22023';
    END IF;
    -- an older snapshot would miss a move that committed after it
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'hr_only_close_needs_read_committed' USING ERRCODE = '22023';
    END IF;
    -- before the counts: a save in flight that moves a record into this type either commits first and is counted below, or waits
    -- and then meets the closed type in edr_hr_only_scan_folder
    LOCK TABLE public.employee_document_records, public.doc201_scan_history, public.doc201_renewal_submissions IN SHARE MODE;

    -- the folder rule of edr_hr_only_scan_folder, as it applies once NEW.id is HR-only
    SELECT count(*) FILTER (WHERE d.document_type_id = NEW.id AND d.file_path !~ ('^' || d.employee_id || '/' || NEW.id || '/[^/]+$')),
           count(*) FILTER (WHERE d.document_type_id IS DISTINCT FROM NEW.id AND lower(split_part(d.file_path, '/', 2)) = NEW.id::text)
      INTO v_records, v_other_records
      FROM public.employee_document_records d
     WHERE d.file_path IS NOT NULL;
    -- a purged old scan no longer has an object; a pending purge may not have removed it yet
    SELECT count(*) FILTER (WHERE h.document_type_id = NEW.id AND h.file_path !~ ('^' || h.employee_id || '/' || NEW.id || '/[^/]+$')),
           count(*) FILTER (WHERE h.document_type_id IS DISTINCT FROM NEW.id AND lower(split_part(h.file_path, '/', 2)) = NEW.id::text)
      INTO v_history, v_other_history
      FROM public.doc201_scan_history h
     WHERE h.purge_state IS DISTINCT FROM 'purged';
    -- a renewal scan in renewals/<employee_id>/<doc key>/ is hidden by the read rule; anywhere else it is not.
    -- The path rule below is the one in doc201_renewal_hr_only_scan_folder: keep the two texts identical (aliases aside).
    SELECT count(*) INTO v_renewals
      FROM public.doc201_renewal_submissions s
     WHERE s.document_type_id = NEW.id
       AND (s.file_path !~ ('^renewals/' || s.employee_id || '/[^/]+/[^/]+$')
            OR lower(split_part(s.file_path, '/', 3)) <> CASE WHEN NEW.key = 'security_license' THEN 'lesc' ELSE lower(NEW.key) END);

    IF v_records + v_other_records + v_history + v_renewals + v_other_history > 0 THEN
      RAISE EXCEPTION 'hr_only_type_open_scans' USING ERRCODE = '22023',
        DETAIL = format('records_outside_folder=%s other_records_in_folder=%s history_outside_folder=%s renewals_outside_folder=%s other_history_in_folder=%s',
                        v_records, v_other_records, v_history, v_renewals, v_other_history),
        HINT = 'Move each record''s scan into its own type''s folder first, then purge the old scans left behind (history cannot be moved).';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION public.document_types_close_scan_check() FROM PUBLIC, anon, authenticated, service_role;
  COMMENT ON FUNCTION public.document_types_close_scan_check() IS
    'BEFORE UPDATE on document_types, a key change of any type or hr_only false -> true (20270311110000): refuses the key change (22023 document_type_key_locked); refuses a close under any isolation level but read committed (22023 hr_only_close_needs_read_committed), and (22023 hr_only_type_open_scans) while a scan of the type, or one in its folder, would stay readable outside HR (renewals/<employee_id>/<doc key>/ is hidden by the read policy itself, so only a renewal scan elsewhere counts). SECURITY DEFINER: the counts ignore the caller''s RLS.';
  -- no column list: a BEFORE trigger that sets hr_only would slip past one
  CREATE OR REPLACE TRIGGER zz_dt_close_scan_check
    BEFORE UPDATE ON public.document_types
    FOR EACH ROW WHEN (NEW.key IS DISTINCT FROM OLD.key OR (NEW.hr_only AND NOT OLD.hr_only))
    EXECUTE FUNCTION public.document_types_close_scan_check();

  -- the write side of renewals_outside_folder: a submission written or repointed after the close. DEFINER: the type lookup ignores the
  -- caller's RLS; VOLATILE: a write that waited behind the close's lock reads the closed type
  CREATE OR REPLACE FUNCTION public.doc201_renewal_hr_only_scan_folder()
  RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id AND NEW.document_type_id IS NOT DISTINCT FROM OLD.document_type_id
         AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path THEN
        RETURN NEW;
      END IF;
    END IF;
    -- an older snapshot would still see an open type
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'hr_only_scan_folder_needs_read_committed' USING ERRCODE = '22023';
    END IF;
    -- The path rule below is the one in document_types_close_scan_check: keep the two texts identical (aliases aside).
    IF EXISTS (SELECT 1 FROM public.document_types t WHERE t.id = NEW.document_type_id AND t.hr_only
         AND (NEW.file_path !~ ('^renewals/' || NEW.employee_id || '/[^/]+/[^/]+$')
            OR lower(split_part(NEW.file_path, '/', 3)) <> CASE WHEN t.key = 'security_license' THEN 'lesc' ELSE lower(t.key) END)) THEN
      RAISE EXCEPTION 'hr_only_scan_folder' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION public.doc201_renewal_hr_only_scan_folder() FROM PUBLIC, anon, authenticated, service_role;
  COMMENT ON FUNCTION public.doc201_renewal_hr_only_scan_folder() IS
    'BEFORE INSERT OR UPDATE on doc201_renewal_submissions (20270311110000): refuses (22023 hr_only_scan_folder) a submission of an hr_only type whose scan is not renewals/<employee_id>/<doc key, or lesc>/<file>, the folder the read policy hides. An update is checked only when employee_id, document_type_id or file_path changes; such a write is refused unless read committed (22023 hr_only_scan_folder_needs_read_committed). SECURITY DEFINER: the type lookup ignores the caller''s RLS.';
  CREATE OR REPLACE TRIGGER zz_drs_hr_only_scan_folder
    BEFORE INSERT OR UPDATE ON public.doc201_renewal_submissions
    FOR EACH ROW EXECUTE FUNCTION public.doc201_renewal_hr_only_scan_folder();

  -- the record side (20270306102000), body unchanged but for the isolation refusal; its trigger stays
  CREATE OR REPLACE FUNCTION public.edr_hr_only_scan_folder()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id AND NEW.document_type_id IS NOT DISTINCT FROM OLD.document_type_id
         AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path THEN
        RETURN NEW;
      END IF;
    END IF;
    -- an older snapshot would still see an open type
    IF NEW.file_path IS NOT NULL AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'hr_only_scan_folder_needs_read_committed' USING ERRCODE = '22023';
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

  -- the renewal folder carries the type's KEY, not its id: widen the carve-out in the LIVE scan policy (header: RENEWAL SCANS)
  SELECT qual INTO v_qual FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'employee_documents_obj_select' AND cmd = 'SELECT';
  IF v_qual IS NULL THEN
    RAISE EXCEPTION 'doc201 close-type scan check: policy employee_documents_obj_select not found';
  END IF;
  IF position($f$'lesc'::text$f$ IN v_qual) = 0 THEN
    IF (length(v_qual) - length(replace(v_qual, v_old, ''))) / length(v_old) <> 1 THEN
      RAISE EXCEPTION 'doc201 close-type scan check: type-folder anchor not found exactly once in employee_documents_obj_select';
    END IF;
    EXECUTE format('ALTER POLICY employee_documents_obj_select ON storage.objects USING (%s)', replace(v_qual, v_old, v_new));
  END IF;

  -- postconditions, accumulated and raised once
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.document_types'::regclass
                    AND tg.tgname = 'zz_dt_close_scan_check' AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
    v_problems := v_problems || 'trigger zz_dt_close_scan_check is not enabled'::text;
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s']
            FROM pg_proc p WHERE p.oid = v_fn::regprocedure) THEN
    v_problems := v_problems || 'document_types_close_scan_check must be DEFINER with search_path and lock_timeout set'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.doc201_renewal_submissions'::regclass
                    AND tg.tgname = 'zz_drs_hr_only_scan_folder' AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
    v_problems := v_problems || 'trigger zz_drs_hr_only_scan_folder is not enabled'::text;
  END IF;
  IF NOT (SELECT p.prosecdef AND p.provolatile = 'v' AND p.proconfig @> ARRAY['search_path=public']
            FROM pg_proc p WHERE p.oid = v_drs_fn::regprocedure) THEN
    v_problems := v_problems || 'doc201_renewal_hr_only_scan_folder must be VOLATILE DEFINER with search_path set'::text;
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public']
                 AND position('hr_only_scan_folder_needs_read_committed' IN p.prosrc) > 0
            FROM pg_proc p WHERE p.oid = v_edr_fn::regprocedure) THEN
    v_problems := v_problems || 'edr_hr_only_scan_folder must be DEFINER with search_path set and refuse an older snapshot'::text;
  END IF;
  SELECT qual INTO v_qual FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'employee_documents_obj_select' AND cmd = 'SELECT';
  IF v_qual IS NULL OR v_qual !~ 'dt\.hr_only' OR position('lower((storage.foldername(objects.name))[3])' IN v_qual) = 0
     OR position('lower(dt.key)' IN v_qual) = 0 OR position($f$'lesc'::text$f$ IN v_qual) = 0 THEN
    v_problems := v_problems || 'renewal-folder carve-out missing in employee_documents_obj_select'::text;
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    FOREACH f IN ARRAY ARRAY[v_fn, v_drs_fn, v_edr_fn] LOOP
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        v_problems := v_problems || format('%s can execute %s', r, f);
      END IF;
    END LOOP;
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'doc201 close-type scan check: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
