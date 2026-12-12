-- Nav badge signals — an append-only "something that moves a sidebar badge changed" feed.
--
-- WHY. <LiveCountBadge> (pendingUsers) subscribed to realtime on public.profiles, and every signed-in user's
-- heartbeat (touch_last_seen -> profiles.last_seen_at) is an UPDATE of that table, so every admin re-read the
-- count on every page load of every user. The out-guards badge (employees.status) polled every 60 s because
-- employees is deliberately NOT published (high churn). Both badges now subscribe to INSERTs on THIS table,
-- filtered by key, and a statement-level trigger on profiles / employees appends one row per key when the
-- thing the badge counts could have moved. The heartbeat and no-op updates never append.
--
-- INSERT-ONLY ON PURPOSE. One row per key that every writer UPDATEs would be a transactional lock shared by
-- unrelated writers: tx A (cron materialize, several employees in one transaction) bumps outGuards and holds
-- the row; tx B updates employee B and waits on the row; A then touches employee B -> deadlock. Inserts never
-- wait on each other. "One bump per statement" = exactly one new row per key per statement.
--
-- ROLLBACK, TWO LEVELS.
--   App-only (a client/route bug): revert the code. The triggers keep inserting harmless rows (pruned after a
--   day) and the old badge ignores them.
--   Database (trigger errors, or write slowness on employees/profiles): drop the six signal triggers. The
--   table and the profiles publication stay, so both code versions keep working (the new badge then only
--   learns of a change on (re)subscribe, and its poll fallback covers a channel error):
--     drop trigger if exists nav_badge_signals_profiles_ins  on public.profiles;
--     drop trigger if exists nav_badge_signals_profiles_upd  on public.profiles;
--     drop trigger if exists nav_badge_signals_profiles_del  on public.profiles;
--     drop trigger if exists nav_badge_signals_employees_ins on public.employees;
--     drop trigger if exists nav_badge_signals_employees_upd on public.employees;
--     drop trigger if exists nav_badge_signals_employees_del on public.employees;
--
-- `profiles` STAYS in the supabase_realtime publication here: tabs opened before this deploy keep running the
-- old badge, whose realtime branch has no poll and no channel recovery. Dropping it is a separate later
-- migration (rollback of that one: alter publication supabase_realtime add table public.profiles).
--
-- Predicates (mirror pending_users_count(), 20260604142000, and EMPLOYEE_OUT_GUARD_TRACKER_STATUSES):
--   pendingUsers = non-admin profiles not linked via employees.user_id / employees.linked_user_ids
--   outGuards    = employees whose status is one of the 13 out-guard tracker statuses
-- A drift vitest (lib/nav/__tests__/nav-badge-signals-migration.test.ts) parses the status list below and
-- asserts it equals the TypeScript constant.

-- ---------------------------------------------------------------------------------------------------------
-- 1. The events table
-- ---------------------------------------------------------------------------------------------------------
create table if not exists public.nav_badge_signals (
  id         bigint generated always as identity primary key,
  key        text not null check (key in ('pendingUsers', 'outGuards')),
  created_at timestamptz not null default now()
);

create index if not exists nav_badge_signals_created_at_idx on public.nav_badge_signals (created_at);

alter table public.nav_badge_signals enable row level security;

-- Realtime evaluates RLS per subscriber: only admins receive the events. No INSERT/UPDATE/DELETE policy:
-- the only writer is nav_badge_signal_bump() (SECURITY DEFINER, table owner).
drop policy if exists nav_badge_signals_admin_select on public.nav_badge_signals;
create policy nav_badge_signals_admin_select on public.nav_badge_signals
  for select to authenticated
  using ((select public.is_admin()));

revoke all on public.nav_badge_signals from public, anon, authenticated;
grant select on public.nav_badge_signals to authenticated;
grant select, insert, update, delete on public.nav_badge_signals to service_role;

-- ---------------------------------------------------------------------------------------------------------
-- 2. The bump helper (+ a lock-free prune)
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.nav_badge_signal_bump(p_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.nav_badge_signals (key) values (p_key);

  -- Prune without ever waiting: skip locked rows, so two pruners (or a pruner and a writer) never block
  -- each other. Bounded to 500 rows per call so one bump never turns into a large delete.
  delete from public.nav_badge_signals
  where id in (
    select id from public.nav_badge_signals
    where created_at < now() - interval '1 day'
    order by id
    limit 500
    for update skip locked
  );
end;
$$;

revoke execute on function public.nav_badge_signal_bump(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------
-- 3. The out-guard status set (== EMPLOYEE_OUT_GUARD_TRACKER_STATUSES in lib/employee-statuses.ts)
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.is_out_guard_status(p_status text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select coalesce(p_status = any (array[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'
  ]::text[]), false);
$$;

revoke execute on function public.is_out_guard_status(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------
-- 4. Trigger functions — one per event (Postgres allows transition tables only on single-event triggers,
--    and not with UPDATE OF). SECURITY DEFINER: they call the revoked bump helper under whatever role wrote.
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.nav_badge_signals_profiles_ins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from new_rows where not (coalesce(roles, '{}') @> array['admin']::text[])) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  return null;
end;
$$;

create or replace function public.nav_badge_signals_profiles_del()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from old_rows where not (coalesce(roles, '{}') @> array['admin']::text[])) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  return null;
end;
$$;

-- Only a change of ADMIN MEMBERSHIP moves the pending-users count. The heartbeat (last_seen_at) and any
-- other column never do.
create or replace function public.nav_badge_signals_profiles_upd()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from old_rows o join new_rows n on n.id = o.id
    where (coalesce(o.roles, '{}') @> array['admin']::text[])
          is distinct from (coalesce(n.roles, '{}') @> array['admin']::text[])
  ) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  return null;
end;
$$;

create or replace function public.nav_badge_signals_employees_ins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from new_rows where user_id is not null or cardinality(linked_user_ids) > 0) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  if exists (select 1 from new_rows where public.is_out_guard_status(status)) then
    perform public.nav_badge_signal_bump('outGuards');
  end if;
  return null;
end;
$$;

create or replace function public.nav_badge_signals_employees_del()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from old_rows where user_id is not null or cardinality(linked_user_ids) > 0) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  if exists (select 1 from old_rows where public.is_out_guard_status(status)) then
    perform public.nav_badge_signal_bump('outGuards');
  end if;
  return null;
end;
$$;

create or replace function public.nav_badge_signals_employees_upd()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from old_rows o join new_rows n on n.id = o.id
    where o.user_id is distinct from n.user_id
       or o.linked_user_ids is distinct from n.linked_user_ids
  ) then
    perform public.nav_badge_signal_bump('pendingUsers');
  end if;
  if exists (
    select 1 from old_rows o join new_rows n on n.id = o.id
    where public.is_out_guard_status(o.status) is distinct from public.is_out_guard_status(n.status)
  ) then
    perform public.nav_badge_signal_bump('outGuards');
  end if;
  return null;
end;
$$;

revoke execute on function public.nav_badge_signals_profiles_ins()  from public, anon, authenticated;
revoke execute on function public.nav_badge_signals_profiles_upd()  from public, anon, authenticated;
revoke execute on function public.nav_badge_signals_profiles_del()  from public, anon, authenticated;
revoke execute on function public.nav_badge_signals_employees_ins() from public, anon, authenticated;
revoke execute on function public.nav_badge_signals_employees_upd() from public, anon, authenticated;
revoke execute on function public.nav_badge_signals_employees_del() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------
-- 5. The six statement-level triggers
-- ---------------------------------------------------------------------------------------------------------
drop trigger if exists nav_badge_signals_profiles_ins on public.profiles;
create trigger nav_badge_signals_profiles_ins
  after insert on public.profiles
  referencing new table as new_rows
  for each statement execute function public.nav_badge_signals_profiles_ins();

drop trigger if exists nav_badge_signals_profiles_upd on public.profiles;
create trigger nav_badge_signals_profiles_upd
  after update on public.profiles
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.nav_badge_signals_profiles_upd();

drop trigger if exists nav_badge_signals_profiles_del on public.profiles;
create trigger nav_badge_signals_profiles_del
  after delete on public.profiles
  referencing old table as old_rows
  for each statement execute function public.nav_badge_signals_profiles_del();

drop trigger if exists nav_badge_signals_employees_ins on public.employees;
create trigger nav_badge_signals_employees_ins
  after insert on public.employees
  referencing new table as new_rows
  for each statement execute function public.nav_badge_signals_employees_ins();

drop trigger if exists nav_badge_signals_employees_upd on public.employees;
create trigger nav_badge_signals_employees_upd
  after update on public.employees
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.nav_badge_signals_employees_upd();

drop trigger if exists nav_badge_signals_employees_del on public.employees;
create trigger nav_badge_signals_employees_del
  after delete on public.employees
  referencing old table as old_rows
  for each statement execute function public.nav_badge_signals_employees_del();

-- ---------------------------------------------------------------------------------------------------------
-- 6. Realtime publication (idempotent). profiles is NOT touched here.
-- ---------------------------------------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'nav_badge_signals'
  ) then
    alter publication supabase_realtime add table public.nav_badge_signals;
  end if;
end $$;
