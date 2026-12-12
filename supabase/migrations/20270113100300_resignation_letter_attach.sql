-- Resignation records PR 3a, part 1 (#2607 part 3, follow-up #2765): the letter scan attach takes the shared lock order.
--
-- WHY. The app's letter attach was a plain `UPDATE employee_document_records SET file_path … WHERE id = …` through PostgREST. That statement
-- locks the RECORD row first and only then, inside the scan-liveness trigger (edr_resignation_scan_live, 20270112100200), takes the per-employee
-- advisory lock (resignation_lock). Every other letter writer goes employee row -> advisory -> record row (doc201_manual_record_write_as,
-- 20270108100300). Two sessions on one letter, a wrapper edit holding the advisory lock and a raw attach holding the record row, wait on each
-- other: 40P01 (deadlock detected). Nothing is half-written (Postgres aborts one side), but the attach fails with a deadlock instead of
-- answering "the letter changed".
--
-- WHAT. public.doc201_letter_attach_file(p_record_id, p_employee_id, p_file, p_expected_generation, p_expected_filing_id, p_actor) RETURNS text, the one writer of a
-- letter's scan columns: employee row FOR KEY SHARE (gone -> 'not_found') -> a plain read of the record (another employee's id -> 'not_found',
-- not the letter -> 'not_letter') -> resignation_lock -> ONE UPDATE of the five file columns, keyed on the record, the employee, the letter type
-- and (when given) the generation the caller saw; 0 rows -> 'stale'. The filing the caller saw (p_expected_filing_id, required) is checked under the lock: another filing -> 'stale'. The UPDATE still fires edr_resignation_scan_live, which refuses a scan for
-- a letter that is not live (22023 resignation_letter_not_live); that raise passes through. Order: employee row -> advisory -> record row, the
-- same as the wrapper, so the inversion is closed for the app path.
--   RESIDUAL: a raw SQL `UPDATE … SET file_path` outside this writer (owner SQL, a migration) keeps record row -> advisory; 40P01 at worst,
--   nothing half-written.
--
-- p_file carries exactly file_path, file_name, file_size, mime_type (anything else: 22023). DEFINER (it takes the internal lock function and
-- writes a table the service role may write directly today), pinned search_path, lock_timeout 10s, service role only.
-- COMMENT ON FUNCTION edr_resignation_scan_live restates the corrected lock order (the merged file's header said "employee row -> letter row
-- -> advisory" for its own write; a merged migration is never edited).
--
-- BACKOUT: DROP FUNCTION public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid); revert the app's letter branch of attachDocumentFile.
-- Proven in supabase/tests/resignation_filing.test.sql (A1-A6) and scripts/sql-arms/20270112100200-resignation-attach-race.mjs (b1, b2, cb1).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.doc201_letter_attach_file(
  p_record_id uuid, p_employee_id uuid, p_file jsonb, p_expected_generation uuid, p_expected_filing_id uuid, p_actor uuid
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
DECLARE
  v_letter    uuid := public.resignation_letter_type_id();
  v_rec_emp   uuid;
  v_rec_type  uuid;
  v_rows      integer;
  v_filing    uuid;
BEGIN
  IF p_file IS NULL OR jsonb_typeof(p_file) IS DISTINCT FROM 'object'
     OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_file) k) IS DISTINCT FROM ARRAY['file_name', 'file_path', 'file_size', 'mime_type'] THEN
    RAISE EXCEPTION 'resignation_attach_bad_file' USING ERRCODE = '22023';
  END IF;

  -- employee row FIRST (KEY SHARE conflicts only with an employee delete / key change, never with a status UPDATE)
  PERFORM 1 FROM public.employees e WHERE e.id = p_employee_id FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  SELECT r.employee_id, r.document_type_id INTO v_rec_emp, v_rec_type FROM public.employee_document_records r WHERE r.id = p_record_id;
  IF NOT FOUND OR v_rec_emp IS DISTINCT FROM p_employee_id THEN RETURN 'not_found'; END IF;
  IF v_letter IS NULL OR v_rec_type IS DISTINCT FROM v_letter THEN RETURN 'not_letter'; END IF;

  PERFORM public.resignation_lock(p_employee_id);

  -- liveness is judged here, under the lock, for every call: edr_resignation_scan_live returns early when file_path is unchanged (a same-path retry)
  IF (SELECT public.resignation_filing_live(r) FROM public.employee_document_records r WHERE r.id = p_record_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'resignation_letter_not_live' USING ERRCODE = '22023';
  END IF;

  -- the scan was uploaded for ONE filing: a rehire plus a re-save of the same future last day mints a new filing_id on the SAME record without moving
  -- its generation, so the generation alone cannot tell the old filing from the new one. No filing id seen, or another one now = stale, never a blind write.
  SELECT r.filing_id INTO v_filing FROM public.employee_document_records r WHERE r.id = p_record_id;
  IF p_expected_filing_id IS NULL OR v_filing IS DISTINCT FROM p_expected_filing_id THEN RETURN 'stale'; END IF;

  UPDATE public.employee_document_records r
     SET file_path       = p_file->>'file_path',
         file_name       = p_file->>'file_name',
         file_size       = (p_file->>'file_size')::integer,
         mime_type       = p_file->>'mime_type',
         updated_at      = now(),
         updated_by      = p_actor,
         file_generation = p_expected_generation
   WHERE r.id = p_record_id AND r.employee_id = p_employee_id AND r.document_type_id = v_letter
     AND (p_expected_generation IS NULL OR r.generation = p_expected_generation);
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN CASE WHEN v_rows = 1 THEN 'written' ELSE 'stale' END;
END
$$;

COMMENT ON FUNCTION public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid) IS
  'The one writer of a resignation letter''s scan columns (#2765): employee row (KEY SHARE) -> advisory lock -> one UPDATE of the record, keyed on the employee, the letter type and the generation the caller saw. Answers written | stale | not_found | not_letter; a letter that is not live raises resignation_letter_not_live (22023) from edr_resignation_scan_live. Service role only.';

COMMENT ON FUNCTION public.edr_resignation_scan_live() IS
  'BEFORE INSERT OR UPDATE OF file_path on employee_document_records (20270112100200, #2733): a letter scan is judged for liveness under the per-employee advisory lock. Lock order of the app writers: employee row -> advisory lock -> record row (doc201_manual_record_write_as, doc201_letter_attach_file); a raw UPDATE of file_path outside them takes record row -> advisory (40P01 at worst, nothing half-written).';

REVOKE ALL ON FUNCTION public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid) TO service_role;

DO $post$
BEGIN
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public', 'lock_timeout=10s']
            FROM pg_proc p WHERE p.oid = 'public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'letter attach writer: must be SECURITY DEFINER with search_path and lock_timeout pinned';
  END IF;
  IF has_function_privilege('anon', 'public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'letter attach writer: EXECUTE must be service_role only';
  END IF;
END
$post$;
