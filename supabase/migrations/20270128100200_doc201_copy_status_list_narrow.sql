-- doc201 copy status: a NARROW sibling of doc201_copy_status_snapshot for the list / pack readers (issue #3381).
--
-- WHY. doc201_copy_status_snapshot returns to_jsonb of all 40 doc201_copy_status columns for the whole filtered projection. On production
-- that is ~16k rows and ~18 MB of jsonb built in database memory per call, ~0.8 s of its ~1 s being JSON building, on click and deep-link
-- paths (Overview ?copyview=, the Hard copies and Bring original packs, the records ?copy= cohort) while production is memory-starved
-- (2026-12-09 outage). Those readers use 23 of the 40 columns; only the records CSV export reads fields beyond them.
--
-- WHAT. public.doc201_copy_status_list(p_today, p_detachment_id, p_filter): identical to the snapshot (same arguments, argument validation
-- and 22023 errors naming this function, same filter, same (employee_id, doc_key, lane) order, one statement = one snapshot, [] when nothing
-- matches, STABLE, SECURITY INVOKER, same SET search_path / plan_cache_mode, same grants) except that each element carries only these 23 keys:
--   employee_id, guard_name, guard_code, detachment_id, detachment_name, doc_key, doc_label, record_id, is_expired, soft_state,
--   hard_receipt_id, lane, lane_state, possession, deadline, due_date, overdue_days, promise_id, promised_by, promiser_role, promiser_name,
--   collected_by_name, collected_on.
-- Names, types and null-vs-present behaviour are the snapshot's (null columns are present as null). The app's CopyListRow is a Pick of
-- CopyStatusRow over exactly these keys (lib/doc201/copy-badges.ts).
--
-- SCOPE. lib/doc201/copy-status.ts loadCopyStatusList: the Hard copies pack, the Bring original pack, the Overview outstanding / promise
-- lists and the records ?copy= cohort on screen. The records CSV export keeps doc201_copy_status_snapshot (it reads the hard-copy label
-- fields beyond these keys). Nothing existing changes.
--
-- DEPLOY. Migration first, then the app that calls it (the old app does not know this function). BACKOUT: DROP FUNCTION
-- public.doc201_copy_status_list(date, uuid, text); only after loadCopyStatusList's callers are moved back to loadCopyStatusSnapshot.

CREATE OR REPLACE FUNCTION public.doc201_copy_status_list(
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
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_copy_status_list: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_filter IS NOT NULL AND p_filter NOT IN ('hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor') THEN
    RAISE EXCEPTION 'doc201_copy_status_list: unknown filter' USING ERRCODE = '22023';
  END IF;

  -- ONE statement: the filtered projection narrowed to the list readers' columns, aggregated in doc201_copy_status's default order.
  RETURN (
    SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.employee_id, x.doc_key, x.lane), '[]'::jsonb)
      FROM (
        SELECT r.employee_id, r.guard_name, r.guard_code, r.detachment_id, r.detachment_name, r.doc_key, r.doc_label, r.record_id,
               r.is_expired, r.soft_state, r.hard_receipt_id, r.lane, r.lane_state, r.possession, r.deadline, r.due_date, r.overdue_days,
               r.promise_id, r.promised_by, r.promiser_role, r.promiser_name, r.collected_by_name, r.collected_on
          FROM public.doc201_copy_rows(p_today, p_detachment_id, NULL) r
         WHERE public.doc201_copy_filter_match(p_filter, r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)
      ) x
  );
END;
$$;

COMMENT ON FUNCTION public.doc201_copy_status_list(date, uuid, text) IS
  'doc201_copy_status_snapshot narrowed to the 23 columns the list / pack readers use (#3381): same arguments, filter, order, validation, one-statement snapshot and SECURITY INVOKER, with fewer keys per element. The records CSV export keeps the full snapshot. See the migration header for the key list.';

REVOKE ALL ON FUNCTION public.doc201_copy_status_list(date, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_status_list(date, uuid, text) TO authenticated, service_role;
