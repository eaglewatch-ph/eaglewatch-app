-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- User activity tracking for Manage Users.
--
-- Two signals, complementary:
--   * profiles.last_seen_at  — forward-only "opened the app" heartbeat,
--     bumped by touch_last_seen() from a throttled client tracker. Detects
--     accounts that open the app but never *do* anything ("refusing to use it").
--   * v_user_last_activity   — derived "last meaningful action" per account
--     from EXISTING history (admin/SA actions + guard/SA submissions), so it
--     has full backfill on day one (no waiting for new data).
--
-- last_sign_in_at was rejected as a signal: it only updates on a fresh
-- credential login, not on session refresh or usage, so persistent phone
-- sessions keep it frozen — it mislabels active guards as dormant.
--
-- Indexes on the source tables' submitted_by/actor_id are intentionally NOT
-- created here: a plain CREATE INDEX takes a write-blocking lock on hot
-- tables (guard_soundoffs etc.), and CONCURRENTLY can't run inside the
-- migration transaction. The view backs an occasionally-loaded admin page;
-- add indexes later via execute_sql + CONCURRENTLY only if it drags.

alter table public.profiles add column if not exists last_seen_at timestamptz;

-- SECURITY DEFINER so an authenticated user can bump only their own row's
-- last_seen_at without a broad profiles UPDATE policy. Throttled client-side.
create or replace function public.touch_last_seen()
returns void
language sql
security definer
set search_path = public
as $$
  update public.profiles set last_seen_at = now() where id = auth.uid();
$$;
revoke all on function public.touch_last_seen() from public, anon;
grant execute on function public.touch_last_seen() to authenticated;

create or replace view public.v_user_last_activity as
with activity as (
  select actor_id     as uid, max(created_at)   as ts from public.audit_log             group by 1
  union all
  select submitted_by as uid, max(submitted_at) as ts from public.guard_soundoffs        group by 1
  union all
  select submitted_by as uid, max(submitted_at) as ts from public.sa_soundoffs           group by 1
  union all
  select submitted_by as uid, max(created_at)   as ts from public.guard_uirs             group by 1
  union all
  select submitted_by as uid, max(created_at)   as ts from public.guard_movement_reports group by 1
)
select uid, max(ts) as last_activity
from activity
where uid is not null
group by uid;

-- security_invoker keeps RLS in effect for normal callers + avoids the
-- Supabase security-definer-view lint; revoke anon (no public exposure).
alter view public.v_user_last_activity set (security_invoker = true);
revoke all on public.v_user_last_activity from anon;
grant select on public.v_user_last_activity to authenticated, service_role;
