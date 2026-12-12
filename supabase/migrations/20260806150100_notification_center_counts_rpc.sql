-- Perf Tier 2 item 8 (2026-08-05 prod audit): the notifications page fired
-- 3 separate head-count queries against v_notification_center (action/all/
-- archived tabs) and the layout bell a 4th (unread) — each a full view scan.
-- One SECURITY INVOKER function computes all four in a single scan; the view
-- itself already scopes rows to auth.uid().
CREATE OR REPLACE FUNCTION public.notification_center_counts()
RETURNS TABLE (action_count int, all_count int, archived_count int, unread_count int)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT
    count(*) FILTER (WHERE action_required AND pending AND NOT archived)::int,
    count(*) FILTER (WHERE NOT archived)::int,
    count(*) FILTER (WHERE archived)::int,
    count(*) FILTER (WHERE NOT read_by_me AND pending AND NOT archived)::int
  FROM public.v_notification_center;
$$;

REVOKE EXECUTE ON FUNCTION public.notification_center_counts() FROM anon;
GRANT EXECUTE ON FUNCTION public.notification_center_counts() TO authenticated, service_role;
