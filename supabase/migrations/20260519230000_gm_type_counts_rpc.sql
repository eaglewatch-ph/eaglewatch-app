-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- supabase/migrations/20260519230000_gm_type_counts_rpc.sql
--
-- Aggregate counts per movement_type for the Guard Movement queue's
-- per-type tile grid. Returns one row per movement_type with a `total`
-- and `pending` count.
--
-- Replaces the previous client-side pull (page.tsx fetched the entire
-- guard_movement_reports table to compute the tile counts in JS,
-- protected only by an arbitrary .limit(10000)). This RPC does the
-- aggregation server-side so the table can grow without affecting
-- queue-page load latency.
--
-- The RPC returns movement_types that have at least one row. Types with
-- zero rows are surfaced as "Type 0" tiles by the client, which fills in
-- the zeros from the MOVEMENT_LABEL dictionary.

CREATE OR REPLACE FUNCTION public.gm_type_counts()
RETURNS TABLE (
  movement_type text,
  total int,
  pending int
)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT
    movement_type::text,
    COUNT(*)::int                                       AS total,
    COUNT(*) FILTER (WHERE review_status = 'pending')::int AS pending
  FROM guard_movement_reports
  GROUP BY movement_type
  ORDER BY movement_type;
$$;

GRANT EXECUTE ON FUNCTION public.gm_type_counts() TO authenticated;
