-- Pagination max-rows PR3 — distinct audit-log actors for the filter dropdown.
--
-- The audit-log page builds its "Actor" filter dropdown from the distinct
-- actors that appear in audit_log within the last 90 days. The old code
-- pulled raw rows (`select(actor_id, actor_email, actor_role).limit(2000)`)
-- and de-duped in JS — but PostgREST's `db-max-rows=1000` cap silently
-- truncated that to the first 1000 rows, so actors whose only activity fell
-- outside that arbitrary window were missing from the dropdown. The 90-day
-- window currently holds ~20k rows, so paging through all of them
-- (fetchAllRows) would mean ~20 sequential round trips on every page load.
--
-- A single SELECT DISTINCT in the database is both complete and fast. Match
-- the existing admin-only audit RPC convention (`audit_log_stats`): SQL,
-- STABLE, SECURITY DEFINER, pinned search_path, executable only by
-- service_role (the audit-log page calls it via the service-role admin
-- client). DISTINCT ON (actor_id) ordered by created_at DESC returns the
-- most recent email/role per actor.

CREATE OR REPLACE FUNCTION public.audit_log_distinct_actors(p_since timestamptz)
RETURNS TABLE (actor_id uuid, actor_email text, actor_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
  SELECT DISTINCT ON (al.actor_id)
    al.actor_id, al.actor_email, al.actor_role
  FROM public.audit_log al
  WHERE al.created_at >= p_since
    AND al.actor_id IS NOT NULL
  ORDER BY al.actor_id, al.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.audit_log_distinct_actors(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_log_distinct_actors(timestamptz) TO service_role;
