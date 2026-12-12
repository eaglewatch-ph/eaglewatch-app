-- NULL-scope mode for guard_requests_scope_count: admins call with
-- p_detachment_ids = NULL meaning "count everything RLS lets me see",
-- instead of shipping their full ~638-uuid scope (~25 KB) in every 60s
-- badge poll. SECURITY INVOKER + RLS still bound the result either way;
-- the array form remains for supervisors (small arrays, and their RLS
-- may be broader than the tab's intended scope). Signature is unchanged
-- (uuid[]), so CREATE OR REPLACE swaps the body in place.

CREATE OR REPLACE FUNCTION public.guard_requests_scope_count(
  p_detachment_ids uuid[] DEFAULT NULL
)
RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT count(*)::int
  FROM public.guard_requests
  WHERE (p_detachment_ids IS NULL OR detachment_id = ANY(p_detachment_ids))
    AND status IN ('pending', 'flagged');
$$;

REVOKE ALL ON FUNCTION public.guard_requests_scope_count(uuid[]) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.guard_requests_scope_count(uuid[]) TO authenticated, service_role;
