-- Closing a document type to HR only must not leave its scans readable (issue #399).
--
-- WHY. document_types.hr_only hides a type's scans by their FOLDER only: storage policy employee_documents_obj_select matches segment
-- 2 of the object name to an hr_only type id. zz_edr_hr_only_scan_folder (20270306102000) holds the folder rule when a RECORD is
-- written; nothing checked it when a TYPE is flipped to hr_only, so a scan moved earlier between two open types stayed readable by
-- the in-scope supervisor after its type was closed.
--
-- REFUSED (22023 hr_only_type_open_scans; DETAIL carries counts only, no ids or paths) when hr_only goes false -> true and any of
-- these is not zero:
--   records_outside_folder   records of the type whose scan is not <employee_id>/<type id>/<file>
--   other_records_in_folder  records of another type whose scan is in this type's folder (once replaced it is archived under the
--                            open type)
--   history_outside_folder   old scans of the type outside its own folder, not yet purged
--   renewal_submissions      renewal submissions of the type: their scans are renewals/<employee_id>/<doc key>/<file>, which the
--                            storage rule never matches to a type
--   other_history_in_folder  old scans of another type in this type's folder, not yet purged: getScanHistoryUrl
--                            (lib/doc201/copy-actions.ts) checks only the history row's own type, so a supervisor would still be
--                            served the file
-- Opening a type and every other update are not checked.
--
-- CONCURRENCY (two sessions). The function takes SHARE on the three tables before it counts. A save that moves a record into this
-- type, or attaches a scan, holds ROW EXCLUSIVE until it commits: the close waits, then counts it. A save that starts after the lock
-- waits for the close to commit, then meets the closed type in edr_hr_only_scan_folder (VOLATILE, so it reads a fresh snapshot).
-- A lock timeout or deadlock aborts one side, which is retried.
--
-- NO DATA CHANGE. On 2026-12-28 production had no record and no old scan out of place, and no HR-only type had a renewal submission.
-- LOCKS: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on document_types: caps 2 s lock / 20 s transaction.
-- BACKOUT: DROP TRIGGER zz_dt_close_scan_check ON public.document_types; DROP FUNCTION public.document_types_close_scan_check();
-- Proof: supabase/tests/doc_register_read_scope.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  v_fn       constant text := 'public.document_types_close_scan_check()';
  r          text;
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
    SELECT count(*) INTO v_renewals FROM public.doc201_renewal_submissions s WHERE s.document_type_id = NEW.id;

    IF v_records + v_other_records + v_history + v_renewals + v_other_history > 0 THEN
      RAISE EXCEPTION 'hr_only_type_open_scans' USING ERRCODE = '22023',
        DETAIL = format('records_outside_folder=%s other_records_in_folder=%s history_outside_folder=%s renewal_submissions=%s other_history_in_folder=%s',
                        v_records, v_other_records, v_history, v_renewals, v_other_history),
        HINT = 'Move each record''s scan into its own type''s folder first, then purge the old scans left behind (history cannot be moved). Renewal scans need the storage read rule extended first.';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION public.document_types_close_scan_check() FROM PUBLIC, anon, authenticated, service_role;
  COMMENT ON FUNCTION public.document_types_close_scan_check() IS
    'BEFORE UPDATE on document_types, hr_only false -> true (20270311110000): refuses (22023 hr_only_type_open_scans) while a scan of the type, or one in its folder, would stay readable outside HR. SECURITY DEFINER: the counts ignore the caller''s RLS.';
  -- no column list: a BEFORE trigger that sets hr_only would slip past one
  CREATE OR REPLACE TRIGGER zz_dt_close_scan_check
    BEFORE UPDATE ON public.document_types
    FOR EACH ROW WHEN (NEW.hr_only AND NOT OLD.hr_only)
    EXECUTE FUNCTION public.document_types_close_scan_check();

  -- postconditions, accumulated and raised once
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.document_types'::regclass
                    AND tg.tgname = 'zz_dt_close_scan_check' AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
    v_problems := v_problems || 'trigger zz_dt_close_scan_check is not enabled'::text;
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=5s']
            FROM pg_proc p WHERE p.oid = v_fn::regprocedure) THEN
    v_problems := v_problems || 'document_types_close_scan_check must be DEFINER with search_path and lock_timeout set'::text;
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(r, v_fn, 'EXECUTE') THEN
      v_problems := v_problems || format('%s can execute %s', r, v_fn);
    END IF;
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'doc201 close-type scan check: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
