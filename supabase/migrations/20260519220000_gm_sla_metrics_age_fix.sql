-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- supabase/migrations/20260519220000_gm_sla_metrics_age_fix.sql
--
-- Fix the oldest_pending_days calculation in gm_sla_metrics().
--
-- The previous migration (20260519210000_gm_sla_metrics_rpc.sql) used
-- EXTRACT(DAY FROM NOW() - created_at) which returns only the day
-- component of the interval — so a 47-hour-old row reads as 1 day instead
-- of 2. The metric strip's color thresholds (>=3 red, >=1 yellow) silently
-- under-report age as a result.
--
-- The correct formula is FLOOR(EXTRACT(EPOCH FROM ...) / 86400), which
-- returns the total elapsed days regardless of the interval's component
-- breakdown. We also switch from MAX(...) to a single FLOOR over the
-- oldest row's age (computed via MIN(created_at)) — clearer intent.

CREATE OR REPLACE FUNCTION public.gm_sla_metrics()
RETURNS TABLE (
  pending_count       int,
  oldest_pending_days int,
  acked_this_week     int,
  flagged_unresolved  int
)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  WITH pending AS (
    SELECT COUNT(*)::int AS c,
           FLOOR(EXTRACT(EPOCH FROM (NOW() - MIN(created_at))) / 86400)::int AS oldest
    FROM guard_movement_reports
    WHERE review_status = 'pending'
  ),
  acked AS (
    SELECT COUNT(*)::int AS c
    FROM guard_movement_reports
    WHERE review_status = 'acknowledged'
      AND reviewed_at >= NOW() - INTERVAL '7 days'
  ),
  flagged AS (
    SELECT COUNT(*)::int AS c FROM guard_movement_reports WHERE review_status = 'flagged'
  )
  SELECT pending.c, pending.oldest, acked.c, flagged.c FROM pending, acked, flagged;
$$;

GRANT EXECUTE ON FUNCTION public.gm_sla_metrics() TO authenticated;
