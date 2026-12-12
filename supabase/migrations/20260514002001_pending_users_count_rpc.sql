-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Sidebar "Manage Users" badge was computing the unlinked-profile count
-- client-side by fetching every linked employee (filtered via PostgREST
-- .or(user_id.not.is.null,linked_user_ids.neq.{})) and anti-joining
-- non-admin profiles in JS. The OR predicate around the `{}` array
-- literal silently failed to narrow on production, PostgREST then served
-- the full 10K-row employees table truncated to 1000 rows, and the few
-- linked rows past the cutoff looked unlinked — producing phantom
-- counts (e.g. 2) when zero accounts were actually pending.
--
-- Replace with a SECURITY DEFINER RPC that computes the count in one
-- round-trip, RLS-bypassing, with exact set semantics.

CREATE OR REPLACE FUNCTION public.pending_users_count()
RETURNS int
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH linked AS (
    SELECT user_id::uuid AS uid
      FROM public.employees
     WHERE user_id IS NOT NULL
    UNION
    SELECT unnest(linked_user_ids)
      FROM public.employees
     WHERE COALESCE(array_length(linked_user_ids, 1), 0) > 0
  )
  SELECT COUNT(*)::int
    FROM public.profiles p
   WHERE NOT (p.roles @> ARRAY['admin']::text[])
     AND p.id NOT IN (SELECT uid FROM linked WHERE uid IS NOT NULL);
$$;

REVOKE ALL ON FUNCTION public.pending_users_count() FROM public;
GRANT EXECUTE ON FUNCTION public.pending_users_count() TO authenticated;

COMMENT ON FUNCTION public.pending_users_count IS 'Count of non-admin profiles not linked to any employee (via user_id or linked_user_ids). Powers the "Manage Users" sidebar badge. SECURITY DEFINER so the lookup is RLS-bypassing and exact; client-side anti-join was unreliable under PostgREST 1000-row truncation.';
