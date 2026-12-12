-- e2e replay: relax SQL-function body validation (matches 20260519230000).
SET check_function_bodies = off;
-- supabase/migrations/20260805190000_gm_type_counts_window.sql
--
-- Make the Guard Movement queue's per-type chip counts honest.
--
-- gm_type_counts() previously counted EVERY row in guard_movement_reports —
-- all time, cancelled/withdrawn included — so the chips read like "guards
-- currently in this state" while actually showing "reports ever filed"
-- (e.g. 308 AWOL-Unverified vs 6 guards actually in that status; ~150 void
-- rows inflating totals). Changes:
--
--   1. New optional p_from (PHT calendar date): when set, `total` counts only
--      reports FILED on/after that date (created_at in Asia/Manila). NULL
--      keeps the all-time behavior for the "All time" window option.
--   2. `total` now always excludes cancelled/withdrawn — void paperwork
--      shouldn't inflate the chips in any window.
--   3. `pending` is intentionally NOT windowed: it's the actionable
--      awaiting-review count, and an old pending report still needs review.
--
-- The zero-arg signature is dropped (single caller: the queue page, updated
-- in the same PR; PostgREST maps a no-arg .rpc() call onto the new signature
-- via the default, so even a stale deploy keeps working).

DROP FUNCTION IF EXISTS public.gm_type_counts();

CREATE OR REPLACE FUNCTION public.gm_type_counts(p_from date DEFAULT NULL)
RETURNS TABLE (
  movement_type text,
  total int,
  pending int
)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT
    movement_type::text,
    COUNT(*) FILTER (
      WHERE review_status NOT IN ('cancelled', 'withdrawn')
        AND (p_from IS NULL
             OR (created_at AT TIME ZONE 'Asia/Manila')::date >= p_from)
    )::int AS total,
    COUNT(*) FILTER (WHERE review_status = 'pending')::int AS pending
  FROM guard_movement_reports
  GROUP BY movement_type
  ORDER BY movement_type;
$$;

GRANT EXECUTE ON FUNCTION public.gm_type_counts(date) TO authenticated;
