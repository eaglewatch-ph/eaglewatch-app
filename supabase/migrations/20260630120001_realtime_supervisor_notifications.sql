-- Fix the dead `supervisor_notifications` realtime subscription in
-- DarDashboardRealtime.tsx (admin DAR dashboard, /dashboard/admin/manhour/dar).
--
-- The component subscribes to postgres_changes on supervisor_notifications so the
-- dashboard auto-refreshes when a deadline escalation / DC reminder fires (the cron
-- writes a row). It never delivered, for TWO reasons:
--
--   1. supervisor_notifications was in NO publication, so Postgres never streamed its
--      changes to Realtime at all.
--   2. Browser realtime (postgres_changes / WALRUS) evaluates RLS as the AUTHENTICATED
--      admin. The only policy that admits admins — `supervisor_notifications_admin_all`
--      — gates via an INLINE cross-table subquery
--      (exists (select 1 from profiles where id = auth.uid() and roles @> array['admin'])).
--      WALRUS cannot evaluate an inline cross-table subquery in a realtime SELECT policy
--      (proven 06-29 by the deployment_soundoffs A/B — see
--      20260629130000_fix_realtime_deployment_soundoffs_policy.sql); a SECURITY DEFINER
--      function call (like is_active_user() / is_admin()) delivers fine. So even once
--      published, the admin would still receive nothing.
--
-- Fix (mirrors the 06-29 deployment_soundoffs decision, function-based):
--   a) Add a function-based SELECT policy that admits active admins via is_admin()
--      (already a STABLE SECURITY DEFINER function), giving WALRUS an evaluable path.
--   b) Add supervisor_notifications to the supabase_realtime publication.
--
-- EXPOSURE — admin-only, signed off by the owner (2026-06-30):
--   This adds ZERO net-new read exposure. Active admins ALREADY read every
--   supervisor_notifications row via the existing `supervisor_notifications_admin_all`
--   (ALL) policy — this new SELECT policy only re-expresses that same admin read in a
--   WALRUS-evaluable form. The per-supervisor recipient-scoping
--   (`supervisor_notifications_select_own` = recipient_user_id = auth.uid()) is left
--   intact, so each supervisor still sees only their OWN notifications. We deliberately
--   did NOT mirror #546's literal "admin OR supervisor": unlike default-deny
--   deployment_soundoffs, this table holds per-recipient-private rows, and admitting all
--   supervisors would let every supervisor read every other supervisor's notifications —
--   a regression no screen needs (the sole realtime consumer is the admin-only DAR
--   dashboard).
--
-- Bonus: publishing the table also lights up per-supervisor realtime for a supervisor's
-- OWN inbox, should one ever subscribe — the existing `_select_own` policy
-- (recipient_user_id = auth.uid(), a literal WALRUS handles) already admits it, with no
-- extra exposure.
--
-- Both steps idempotent for CI replay.

drop policy if exists "supervisor_notifications: admin realtime read"
  on public.supervisor_notifications;

create policy "supervisor_notifications: admin realtime read"
  on public.supervisor_notifications
  for select
  to authenticated
  using ((select is_active_user()) and (select is_admin()));

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'supervisor_notifications'
  ) then
    alter publication supabase_realtime add table public.supervisor_notifications;
  end if;
end $$;
