-- Fix PR #546 Task 4 (migration 20260628120100): the Arrival Sound-off realtime
-- "tap to refresh" banner never delivered on production.
--
-- Root cause (found 2026-06-29 by live A/B on the prod monitor): Supabase Realtime
-- (WALRUS / the postgres_changes RLS engine) cannot evaluate the INLINE cross-table
-- subquery in the deployment_soundoffs SELECT policy added by 20260628120100 —
--   (select profiles.roles from profiles where profiles.id = auth.uid()) && array[...]
-- A policy resolving via auth.uid() literals OR via a SECURITY DEFINER function
-- delivers fine: is_active_user() (which itself queries profiles) already works in
-- the sa_soundoffs realtime policy. Proof: swapping the inline subquery for a
-- function call made the Arrival pill fire on a net-zero row touch, where the
-- inline-subquery policy produced nothing (verified twice, fresh reload each time).
--
-- Fix: move the admin/supervisor role check into a SECURITY DEFINER function
-- (mirrors is_admin()/is_active_user()) and redefine the policy to call it.
-- Same security posture as before (active admin/supervisor only). Idempotent for
-- CI replay; also (re)ensures the publication membership from 20260628120100.

create or replace function public.is_admin_or_supervisor()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and roles && array['admin', 'supervisor']::text[]
  );
$$;

grant execute on function public.is_admin_or_supervisor() to authenticated;

drop policy if exists "deployment_soundoffs: admin/supervisor read"
  on public.deployment_soundoffs;

create policy "deployment_soundoffs: admin/supervisor read"
  on public.deployment_soundoffs
  for select
  to authenticated
  using ((select is_active_user()) and (select is_admin_or_supervisor()));

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'deployment_soundoffs'
  ) then
    alter publication supabase_realtime add table public.deployment_soundoffs;
  end if;
end $$;
