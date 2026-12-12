-- Add sa_soundoffs to the supabase_realtime publication so the SA Sound-off
-- dashboard can receive postgres_changes (INSERT) events for new SA sound-offs.
-- guard_soundoffs is already a member (used by the three DMC duty grids);
-- dtr_entries is intentionally NOT added — the DMC banners subscribe to the
-- source-of-truth guard_soundoffs instead.
-- Idempotent so CI replay / re-runs can't fail on a duplicate-member error.
-- RLS on sa_soundoffs already restricts SELECT to the row owner + admin/supervisor;
-- postgres_changes delivery respects that policy (no GRANT/RLS change needed).
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'sa_soundoffs'
  ) then
    alter publication supabase_realtime add table public.sa_soundoffs;
  end if;
end $$;
