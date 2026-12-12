-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- supabase/migrations/20260519210000_gm_sla_metrics_rpc.sql
--
-- Single-RPC SLA snapshot for the Guard Movement queue. Returns:
--   pending_count          — count of pending rows
--   oldest_pending_days    — age of the oldest pending row (NULL if none)
--   acked_this_week        — count acknowledged in the last 7 days
--   flagged_unresolved     — count of flagged rows still flagged
--
-- Uses created_at for pending age (the row's submission timestamp) and
-- reviewed_at for the "acked this week" recency check.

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
           MAX(EXTRACT(DAY FROM NOW() - created_at)::int) AS oldest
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
