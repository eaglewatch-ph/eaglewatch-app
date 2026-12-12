-- Tidy-up: function-ize the supervisor_notifications_admin_all policy.
--
-- This ALL-command policy gated the admin branch via an INLINE cross-table
-- subquery — exists (select 1 from profiles where id = auth.uid()
-- and roles @> array['admin']) — the same WALRUS-hostile form the 2026-06-29
-- deployment_soundoffs fix replaced. It worked fine for normal PostgREST admin
-- queries, but left an inline-subquery policy on this now-realtime-published
-- table's SELECT path. Replacing it with the existing STABLE SECURITY DEFINER
-- is_admin() function:
--   • removes the LAST inline-subquery policy from supervisor_notifications, so
--     every admin read path is now WALRUS-evaluable and consistent with the
--     dedicated "supervisor_notifications: admin realtime read" policy added by
--     20260630120000;
--   • is SEMANTICALLY IDENTICAL — is_admin() is exactly
--     exists (select 1 from profiles where id = auth.uid()
--     and roles @> array['admin']). Same security posture (active admin only),
--     same ALL-command coverage, no separate WITH CHECK (so writes default to
--     the USING expression, exactly as before).
--
-- Admin read access is never interrupted: the dedicated realtime-read SELECT
-- policy (also is_admin()) independently grants it throughout the drop+create.
-- Idempotent for CI replay.

drop policy if exists supervisor_notifications_admin_all
  on public.supervisor_notifications;

create policy supervisor_notifications_admin_all
  on public.supervisor_notifications
  for all
  to authenticated
  using ((select is_active_user()) and (select is_admin()));
