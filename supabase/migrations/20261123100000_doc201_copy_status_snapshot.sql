-- doc201 copy status: one-statement snapshot of the whole filtered projection for the whole-projection readers (issue #1894 remainder).
--
-- WHY. The all-sites Hard copies pack and the Bring-original pack read the WHOLE hard_missing projection (every document on file; 15,929
-- rows on production, measured 2026-11-13, read-only and rolled back). They did it by paging doc201_copy_status 1000 rows at a time, and
-- every page recomputes and sorts the entire projection: an admin under RLS paid ~0.32 s per page, 16 pages ~ 5 s of database time, against
-- an 8 s statement_timeout for the `authenticated` role. Worse, the pages were separate statements, so a receipt recorded between two pages
-- could move a row across a page boundary: one row dropped, another listed twice.
--
-- WHAT. public.doc201_copy_status_snapshot(p_today, p_detachment_id, p_filter) returns the whole filtered projection as ONE jsonb array,
-- built by ONE statement: one snapshot, no page boundary, one projection computation (~1.1 s, 18.4 MB on the same measurement). Each
-- element carries exactly the 40 columns of doc201_copy_status's RETURNS TABLE, same names and types (dates as yyyy-mm-dd strings,
-- timestamps as ISO strings, bigint ids as numbers), so the app's CopyStatusRow is unchanged. Rows are ordered (employee_id, doc_key, lane),
-- which is doc201_copy_status's default order, so the snapshot equals the concatenation of its pages for the same arguments.
-- Validation and error codes are doc201_copy_status's (22023), naming this function.
--
-- SCOPE. Every caller of lib/doc201/copy-status.ts loadCopyStatusSnapshot, which is the only caller of this RPC: the Hard copies pack
-- (lib/doc201/hard-copies-load.ts), the Bring original pack (lib/doc201/bring-original-load.ts), the records scope behind the ?copy= cohort
-- on the Expiring files records page AND its CSV export (expiring-files/records-copy.ts loadCopyScope, reached from page.tsx through
-- loadCopyFilteredRecordsPage and from export-loader.ts), and the Overview Hard copies lists, outstanding and promise
-- (expiring-files/overview/hard-copy-queries.ts loadOutstandingHardCopies, loadHardCopyList). Reads that sort, limit/offset or narrow by
-- p_employee_ids (a guard-narrowed records scope) stay on the paged doc201_copy_status. SECURITY INVOKER like the rest of the projection: the
-- CALLER's RLS decides which rows exist, so a caller who cannot see a detachment gets none of its rows (never "missing" rows).
--
-- SETTINGS. SET search_path = public and SET plan_cache_mode = force_custom_plan, carried from doc201_copy_status (hard rule: every function
-- SET travels with its sibling; the custom plan matters because p_detachment_id / p_filter are skewed parameters).
--
-- DEPLOY. Migration first (production only on the owner's explicit go); then the app that calls it. Nothing existing changes.
-- BACKOUT: DROP FUNCTION public.doc201_copy_status_snapshot(date, uuid, text); only after EVERY caller listed under SCOPE is moved back to
-- the paged loader (loadAllCopyStatus). Dropping it alone breaks the Overview Hard copies lists and the Expiring files records page with
-- ?copy= (page.tsx has no catch around that read, so it would land on the error boundary), as well as both packs and the CSV export.

CREATE OR REPLACE FUNCTION public.doc201_copy_status_snapshot(
  p_today          date,
  p_detachment_id  uuid DEFAULT NULL,
  p_filter         text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_copy_status_snapshot: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_filter IS NOT NULL AND p_filter NOT IN ('hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor') THEN
    RAISE EXCEPTION 'doc201_copy_status_snapshot: unknown filter' USING ERRCODE = '22023';
  END IF;

  -- ONE statement: the filtered projection, aggregated in doc201_copy_status's default order. The explicit column list pins the 40 keys.
  RETURN (
    SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.employee_id, x.doc_key, x.lane), '[]'::jsonb)
      FROM (
        SELECT r.employee_id, r.guard_name, r.guard_code, r.detachment_id, r.detachment_name, r.document_type_id, r.doc_key, r.doc_label,
               r.record_id, r.issue_date, r.expiry_date, r.generation, r.is_expired, r.soft_state, r.hard_receipt_id, r.hard_received_on,
               r.hard_received_by, r.hard_received_by_name, r.hard_note, r.hard_stale,
               r.lane, r.submission_id, r.lane_state, r.possession, r.deadline, r.due_date, r.overdue_days, r.promise_id, r.promise_kind,
               r.promised_by, r.promise_made_at, r.promise_ledger_id, r.promise_source, r.promiser_role, r.promiser_name,
               r.promise_recorded_by, r.promise_recorded_by_name, r.collected_by_name, r.collected_on, r.promise_version_check
          FROM public.doc201_copy_rows(p_today, p_detachment_id, NULL) r
         WHERE public.doc201_copy_filter_match(p_filter, r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)
      ) x
  );
END;
$$;

COMMENT ON FUNCTION public.doc201_copy_status_snapshot(date, uuid, text) IS
  'The whole filtered hard/soft copy projection as ONE jsonb array (#1894): one statement = one snapshot, so no row can move across a page boundary and the projection is computed once instead of once per 1000-row page. Elements have exactly the 40 columns of doc201_copy_status (same names and types), ordered (employee_id, doc_key, lane) = its default order; [] when nothing matches. Filters as doc201_copy_status. For reads of a whole projection in one consistent snapshot (#1894); reads that sort, limit/offset or narrow by employee ids use doc201_copy_status. SECURITY INVOKER: the caller''s RLS decides the rows.';

REVOKE ALL ON FUNCTION public.doc201_copy_status_snapshot(date, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_status_snapshot(date, uuid, text) TO authenticated, service_role;
