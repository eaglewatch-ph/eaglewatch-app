-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- RLS Status-Gating — HOTFIX: profiles policy infinite recursion (42P17).
--
-- Regression introduced by Phase 2 (migration 20260604_142000): wrapping the
-- profiles SELECT policy (authenticated_read_all) with the self-read carve-out
-- made it non-trivial. The profiles UPDATE policy (admins_update_all) checked
-- admin via an INLINE subquery `(select roles from profiles where id=auth.uid())`
-- — a read of profiles from within a profiles policy. Once the SELECT policy was
-- non-trivial, that nested read tripped Postgres's policy-recursion detector
-- (42P17) on EVERY profiles UPDATE — breaking all app-level profile writes
-- (Manage Users role/status, link/unlink, reset). (The #142 offboard trigger
-- was unaffected — SECURITY DEFINER bypasses RLS.)
--
-- Fix: replace the inline admin subquery with a SECURITY DEFINER is_admin()
-- helper (owner=postgres → bypasses RLS → does NOT re-enter the profiles SELECT
-- policy → no recursion). The status gate is preserved. Canonical Supabase
-- pattern for self-referential profiles policies.
--
-- Verified (rolled-back simulated sessions): admin UPDATE succeeds (1 row, no
-- error); pending self-activate denied (0 rows, no error); bulk read still gated
-- (admin sees 302, inactive sees own row only); no 42P17.

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and roles @> array['admin']::text[]
  );
$$;
revoke execute on function public.is_admin() from public, anon;
grant  execute on function public.is_admin() to authenticated;

-- SELECT: self-read OR active (unchanged from Phase 2; recursion-safe on its own).
alter policy authenticated_read_all on public.profiles
  using ( (id = (select auth.uid())) or (select public.is_active_user()) );

-- UPDATE: active AND is_admin() — the definer helper replaces the inline
-- `(select roles from profiles ...)` subquery that caused the recursion.
alter policy admins_update_all on public.profiles
  using ( (select public.is_active_user()) and (select public.is_admin()) );
