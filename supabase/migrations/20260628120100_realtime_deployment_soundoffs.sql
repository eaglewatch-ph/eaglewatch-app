-- Realtime for the Arrival Sound-off monitor.
-- deployment_soundoffs is RLS default-deny (migration 20260601120000): the admin
-- monitor reads it via the service-role client. Browser realtime (postgres_changes)
-- evaluates RLS as the AUTHENTICATED user, so without a SELECT policy a subscription
-- delivers nothing. Add a policy admitting active admin/supervisor users (mirrors the
-- sa_soundoffs read policy, minus the row-owner clause) and add the table to the
-- supabase_realtime publication. Both steps idempotent for CI replay.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'deployment_soundoffs'
      and policyname = 'deployment_soundoffs: admin/supervisor read'
  ) then
    create policy "deployment_soundoffs: admin/supervisor read"
      on public.deployment_soundoffs
      for select
      to authenticated
      using (
        (select is_active_user())
        and (
          (select profiles.roles from profiles where profiles.id = (select auth.uid()))
          && array['admin', 'supervisor']::text[]
        )
      );
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'deployment_soundoffs'
  ) then
    alter publication supabase_realtime add table public.deployment_soundoffs;
  end if;
end $$;
