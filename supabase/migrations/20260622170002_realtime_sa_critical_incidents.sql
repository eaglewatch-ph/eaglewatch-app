-- Add sa_critical_incidents to the realtime publication so the Showcase
-- Trouble layer can pulse on new critical incidents (PR9b fold f). RLS still
-- gates per-subscriber SELECT — same shape as PR4's guard_soundoffs add
-- (20260613110000). Idempotent guard so e2e migration replay is safe.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'sa_critical_incidents'
  ) then
    alter publication supabase_realtime add table public.sa_critical_incidents;
  end if;
end $$;
