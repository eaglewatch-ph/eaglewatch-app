-- supabase/migrations/20270402100050_timesheet_tables.sql
--
-- EW #699, part 1 of 3 (database). The timesheet: a half month of guards' hours per store, filled from the app's records, settled and checked by the store's
-- Security Assistant (SA). This file makes the tables, the two internal steps every write ends with, and what a store merge does with the rows.
--
-- ORDER. Schema first: this file (and the two after it) goes live BEFORE the pull request that adds it is merged. public.dmc_claim_free_text_placeholder refuses
-- every pair in lib/dmc/placeholder-history-inventory.json whose foreign key the database does not have, so app code with the new pairs on the old schema
-- would refuse every guard typed in by name on the DMC. Nothing existing calls the new functions.
--
-- ACCESS. Signed-in users and anon hold nothing on these tables; there is no policy. service_role holds SELECT only: every write goes through a
-- SECURITY DEFINER function (20270402100200), so the history cannot be skipped.
--
-- HISTORY (timesheet_log), the form every writer keeps, because timesheet__put_back reads it:
--   one line per saved day that a call writes or removes, with detachment_id, half_start, batch_id, guard_id, work_date,
--   old = to_jsonb(the timesheet_days row before) or null when there was none, new = to_jsonb(the row as written) or null when it was removed.
--   For a save, batch_id is the day row's own batch_id.
--
-- ROLLBACK (before any app code reads them; drops the saved hours):
--   do $rb$ begin
--     execute 'drop trigger if exists timesheet_follow_merge_del on public.detachments';
--     execute 'drop function if exists public.timesheet_follow_merge()';
--     execute 'drop function if exists public.timesheet__put_back(uuid)';
--     execute 'drop function if exists public.timesheet__close_orphans(uuid, date)';
--     execute 'drop table if exists public.timesheet_log, public.timesheet_requests, public.timesheet_guards, public.timesheet_empty_posts, public.timesheet_days, public.timesheet_periods, public.timesheet_compare_stores, public.timesheet_clients';
--     execute 'drop function if exists public.timesheet__half_start(date)';
--     execute 'drop function if exists public.timesheet_half_end(date)';
--   end $rb$;
--
-- replay-ok: the one data statement is a lookup by name that inserts nothing when the client is not there.

set local lock_timeout = '5s';

-- 0. Prerequisites.
do $pre$
begin
  if to_regclass('public.clients') is null or to_regclass('public.detachments') is null or to_regclass('public.employees') is null
     or to_regclass('public.detachment_merges') is null then
    raise exception 'timesheet tables: a table they need is missing; nothing changed';
  end if;
end
$pre$;

-- 1. Half months are 1-15 and 16-end, named by their first day.
create or replace function public.timesheet__half_start(p_date date)
returns date
language sql
immutable
strict
set search_path = public, pg_temp
as $function$
  select p_date - (extract(day from p_date)::int - case when extract(day from p_date) <= 15 then 1 else 16 end)
$function$;
revoke all on function public.timesheet__half_start(date) from public, anon, authenticated, service_role;

create or replace function public.timesheet_half_end(p_half_start date)
returns date
language sql
immutable
strict
set search_path = public, pg_temp
as $function$
  select case when extract(day from p_half_start) = 1 then p_half_start + 14
              else (date_trunc('month', p_half_start::timestamp) + interval '1 month' - interval '1 day')::date end
$function$;
revoke all on function public.timesheet_half_end(date) from public, anon, authenticated;
grant execute on function public.timesheet_half_end(date) to service_role;

-- 2. Tables. Every key to a store or an employee is NO ACTION: a plain delete is refused; a store merge moves the rows (part 4).
create table if not exists public.timesheet_clients (
  client_id uuid primary key references public.clients(id),
  added_at  timestamptz not null default now()
);

create table if not exists public.timesheet_compare_stores (
  detachment_id uuid primary key references public.detachments(id),
  set_by        uuid not null,
  set_at        timestamptz not null default now()
);

create table if not exists public.timesheet_periods (
  detachment_id   uuid not null references public.detachments(id),
  half_start      date not null check (extract(day from half_start) in (1, 16)),
  status          text not null default 'open' check (status in ('open', 'checked')),
  sa_employee_id  uuid references public.employees(id),
  checked_by      uuid,
  checked_at      timestamptz,
  checked_orders  jsonb,
  checked_roster  jsonb,
  no_order        jsonb,
  no_order_reason text,
  no_order_by     uuid,
  no_order_at     timestamptz,
  copied_by       uuid,
  copied_at       timestamptz,
  copied_print    text,
  version         int not null default 1,
  primary key (detachment_id, half_start)
);

create table if not exists public.timesheet_days (
  id            uuid primary key default gen_random_uuid(),
  detachment_id uuid not null references public.detachments(id),
  guard_id      uuid not null references public.employees(id),
  work_date     date not null,
  kind          text not null check (kind in ('worked', 'day_off', 'absent', 'leave', 'other_store')),
  shift         text check (shift in ('DS', 'NS')),
  hours         numeric(4,2) check (hours >= 0.5 and hours <= 24 and hours * 2 = trunc(hours * 2)),
  how           text not null check (how in ('record', 'rounded', 'kept', 'changed', 'filled', 'new_record')),
  reason        text check (reason in ('left_early', 'came_late', 'relief_late', 'wrong_entry', 'two_stores', 'no_reliever', 'store_closed',
                                       'store_request', 'training', 'handover', 'other')),
  known_by      text check (known_by in ('store_manager', 'store_logbook', 'other_guard', 'visited', 'other')),
  note          text check (char_length(note) <= 200),
  needs         text[] not null default '{}' check (needs <@ array['over_order', 'repeat_fill']::text[] and array_position(needs, null) is null),
  seen          jsonb not null,
  batch_id      uuid not null,
  saved_by      uuid not null,
  saved_at      timestamptz not null default now(),
  version       int not null default 1,
  constraint timesheet_days_one_per_store unique (detachment_id, guard_id, work_date),
  constraint timesheet_days_hours_only_worked check (case when kind = 'worked' then hours is not null and shift is not null else hours is null and shift is null end),
  constraint timesheet_days_fill_known_by check (not (how = 'filled' and kind = 'worked' and known_by is null)),
  constraint timesheet_days_other_needs_note check ((reason is distinct from 'other' and known_by is distinct from 'other') or coalesce(btrim(note), '') <> ''),
  constraint timesheet_days_needs_only_worked check (cardinality(needs) = 0 or kind = 'worked')
);
-- A guard never works two stores on one day.
create unique index if not exists timesheet_days_one_worked on public.timesheet_days (guard_id, work_date) where kind = 'worked';
create index if not exists timesheet_days_guard_date on public.timesheet_days (guard_id, work_date);

create table if not exists public.timesheet_empty_posts (
  id            uuid primary key default gen_random_uuid(),
  detachment_id uuid not null references public.detachments(id),
  work_date     date not null,
  shift         text not null check (shift in ('DS', 'NS')),
  posts         int not null check (posts > 0),
  reason        text check (reason in ('left_early', 'came_late', 'relief_late', 'wrong_entry', 'two_stores', 'no_reliever', 'store_closed',
                                       'store_request', 'training', 'handover', 'other')),
  note          text check (char_length(note) <= 200),
  saved_by      uuid not null,
  saved_at      timestamptz not null default now(),
  version       int not null default 1,
  constraint timesheet_empty_posts_one_per_shift unique (detachment_id, work_date, shift),
  constraint timesheet_empty_posts_other_needs_note check (reason is distinct from 'other' or coalesce(btrim(note), '') <> '')
);

create table if not exists public.timesheet_guards (
  id            uuid primary key default gen_random_uuid(),
  detachment_id uuid not null references public.detachments(id),
  guard_id      uuid not null references public.employees(id),
  from_date     date not null,
  to_date       date not null,
  added_by      uuid not null,
  added_at      timestamptz not null default now(),
  constraint timesheet_guards_one_per_start unique (detachment_id, guard_id, from_date),
  constraint timesheet_guards_one_half check (to_date >= from_date and extract(year from to_date) = extract(year from from_date)
    and extract(month from to_date) = extract(month from from_date) and (extract(day from from_date) <= 15) = (extract(day from to_date) <= 15))
);
create index if not exists timesheet_guards_guard on public.timesheet_guards (guard_id);

create table if not exists public.timesheet_requests (
  id                  uuid primary key default gen_random_uuid(),
  detachment_id       uuid not null references public.detachments(id),
  half_start          date not null check (extract(day from half_start) in (1, 16)),
  kind                text not null check (kind in ('two_stores', 'over_order', 'repeat_fill', 'sent_up')),
  guard_id            uuid references public.employees(id),
  work_date           date,
  shift               text check (shift in ('DS', 'NS')),
  other_detachment_id uuid references public.detachments(id),
  status              text not null default 'open' check (status in ('open', 'held', 'answered')),
  with_days           boolean not null default false,
  reason              text check (reason in ('left_early', 'came_late', 'relief_late', 'wrong_entry', 'two_stores', 'no_reliever', 'store_closed',
                                             'store_request', 'training', 'handover', 'other')),
  note                text check (char_length(note) <= 200),
  asked_by            uuid not null,
  asked_at            timestamptz not null default now(),
  answer              text,
  answered_by         uuid,
  answered_at         timestamptz,
  guards              int,
  hours               numeric(6,2),
  batch_id            uuid,
  constraint timesheet_requests_over_order_shape check (kind <> 'over_order' or (work_date is not null and shift is not null and guard_id is null)),
  constraint timesheet_requests_over_order_approved check (kind <> 'over_order' or answer is distinct from 'approve' or (guards is not null and hours is not null)),
  constraint timesheet_requests_other_needs_note check (reason is distinct from 'other' or coalesce(btrim(note), '') <> '')
);
create unique index if not exists timesheet_requests_one_waiting
  on public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, shift) nulls not distinct where status <> 'answered';
create index if not exists timesheet_requests_store_half on public.timesheet_requests (detachment_id, half_start);
create index if not exists timesheet_requests_other_store on public.timesheet_requests (other_detachment_id, half_start) where other_detachment_id is not null;
create index if not exists timesheet_requests_guard on public.timesheet_requests (guard_id) where guard_id is not null;

-- Append only, and no foreign key at all: a line outlives its store, guard and login.
create table if not exists public.timesheet_log (
  id            bigint generated always as identity primary key,
  at            timestamptz not null default now(),
  actor         uuid,
  action        text not null,
  detachment_id uuid,
  half_start    date,
  batch_id      uuid,
  guard_id      uuid,
  work_date     date,
  old           jsonb,
  new           jsonb
);
create index if not exists timesheet_log_batch on public.timesheet_log (batch_id, guard_id, work_date) where batch_id is not null;
create index if not exists timesheet_log_day on public.timesheet_log (guard_id, work_date, detachment_id);

-- table-grant-ok: timesheet_clients — which clients have the page; sessions and anon hold nothing and there is no policy; service_role reads, only migrations write.
-- table-grant-ok: timesheet_compare_stores — sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_periods — sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_days — sessions and anon hold nothing and there is no policy (guards' paid hours); service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_empty_posts — sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_guards — sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_requests — sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions write.
-- table-grant-ok: timesheet_log — the history; sessions and anon hold nothing and there is no policy; service_role reads, only the SECURITY DEFINER timesheet functions append.
alter table public.timesheet_clients        enable row level security;
alter table public.timesheet_compare_stores enable row level security;
alter table public.timesheet_periods        enable row level security;
alter table public.timesheet_days           enable row level security;
alter table public.timesheet_empty_posts    enable row level security;
alter table public.timesheet_guards         enable row level security;
alter table public.timesheet_requests       enable row level security;
alter table public.timesheet_log            enable row level security;
revoke all on table public.timesheet_clients, public.timesheet_compare_stores, public.timesheet_periods, public.timesheet_days, public.timesheet_empty_posts,
  public.timesheet_guards, public.timesheet_requests, public.timesheet_log from public, anon, authenticated, service_role;
grant select on table public.timesheet_clients, public.timesheet_compare_stores, public.timesheet_periods, public.timesheet_days, public.timesheet_empty_posts,
  public.timesheet_guards, public.timesheet_requests, public.timesheet_log to service_role;
revoke all on sequence public.timesheet_log_id_seq from public, anon, authenticated, service_role;

-- The first client with the page. No-op where it does not exist (a fresh replay).
insert into public.timesheet_clients (client_id)
select c.id from public.clients c where c.name = 'McDonalds'
on conflict (client_id) do nothing;

-- 3. The two internal steps. No grant to anyone: only the DEFINER functions of this feature call them.

-- The last step of every write and of a merge, and the ONLY thing that closes a request because of its days.
create or replace function public.timesheet__close_orphans(p_detachment uuid, p_half_start date)
returns void
language plpgsql
volatile
set search_path = public, pg_temp
as $function$
declare
  v_end    date := public.timesheet_half_end(p_half_start);
  v_oldest uuid;
  v_mine   boolean;
  r        record;
begin
  -- An "Extra duty" request (with_days false) is left alone, also when a day has joined it.
  for r in
    select q.id, q.kind, q.guard_id, q.work_date, q.shift, q.asked_by
      from public.timesheet_requests q
     where q.detachment_id = p_detachment and q.half_start = p_half_start and q.status <> 'answered' and q.with_days
       and q.kind in ('over_order', 'repeat_fill')
     order by q.id
  loop
    select (array_agg(d.saved_by order by d.saved_at, d.work_date, d.id))[1], coalesce(bool_or(d.saved_by = r.asked_by), false)
      into v_oldest, v_mine
      from public.timesheet_days d
     where d.detachment_id = p_detachment and d.work_date between p_half_start and v_end and r.kind = any (d.needs)
       and case r.kind when 'over_order' then d.work_date = r.work_date and d.shift = r.shift else d.guard_id = r.guard_id end;

    if v_oldest is null then
      update public.timesheet_requests set status = 'answered', answer = 'gone', answered_at = now() where id = r.id;
    elsif not v_mine then
      update public.timesheet_requests set asked_by = v_oldest where id = r.id;
    end if;
  end loop;
end
$function$;
revoke all on function public.timesheet__close_orphans(uuid, date) from public, anon, authenticated, service_role;

-- Gives a day back the row its last save replaced (Undo, Take it back, Refuse): the history line with the day's own batch, guard and date (not by store: a
-- merge may have moved the day). Everything comes back as it was, seen and saved_by too; only version goes up. No earlier row: the day is removed.
-- The caller writes its own history line.
create or replace function public.timesheet__put_back(p_day uuid)
returns void
language plpgsql
volatile
set search_path = public, pg_temp
as $function$
declare
  v_day public.timesheet_days%rowtype;
  v_was public.timesheet_days%rowtype;
  v_old jsonb;
begin
  select * into v_day from public.timesheet_days d where d.id = p_day for update;
  if not found then
    return;
  end if;
  select l.old into v_old
    from public.timesheet_log l
   where l.batch_id = v_day.batch_id and l.guard_id = v_day.guard_id and l.work_date = v_day.work_date and l.new ->> 'id' = v_day.id::text
   order by l.id
   limit 1;
  -- Never delete on a guess: a day without its line is a writer's mistake.
  if not found then
    raise exception 'timesheet: the history line of this saved day is missing';
  end if;
  if v_old is null or jsonb_typeof(v_old) = 'null' then
    delete from public.timesheet_days where id = v_day.id;
    return;
  end if;
  v_was := jsonb_populate_record(null::public.timesheet_days, v_old);
  update public.timesheet_days
     set kind = v_was.kind, shift = v_was.shift, hours = v_was.hours, how = v_was.how, reason = v_was.reason, known_by = v_was.known_by, note = v_was.note,
         needs = v_was.needs, seen = v_was.seen, batch_id = v_was.batch_id, saved_by = v_was.saved_by, saved_at = v_was.saved_at, version = v_day.version + 1
   where id = v_day.id;
end
$function$;
revoke all on function public.timesheet__put_back(uuid) from public, anon, authenticated, service_role;

-- 4. A store merge. public.merge_detachment moves a fixed list of tables by name, records detachment_merges and then deletes the old store: this trigger moves
-- the timesheet rows at that delete. It never refuses a merge.
create or replace function public.timesheet_follow_merge()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_dst  uuid;
  v_by   uuid;
  v_both date[];
  v_half date;
begin
  if not (exists (select 1 from public.timesheet_days t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_empty_posts t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_guards t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_compare_stores t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_periods t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_requests t where t.detachment_id = old.id)
          or exists (select 1 from public.timesheet_requests t where t.other_detachment_id = old.id)) then
    return old;
  end if;
  select m.dst_id, m.merged_by into v_dst, v_by
    from public.detachment_merges m
   where m.src_id = old.id and m.merge_txid = txid_current()
   order by m.merged_at desc
   limit 1;
  -- Not a merge: the foreign keys refuse the delete.
  if v_dst is null then
    return old;
  end if;

  -- The half months in which BOTH stores have something, worked out before anything moves.
  select coalesce(array_agg(x.h), '{}') into v_both
    from (
      select y.h
        from (
          select t.detachment_id as s, public.timesheet__half_start(t.work_date) as h from public.timesheet_days t where t.detachment_id in (old.id, v_dst)
          union all
          select t.detachment_id, public.timesheet__half_start(t.work_date) from public.timesheet_empty_posts t where t.detachment_id in (old.id, v_dst)
          union all
          select t.detachment_id, public.timesheet__half_start(t.from_date) from public.timesheet_guards t where t.detachment_id in (old.id, v_dst)
          union all
          select t.detachment_id, t.half_start from public.timesheet_periods t where t.detachment_id in (old.id, v_dst)
          union all
          select t.detachment_id, t.half_start from public.timesheet_requests t where t.detachment_id in (old.id, v_dst)
          union all
          select t.other_detachment_id, t.half_start from public.timesheet_requests t where t.other_detachment_id in (old.id, v_dst)
        ) y
       group by y.h
      having count(distinct y.s) = 2
    ) x;

  -- Periods. Both had something: the kept store's half month is open afterwards, and every signed or copied row is in the history as it was.
  insert into public.timesheet_log (actor, action, detachment_id, half_start, old)
  select v_by, 'merge_period', p.detachment_id, p.half_start, to_jsonb(p)
    from public.timesheet_periods p
   where p.detachment_id in (old.id, v_dst) and p.half_start = any (v_both);
  update public.timesheet_periods p
     set status = 'open', sa_employee_id = null, checked_by = null, checked_at = null, checked_orders = null, checked_roster = null,
         copied_by = null, copied_at = null, copied_print = null, version = p.version + 1
   where p.detachment_id = v_dst and p.half_start = any (v_both);
  -- The kept store had no row: the old one carries over, open; its "no order" answer was not the kept store's own.
  update public.timesheet_periods p
     set detachment_id = v_dst, status = 'open', sa_employee_id = null, checked_by = null, checked_at = null, checked_orders = null, checked_roster = null,
         no_order = null, no_order_reason = null, no_order_by = null, no_order_at = null, copied_by = null, copied_at = null, copied_print = null,
         version = p.version + 1
   where p.detachment_id = old.id and p.half_start = any (v_both)
     and not exists (select 1 from public.timesheet_periods k where k.detachment_id = v_dst and k.half_start = p.half_start);
  delete from public.timesheet_periods p where p.detachment_id = old.id and p.half_start = any (v_both);
  -- Only the old store had something: its row moves as it is, checked or not.
  update public.timesheet_periods set detachment_id = v_dst where detachment_id = old.id;

  -- Days. Same guard and date at both: the worked row stands, else the kept store's.
  with loser as (
    select case when s.kind = 'worked' then k.id else s.id end as id
      from public.timesheet_days s
      join public.timesheet_days k on k.detachment_id = v_dst and k.guard_id = s.guard_id and k.work_date = s.work_date
     where s.detachment_id = old.id
  ), gone as (
    delete from public.timesheet_days d using loser l where d.id = l.id returning d.*
  )
  insert into public.timesheet_log (actor, action, detachment_id, half_start, guard_id, work_date, old)
  select v_by, 'merge_dropped', g.detachment_id, public.timesheet__half_start(g.work_date), g.guard_id, g.work_date, to_jsonb(g) from gone g;
  update public.timesheet_days set detachment_id = v_dst where detachment_id = old.id;

  -- Empty posts, added guards, the compare row: on a clash the kept store's stands.
  with gone as (
    delete from public.timesheet_empty_posts s using public.timesheet_empty_posts k
     where s.detachment_id = old.id and k.detachment_id = v_dst and k.work_date = s.work_date and k.shift = s.shift
    returning s.*
  )
  insert into public.timesheet_log (actor, action, detachment_id, half_start, work_date, old)
  select v_by, 'merge_dropped', g.detachment_id, public.timesheet__half_start(g.work_date), g.work_date, to_jsonb(g) from gone g;
  update public.timesheet_empty_posts set detachment_id = v_dst where detachment_id = old.id;

  with gone as (
    delete from public.timesheet_guards s using public.timesheet_guards k
     where s.detachment_id = old.id and k.detachment_id = v_dst and k.guard_id = s.guard_id and k.from_date = s.from_date
    returning s.*
  )
  insert into public.timesheet_log (actor, action, detachment_id, half_start, guard_id, old)
  select v_by, 'merge_dropped', g.detachment_id, public.timesheet__half_start(g.from_date), g.guard_id, to_jsonb(g) from gone g;
  update public.timesheet_guards set detachment_id = v_dst where detachment_id = old.id;

  with gone as (
    delete from public.timesheet_compare_stores s
     where s.detachment_id = old.id and exists (select 1 from public.timesheet_compare_stores k where k.detachment_id = v_dst)
    returning s.*
  )
  insert into public.timesheet_log (actor, action, detachment_id, old)
  select v_by, 'merge_dropped', g.detachment_id, to_jsonb(g) from gone g;
  update public.timesheet_compare_stores set detachment_id = v_dst where detachment_id = old.id;

  -- Requests. One between the two stores has nothing left to ask; so has a second waiting one about the same thing.
  update public.timesheet_requests
     set status = 'answered', answer = 'merged', answered_by = v_by, answered_at = now()
   where status <> 'answered'
     and ((detachment_id = old.id and other_detachment_id = v_dst) or (detachment_id = v_dst and other_detachment_id = old.id));
  with twin as materialized (
    select s.id as loser, k.id as keeper, s.with_days
      from public.timesheet_requests s
      join public.timesheet_requests k on k.detachment_id = v_dst and k.status <> 'answered' and k.half_start = s.half_start and k.kind = s.kind
       and k.guard_id is not distinct from s.guard_id and k.work_date is not distinct from s.work_date and k.shift is not distinct from s.shift
     where s.detachment_id = old.id and s.status <> 'answered'
  ), kept as (
    -- "Extra duty" (with_days false) on either side stays one: it is not closed because of its days.
    update public.timesheet_requests q set with_days = q.with_days and t.with_days from twin t where q.id = t.keeper
  )
  update public.timesheet_requests q set status = 'answered', answer = 'merged', answered_by = v_by, answered_at = now() from twin t where q.id = t.loser;
  update public.timesheet_requests set detachment_id = v_dst where detachment_id = old.id;
  update public.timesheet_requests set other_detachment_id = v_dst where other_detachment_id = old.id;
  for v_half in select distinct q.half_start from public.timesheet_requests q where q.detachment_id = v_dst and q.status <> 'answered' order by 1 loop
    perform public.timesheet__close_orphans(v_dst, v_half);
  end loop;

  insert into public.timesheet_log (actor, action, detachment_id, old, new)
  values (v_by, 'merged', v_dst, jsonb_build_object('src_id', old.id), jsonb_build_object('dst_id', v_dst));
  return old;
end
$function$;
revoke all on function public.timesheet_follow_merge() from public, anon, authenticated, service_role;

create or replace trigger timesheet_follow_merge_del
before delete on public.detachments
for each row execute function public.timesheet_follow_merge();

-- Postconditions.
do $post$
declare
  v_bad   text[] := '{}';
  v_tbl   text;
  v_role  text;
  v_priv  text;
  v_sig   text;
begin
  foreach v_tbl in array array['timesheet_clients', 'timesheet_compare_stores', 'timesheet_periods', 'timesheet_days', 'timesheet_empty_posts',
                               'timesheet_guards', 'timesheet_requests', 'timesheet_log'] loop
    if not exists (select 1 from pg_class c where c.oid = to_regclass('public.' || v_tbl) and c.relrowsecurity)
       or exists (select 1 from pg_policy p where p.polrelid = to_regclass('public.' || v_tbl)) then
      v_bad := v_bad || format('%s: row security is off or a policy exists', v_tbl);
    end if;
    foreach v_priv in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      foreach v_role in array array['anon', 'authenticated'] loop
        if has_table_privilege(v_role, 'public.' || v_tbl, v_priv) then
          v_bad := v_bad || format('%s: %s holds %s', v_tbl, v_role, v_priv);
        end if;
      end loop;
      if has_table_privilege('service_role', 'public.' || v_tbl, v_priv) is distinct from (v_priv = 'SELECT') then
        v_bad := v_bad || format('%s: service_role has the wrong %s', v_tbl, v_priv);
      end if;
    end loop;
  end loop;

  foreach v_sig in array array['public.timesheet__half_start(date)', 'public.timesheet__close_orphans(uuid, date)', 'public.timesheet__put_back(uuid)',
                               'public.timesheet_follow_merge()'] loop
    foreach v_role in array array['public', 'anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(v_role, v_sig, 'EXECUTE') then
        v_bad := v_bad || format('%s is executable by %s', v_sig, v_role);
      end if;
    end loop;
  end loop;
  if has_function_privilege('public', 'public.timesheet_half_end(date)', 'EXECUTE') or has_function_privilege('anon', 'public.timesheet_half_end(date)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.timesheet_half_end(date)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.timesheet_half_end(date)', 'EXECUTE') then
    v_bad := v_bad || 'timesheet_half_end grants are not service_role only'::text;
  end if;

  if not exists (select 1 from pg_proc p where p.oid = to_regprocedure('public.timesheet_follow_merge()') and p.prosecdef
                    and p.proconfig = array['search_path=public, pg_temp']) then
    v_bad := v_bad || 'timesheet_follow_merge is not SECURITY DEFINER with its search_path pin'::text;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachments'::regclass and t.tgname = 'timesheet_follow_merge_del'
                    and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.timesheet_follow_merge()')
                    and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 8) = 8) then
    v_bad := v_bad || 'the BEFORE DELETE row trigger on detachments is missing'::text;
  end if;

  if cardinality(v_bad) > 0 then
    raise exception 'timesheet tables postcondition not met: %', array_to_string(v_bad, '; ');
  end if;
end
$post$;
