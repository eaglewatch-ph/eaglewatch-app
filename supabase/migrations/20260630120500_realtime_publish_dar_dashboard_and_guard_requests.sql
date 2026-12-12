-- Sweep follow-up to 20260630120000: three MORE tables were subscribed via
-- postgres_changes in client code but were NOT in the supabase_realtime
-- publication, so those subscriptions silently delivered nothing (same dead-
-- subscription bug class just fixed for supervisor_notifications). Found by a
-- repo-wide audit of every postgres_changes subscriber vs publication membership.
--
--   • dar_entries             — app/dashboard/admin/manhour/dar/DarDashboardRealtime.tsx
--   • dar_supervisor_coverage — app/dashboard/admin/manhour/dar/DarDashboardRealtime.tsx
--   • guard_requests          — lib/hooks/useDashboardRealtime.tsx (admin dashboard nudge)
--
-- DarDashboardRealtime subscribes to THREE tables; only supervisor_notifications
-- was published by 20260630120000, so the dashboard's primary auto-refresh (on
-- DAR entry / coverage changes) was also dead — these two complete that fix.
-- guard_requests is the lone unpublished table on the admin dashboard realtime
-- hook, whose three sibling tables (admin_notifications, sa_critical_incidents,
-- guard_movement_reports) are already published — an oversight, now closed.
--
-- NO RLS CHANGE / ZERO new exposure: each table already has a SELECT policy that
-- admits its subscriber's role in a WALRUS-evaluable form (verified against the
-- 2026-06-29 realtime audit, which proved inline `profiles`-subquery admin
-- policies DO deliver realtime in this project):
--   • dar_entries.dar_entries_select_scoped — admin branch + supervisor scoping
--   • dar_supervisor_coverage.dar_cov_read   — admin branch + supervisor scoping
--   • guard_requests.scoped_read             — admin branch + filing/subject scoping
-- Publishing only enables the WAL stream to those already-authorized readers.
-- Idempotent for CI replay.

do $$
declare
  t text;
begin
  foreach t in array array['dar_entries','dar_supervisor_coverage','guard_requests']
  loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
