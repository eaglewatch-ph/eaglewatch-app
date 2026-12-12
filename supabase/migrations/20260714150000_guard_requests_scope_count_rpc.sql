-- Detachment-scoped count of open (pending / flagged) guard requests, for the
-- supervisors-portal tab badge (PortalBadgeProvider). Exists so the badge
-- works for ADMIN scopes too: admins carry all ~630 detachment ids, which
-- can't ride in a PostgREST .in() URL filter (silent truncation past ~50
-- UUIDs — CLAUDE.md hard rule). The uuid[] param travels in the POST body,
-- so there is no id-count ceiling. SECURITY INVOKER: RLS on guard_requests
-- still bounds what each caller can count.
-- Modeled on uir_scope_count (20260622120000_uir_queue_scope_rpcs.sql).

CREATE OR REPLACE FUNCTION public.guard_requests_scope_count(
  p_detachment_ids uuid[]
)
RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT count(*)::int
  FROM public.guard_requests
  WHERE detachment_id = ANY(p_detachment_ids)
    AND status IN ('pending', 'flagged');
$$;

REVOKE ALL ON FUNCTION public.guard_requests_scope_count(uuid[]) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.guard_requests_scope_count(uuid[]) TO authenticated, service_role;
