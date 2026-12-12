-- Resignation records PR 2, part 1 (#2607, follow-up #2733): a scan written onto a letter is checked for liveness INSIDE the write.
--
-- WHY. The app checks liveness (withLetterLiveness) and then updates the file columns in a second statement. A guard's exit can commit between
-- the two: the epoch moves (the document generation does not), so the file lands on a letter that just stopped being live. The same
-- per-employee advisory lock the exit takes (resignation_lock) now serialises the two inside one statement: the exit holds it from its status
-- trigger until commit, so a file write either runs first (the exit then waits) or waits for the exit and is refused.
--
-- WHAT. edr_resignation_scan_live: BEFORE INSERT OR UPDATE OF file_path on employee_document_records. For a letter row that is INSERTED with a
-- scan, or whose file_path changes to a non-null value: advisory lock (lock order: employee row -> letter row [this UPDATE holds it] -> advisory), then the liveness of the row AS
-- NEW (the filing trigger edr_resignation_filing fires first, alphabetically, so an edit that also files a new last day is judged after it).
-- Not live -> 'resignation_letter_not_live' (22023). Clearing a scan and every other type pass untouched. The INSERT is covered too: the filing trigger
-- accepts a letter for a guard who has already left (a historical entry); it is never live, so it can be recorded but cannot carry a scan.
-- DEFINER: it takes the internal lock function and reads the epoch table. Closed to everyone but the owner (trigger only).
--
-- BACKOUT: DROP TRIGGER edr_resignation_scan_live ON public.employee_document_records (the app's own pre-check still runs).
-- Proven in scripts/sql-arms/20270112100200-resignation-attach-race.mjs.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.edr_resignation_scan_live()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_live boolean;
BEGIN
  IF NEW.file_path IS NULL OR (TG_OP = 'UPDATE' AND NEW.file_path IS NOT DISTINCT FROM OLD.file_path) THEN RETURN NEW; END IF;
  IF NEW.document_type_id IS DISTINCT FROM public.resignation_letter_type_id() THEN RETURN NEW; END IF;
  PERFORM public.resignation_lock(NEW.employee_id);
  -- a new statement after the lock wait: it sees an exit that committed while this write waited
  SELECT public.resignation_filing_live(NEW) INTO v_live;
  IF v_live IS NOT TRUE THEN
    RAISE EXCEPTION 'resignation_letter_not_live' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS edr_resignation_scan_live ON public.employee_document_records;
CREATE TRIGGER edr_resignation_scan_live
  BEFORE INSERT OR UPDATE OF file_path ON public.employee_document_records
  FOR EACH ROW EXECUTE FUNCTION public.edr_resignation_scan_live();

REVOKE ALL ON FUNCTION public.edr_resignation_scan_live() FROM PUBLIC, anon, authenticated, service_role;

DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.employee_document_records'::regclass
                   AND tg.tgname = 'edr_resignation_scan_live' AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
    RAISE EXCEPTION 'resignation scan guard: trigger edr_resignation_scan_live is not enabled';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = 'public.edr_resignation_scan_live()'::regprocedure) THEN
    RAISE EXCEPTION 'resignation scan guard: must be SECURITY DEFINER with a pinned search_path';
  END IF;
  IF has_function_privilege('anon', 'public.edr_resignation_scan_live()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.edr_resignation_scan_live()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.edr_resignation_scan_live()', 'EXECUTE') THEN
    RAISE EXCEPTION 'resignation scan guard: EXECUTE must be closed';
  END IF;
END
$post$;
