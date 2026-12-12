-- McDo lock order (PR B), apply-route probe. NO SCHEMA EFFECT: every object this file creates is dropped again before it ends.
--
-- Why it exists. The real migration of this PR, 20261210100000_mcdo_lock_order.sql, is only safe if the route that applies it
-- (Supabase `apply_migration`) (1) runs the WHOLE file as ONE transaction, so the advisory lock it takes first is still held by its
-- last statement, (2) keeps `set local` settings for the later statements, and (3) accepts every statement shape the file uses (a
-- statement-level trigger with REFERENCING OLD/NEW TABLE; a top-level DROP is NOT among them: this route has refused one before,
-- 20261122110100_guard_uirs_filed_at.sql, so the scratch objects are dropped inside a DO block). Nobody has proved that for production's own
-- role and pooler, so this file asserts each point and aborts the whole migration when one fails. It was proved locally in the
-- production call shape (the whole file as ONE simple-protocol Query) and is applied to production only on the owner's go.
-- Plan: docs/superpowers/plans/2026-11-15-mcdo-lock-order.md section 7 "Apply route", section 8 task 1b.
--
-- A runner that splits the file into autocommitted statements releases the advisory lock at the end of the second statement, and
-- the held-lock assertion below then raises. That is the point of the probe: nothing was changed, and the real migration is NOT
-- applied in that shape (the plan's fallback F1 builds it as one DO statement instead).
--
-- Replay safe: touches no existing object, needs no production data, leaves one ledger stamp and nothing else.

set local lock_timeout = '3s';

select pg_advisory_xact_lock(hashtextextended('mcdo_apply_route_probe', 0));

-- Early check, as in step 2 of the real migration: a runner that autocommits per statement has already lost the lock here, and the file
-- aborts BEFORE it creates anything (so even a refused probe leaves no scratch object behind).
do $probe$
begin
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('mcdo_apply_route_probe', 0)
  ) then
    raise exception 'apply-route probe: the advisory lock taken by the previous statement is not held, so the runner did not run the file as one transaction'
      using errcode = 'P0001';
  end if;
end
$probe$;

-- Scratch table and statement-level transition-table triggers: the exact shape section 4.3.2 of the plan uses on guard_uirs, created at
-- top level (one transaction with the lock above) and dropped inside the DO block further down.
-- table-grant-ok: mcdo_apply_route_probe_scratch — dropped before this file ends; no role ever needs it.
create table public.mcdo_apply_route_probe_scratch (id integer primary key, v text);

create function public.mcdo_apply_route_probe_ins() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  perform set_config('mcdo_probe.ins_rows', (select count(*)::text from new_rows), true);
  return null;
end
$fn$;

create function public.mcdo_apply_route_probe_upd() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  perform set_config('mcdo_probe.upd_rows',
    (select count(*)::text from new_rows n join old_rows o on o.id = n.id where o.v is distinct from n.v), true);
  return null;
end
$fn$;

revoke all on function public.mcdo_apply_route_probe_ins() from public, anon, authenticated;
revoke all on function public.mcdo_apply_route_probe_upd() from public, anon, authenticated;

create trigger trg_mcdo_apply_route_probe_ins
  after insert on public.mcdo_apply_route_probe_scratch
  referencing new table as new_rows
  for each statement execute function public.mcdo_apply_route_probe_ins();

create trigger trg_mcdo_apply_route_probe_upd
  after update on public.mcdo_apply_route_probe_scratch
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.mcdo_apply_route_probe_upd();

-- Fire both triggers once, so the route is proved to RUN the shape as well as to create it.
insert into public.mcdo_apply_route_probe_scratch (id, v) values (1, 'a'), (2, 'b');
update public.mcdo_apply_route_probe_scratch set v = v || 'x';

do $probe$
declare
  v_key   bigint := hashtextextended('mcdo_apply_route_probe', 0);
  v_held  boolean;
begin
  -- 1. one transaction: this backend still holds the advisory lock taken by the second statement of the file
  select exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = v_key
  ) into v_held;
  if not v_held then
    raise exception 'apply-route probe: the advisory lock taken at the top of the file is no longer held, so the runner did not run the file as one transaction'
      using errcode = 'P0001';
  end if;

  -- 2. set local survived to the later statements
  if current_setting('lock_timeout') <> '3s' then
    raise exception 'apply-route probe: lock_timeout is % instead of 3s, so set local did not last', current_setting('lock_timeout')
      using errcode = 'P0001';
  end if;

  -- 3. the transition-table triggers fired and saw the rows (the route accepted the shape, not just its CREATE)
  if current_setting('mcdo_probe.ins_rows', true) is distinct from '2' or current_setting('mcdo_probe.upd_rows', true) is distinct from '2' then
    raise exception 'apply-route probe: the statement-level transition-table triggers did not see the expected rows (insert %, update %)',
      current_setting('mcdo_probe.ins_rows', true), current_setting('mcdo_probe.upd_rows', true)
      using errcode = 'P0001';
  end if;

  -- 4. the scratch objects go, from inside a DO block (a top-level DROP is the shape this route has refused)
  drop trigger trg_mcdo_apply_route_probe_ins on public.mcdo_apply_route_probe_scratch;
  drop trigger trg_mcdo_apply_route_probe_upd on public.mcdo_apply_route_probe_scratch;
  drop function public.mcdo_apply_route_probe_ins();
  drop function public.mcdo_apply_route_probe_upd();
  drop table public.mcdo_apply_route_probe_scratch;
end
$probe$;

-- 5. last assertion: nothing of the probe is left, and the lock is STILL held at the very last statement of the file
do $probe$
declare
  v_key   bigint := hashtextextended('mcdo_apply_route_probe', 0);
  v_left  integer;
begin
  select (select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname = 'mcdo_apply_route_probe_scratch')
       + (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'mcdo\_apply\_route\_probe%')
       + (select count(*) from pg_trigger t where t.tgname like 'trg\_mcdo\_apply\_route\_probe%')
    into v_left;
  if v_left <> 0 then
    raise exception 'apply-route probe: % scratch object(s) are left behind', v_left using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = v_key
  ) then
    raise exception 'apply-route probe: the advisory lock is not held at the last statement of the file' using errcode = 'P0001';
  end if;
end
$probe$;
