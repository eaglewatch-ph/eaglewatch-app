-- supabase/migrations/20260518101900_queue_metrics_rpc.sql
--
-- Consolidates the three independent reads the admin Guard Request queue
-- header strip used to do (median decision time / open count / oldest
-- pending) into a single SECURITY DEFINER RPC. One round-trip from the
-- server component instead of three.
--
-- The function intentionally uses FILTER clauses inside a single
-- aggregate instead of three subqueries — Postgres can satisfy the whole
-- thing with one sequential scan of the recent guard_requests rows.
--
-- Empty-table / NULL handling:
--   - median_decision_hours: NULL if no rows decided in the last 30 days.
--     `percentile_cont` on an empty input returns NULL naturally.
--   - open_count: 0 if no pending rows. `count(*)` is non-NULL.
--   - oldest_pending_days: NULL if no pending rows. `min(filed_at)` on
--     empty input returns NULL; the subtraction propagates.
--
-- Auth: admin-only. Defense-in-depth check on profiles.roles plus the
-- page-level requireAdmin().

CREATE OR REPLACE FUNCTION public.get_queue_metrics()
RETURNS TABLE (
  median_decision_hours numeric,
  open_count            int,
  oldest_pending_days   numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  -- Admin gate (defense in depth; the page also calls requireAdmin())
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = (SELECT auth.uid())
      AND roles @> ARRAY['admin']::text[]
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin role required';
  END IF;

  RETURN QUERY
  SELECT
    -- Median (50th percentile) of hours from filed_at → most-recent
    -- decision timestamp, across rows decided in the last 30 days.
    -- GREATEST() picks the max non-NULL value; if all three are NULL
    -- the row is filtered out by the FILTER predicate below anyway.
    -- Rounded to 1 decimal place to match the prior JS rounding.
    ROUND(
      (percentile_cont(0.5) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (
          GREATEST(
            COALESCE(approved_at,  '-infinity'::timestamptz),
            COALESCE(flagged_at,   '-infinity'::timestamptz),
            COALESCE(cancelled_at, '-infinity'::timestamptz)
          ) - filed_at
        )) / 3600.0
      ) FILTER (
        WHERE filed_at IS NOT NULL
          AND GREATEST(
                COALESCE(approved_at,  '-infinity'::timestamptz),
                COALESCE(flagged_at,   '-infinity'::timestamptz),
                COALESCE(cancelled_at, '-infinity'::timestamptz)
              ) > (now() - interval '30 days')
      ))::numeric,
      1
    ) AS median_decision_hours,

    -- Count of currently-pending rows (non-NULL — defaults to 0).
    COUNT(*) FILTER (WHERE status = 'pending')::int AS open_count,

    -- Days since the oldest pending row was filed. floor() to match the
    -- prior JS `Math.floor(... / 86400000)` semantics.
    FLOOR(
      EXTRACT(EPOCH FROM (
        now() - MIN(filed_at) FILTER (WHERE status = 'pending')
      )) / 86400.0
    )::numeric AS oldest_pending_days
  FROM public.guard_requests;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_queue_metrics() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_queue_metrics() TO authenticated;

COMMENT ON FUNCTION public.get_queue_metrics() IS
  'Admin-only single-round-trip queue health metrics for /dashboard/admin/deployment/guard-request. Replaces three separate JS-side queries with one aggregate pass.';
