-- Sweep follow-up (3 of 3): publish `profiles` for the PendingUsersWatcher
-- sidebar badge (components/nav/PendingUsersWatcher.tsx), which was subscribed
-- but unpublished (dead). A new signup INSERTs a profiles row and account
-- linking UPDATEs one, so profiles is the badge's actual "pending / unlinked
-- users" signal — publishing it makes the badge update in near-real-time.
--
-- `employees` (the watcher's OTHER subscription) is DELIBERATELY left unpublished
-- (owner decision 2026-06-30): it is high-churn — every guard-movement status
-- sync writes it — so publishing it would fire a sidebar router.refresh() on a
-- stream of changes irrelevant to a pending-users count. The watcher's dead
-- employees subscription is removed in the same change so no subscribed-but-
-- unpublished smell remains.
--
-- NO RLS CHANGE / ZERO new exposure: profiles already has the SELECT policy
-- `authenticated_read_all` = ((id = auth.uid()) OR is_active_user()), a
-- WALRUS-evaluable form, so every active user already reads profiles; publishing
-- only enables the WAL stream to those already-authorized readers. Idempotent.

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'profiles'
  ) then
    alter publication supabase_realtime add table public.profiles;
  end if;
end $$;
