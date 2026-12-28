-- Take public.profiles out of the supabase_realtime publication: every Realtime WAL poll cycle pays per published
-- table, and no postgres_changes subscriber on profiles is left in the app. The sidebar badges moved to the
-- insert-only public.nav_badge_signals table (20261010110000). profiles stayed published only for browser tabs that
-- were already open at that release (October 2026). Who can read profiles does not change.
-- Rollback: alter publication supabase_realtime add table public.profiles;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'profiles'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.profiles;
  END IF;
END $$;
