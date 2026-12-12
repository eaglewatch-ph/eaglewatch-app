-- pipeline: apply-after-deploy
-- doc201_month_end_list: a transferred guard's renewed document is no longer reported as outstanding to the supervisor of the OLD detachment (#2980).
-- (apply-after-deploy: the deployed app's row reader rejects an unknown today_kind, so the function must not return 'moved' before the new app is live.)
--
-- WHY. The month-end items are scoped by the detachment they were saved under; the live document record the page reads for "today" follows the guard's
-- CURRENT detachment since edr_read became detachment-scoped (20270117120500). A supervisor of the old detachment therefore read the saved item but not the
-- renewed record: the lateral came back empty, today_kind fell to 'outstanding', and the row appeared under the Today filter "outstanding".
--
-- WHAT. (1) public.doc201_caller_reads_guard_docs(p_guard): whether the caller's read scope (the LIVE edr_read predicate, copied from pg_policies so the two cannot
-- drift) covers a guard's document records: the admin tier, a supervisor / SA linked to the guard's CURRENT detachment or client, and the guard themself; plus a caller
-- that bypasses RLS altogether (the service role, the owner: row_security_active() is false for it, and such a caller reads every record). It answers
-- from the guard, never from a row, so a transferred guard whose record was DELETED is still in an admin's scope and that admin sees 'outstanding', not 'moved'.
-- (2) CREATE OR REPLACE of doc201_month_end_list with the 20261220100000 body plus one today_kind, 'moved': a non-LESC document of a guard whose documents the caller
-- cannot read while the guard's current detachment differs from the saved one (the expiry itself can be NULL). Precedence: deleted >
-- left > moved > pending > renewed > outstanding. 'moved' is not 'outstanding', so the outstanding filter drops it; today_det_id / today_det_name still show where
-- the guard is now. LESC is unchanged (it reads employees.license_expiry_date). Signature, SECURITY INVOKER, SET search_path, REVOKE and GRANT are the original's.
-- No table, policy or grant changes. BACKOUT: re-apply the function from 20261220100000_doc201_month_end_list.sql (the TS side then rejects nothing: it only gains a kind).
-- Proof: supabase/tests/doc201_month_end_list.test.sql (7ae, 7ah-7aj).

-- The caller's read scope over one guard's document records = the edr_read predicate with the row's employee_id replaced by p_guard. The body is taken from the LIVE policy
-- (no second copy to drift); the counted replace refuses to build a function that never mentions its argument. SECURITY INVOKER: the predicate reads profiles, employees,
-- detachment_supervisors ... as the caller exactly as the policy does, so for any caller it answers what the policy would answer for a row of that guard.
DO $fn$
DECLARE
  v_qual text;
  v_old  constant text := 'employee_document_records.employee_id';
  -- the policy's own-row arm is printed unqualified (the table is the only relation there): a bare employee_id, not preceded by a dot, quote or word character
  v_bare constant text := '(^|[^.\w"])employee_id\M';
BEGIN
  SELECT p.qual INTO v_qual FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = 'employee_document_records' AND p.policyname = 'edr_read';
  IF v_qual IS NULL THEN
    RAISE EXCEPTION 'doc201_caller_reads_guard_docs: edr_read policy not found';
  END IF;
  IF (length(v_qual) - length(replace(v_qual, v_old, ''))) / length(v_old) = 0 THEN
    RAISE EXCEPTION 'doc201_caller_reads_guard_docs: edr_read does not mention %', v_old;
  END IF;
  v_qual := replace(v_qual, v_old, 'p_guard');
  IF (SELECT count(*) FROM regexp_matches(v_qual, v_bare, 'g')) <> 1 THEN
    RAISE EXCEPTION 'doc201_caller_reads_guard_docs: edr_read own-row arm (a bare employee_id) not found exactly once';
  END IF;
  v_qual := regexp_replace(v_qual, v_bare, '\1p_guard', 'g');
  -- the RLS-bypass arm (same pattern as doc201_copy_audience_all, 20270117120500): the policy's own identity checks (auth.uid(), is_admin_tier()) mean nothing to a caller RLS does not apply to
  EXECUTE 'CREATE OR REPLACE FUNCTION public.doc201_caller_reads_guard_docs(p_guard uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $b$ SELECT NOT (SELECT row_security_active(''public.employee_document_records''::regclass)) OR COALESCE('
       || v_qual || ', false) $b$';
END
$fn$;
COMMENT ON FUNCTION public.doc201_caller_reads_guard_docs(uuid) IS
  'Whether the caller may read the document records of guard p_guard: the live edr_read predicate (copied from pg_policies by 20270119120000) evaluated for p_guard instead of a row, or true for a caller that bypasses RLS. SECURITY INVOKER, so it answers for the caller. Used by doc201_month_end_list to tell "the caller cannot read this guard" from "the guard has no record".';
REVOKE ALL ON FUNCTION public.doc201_caller_reads_guard_docs(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_caller_reads_guard_docs(uuid) TO authenticated, service_role;

-- The page's read: the saved columns of one month plus today's live status per row, in ONE call (filters, paging and the Today filter happen here, before limit/offset).
-- SECURITY INVOKER: the items RLS above decides which rows the caller sees; today's employees are read as the caller too (active users read employees), so a
-- supervisor sees 'deleted' only for a guard whose employees row is really gone. Today's document records are read as the caller too, and edr_read (20270117120500)
-- scopes them to the guard's CURRENT detachment, while the saved items are scoped to the detachment they were SAVED under: a supervisor of the old detachment of a
-- transferred guard reads the item but NOT the guard's current record. That is 'moved' (#2980), never 'outstanding': the supervisor cannot tell whether the
-- document was renewed, and the guard's new detachment owns it from here on.
-- today_kind (same order as lib/doc201/month-end-list.ts todayStatus): deleted (no employees row) > left (terminal status) > moved (a non-LESC document whose current
-- records the caller's read scope does not cover (doc201_caller_reads_guard_docs, a scope question, not row presence; the cheap detachment test runs first so the scope body is evaluated only for transferred guards) AND the guard is at another detachment than the saved one) > pending (a renewal awaits verification now) > renewed (the current expiry
-- is after the saved outstanding_expiry AND not before p_today) > outstanding. LESC reads employees.license_expiry_date (readable by every active user, so never moved)
-- and the security_license record's pending renewal. today_valid_to is set only for renewed. today_det_id / today_det_name = where the guard is now (NULL when deleted),
-- also for moved.
CREATE OR REPLACE FUNCTION public.doc201_month_end_list(
  p_month date,
  p_today date,
  p_docs text[] DEFAULT NULL,
  p_detachment_id uuid DEFAULT NULL,
  p_q text DEFAULT NULL,
  p_today_filter text DEFAULT 'all',
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0
)
RETURNS TABLE(
  employee_id uuid, guard_name text, employee_no text, detachment_id uuid, detachment_name text, doc_key text,
  record_id uuid, outstanding_expiry date, proof text, event_id uuid, pending_renewal boolean,
  today_kind text, today_valid_to date, today_det_id uuid, today_det_name text, total_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'doc201_month_end_list: p_today is required' USING ERRCODE = '22023';
  END IF;
  IF p_today_filter IS NULL OR p_today_filter NOT IN ('all', 'outstanding') THEN
    RAISE EXCEPTION 'doc201_month_end_list: p_today_filter must be all or outstanding' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT i.employee_id, i.guard_name, i.employee_no, i.detachment_id, i.detachment_name, i.doc_key, i.record_id,
           i.outstanding_expiry, i.proof, i.event_id, i.pending_renewal,
           CASE
             WHEN e.id IS NULL THEN 'deleted'
             WHEN e.status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') THEN 'left'
             WHEN i.doc_key <> 'lesc' AND e.detachment_id IS DISTINCT FROM i.detachment_id AND NOT public.doc201_caller_reads_guard_docs(i.employee_id) THEN 'moved'
             WHEN cur.pending IS TRUE THEN 'pending'
             WHEN (CASE WHEN i.doc_key = 'lesc' THEN e.license_expiry_date ELSE cur.rec_expiry END) >= p_today
              AND (i.outstanding_expiry IS NULL
                   OR (CASE WHEN i.doc_key = 'lesc' THEN e.license_expiry_date ELSE cur.rec_expiry END) > i.outstanding_expiry) THEN 'renewed'
             ELSE 'outstanding'
           END AS today_kind,
           e.license_expiry_date AS lesc_expiry,
           cur.rec_expiry AS rec_expiry,
           e.detachment_id AS now_det_id,
           td.name AS now_det_name
    FROM public.doc201_expired_history_items i
    LEFT JOIN public.employees e ON e.id = i.employee_id
    LEFT JOIN public.detachments td ON td.id = e.detachment_id
    LEFT JOIN LATERAL (
      SELECT r.expiry_date AS rec_expiry, (r.pending_renewal_id IS NOT NULL) AS pending
      FROM public.employee_document_records r
      JOIN public.document_types dt ON dt.id = r.document_type_id
      WHERE r.employee_id = i.employee_id
        AND dt.key = CASE WHEN i.doc_key = 'lesc' THEN 'security_license' ELSE i.doc_key END
      LIMIT 1
    ) cur ON true
    WHERE i.month = p_month
      AND (p_docs IS NULL OR i.doc_key = ANY (p_docs))
      AND (p_detachment_id IS NULL OR i.detachment_id = p_detachment_id)
      AND (nullif(btrim(p_q), '') IS NULL
           OR strpos(lower(i.guard_name), lower(btrim(p_q))) > 0
           OR strpos(lower(coalesce(i.employee_no, '')), lower(btrim(p_q))) > 0)
  )
  SELECT b.employee_id, b.guard_name, b.employee_no, b.detachment_id, b.detachment_name, b.doc_key, b.record_id,
         b.outstanding_expiry, b.proof, b.event_id, b.pending_renewal,
         b.today_kind,
         CASE WHEN b.today_kind = 'renewed' THEN (CASE WHEN b.doc_key = 'lesc' THEN b.lesc_expiry ELSE b.rec_expiry END) END,
         b.now_det_id, b.now_det_name,
         count(*) OVER ()
  FROM base b
  WHERE p_today_filter = 'all' OR b.today_kind = 'outstanding'
  ORDER BY b.detachment_name NULLS LAST, b.guard_name, b.employee_id, b.doc_key
  LIMIT least(greatest(coalesce(p_limit, 10), 1), 1000)
  OFFSET greatest(coalesce(p_offset, 0), 0);
END
$$;

COMMENT ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) IS
  'The month-end list page read: the saved rows of p_month (RLS of doc201_expired_history_items applies) filtered by doc keys / detachment / guard-name-or-number search, each with today''s live status (today_kind deleted | left | moved | pending | renewed | outstanding, as of p_today), ordered detachment_name NULLS LAST, guard_name, employee_id, doc_key. p_today_filter = outstanding keeps only today_kind outstanding (never moved) BEFORE limit / offset; total_count = count(*) OVER () of the filtered set (it is absent on an empty page); p_limit is clamped to 1..1000.';

REVOKE ALL ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_month_end_list(date, date, text[], uuid, text, text, integer, integer) TO authenticated, service_role;
