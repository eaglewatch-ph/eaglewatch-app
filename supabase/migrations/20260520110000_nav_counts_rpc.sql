-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- supabase/migrations/20260520110000_nav_counts_rpc.sql
--
-- Single-RPC nav counts for the admin sidebar. One round-trip; cheap
-- enough to call on every page load. Each sub-count is its own
-- SELECT so PostgreSQL can use the appropriate indexes:
--   - guard_movement_reports has an index on review_status
--   - guard_requests has an index on status
--   - deviation_actions has indexes on action_type + guard_id
--
-- "Open deviations" = for_discipline action_type entries that haven't
-- been resolved by a disciplinary_records row yet. (The action_type
-- values currently in the data are 'reason', 'for_discipline',
-- 'approved' — 'for_review' is not used; only 'for_discipline' is the
-- routing that needs HR closure.)

CREATE OR REPLACE FUNCTION public.nav_counts()
RETURNS TABLE (
  pending_movements int,
  pending_requests  int,
  open_deviations   int
)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT
    (SELECT COUNT(*)::int FROM guard_movement_reports WHERE review_status = 'pending'),
    (SELECT COUNT(*)::int FROM guard_requests        WHERE status = 'pending'),
    (SELECT COUNT(*)::int FROM deviation_actions da
       WHERE da.action_type = 'for_discipline'
         AND NOT EXISTS (
           SELECT 1 FROM disciplinary_records dr
           WHERE dr.prompted_by_deviation_action = da.id
         ));
$$;

GRANT EXECUTE ON FUNCTION public.nav_counts() TO authenticated;
