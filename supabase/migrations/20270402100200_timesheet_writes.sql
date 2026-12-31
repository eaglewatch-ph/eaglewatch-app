-- supabase/migrations/20270402100200_timesheet_writes.sql
--
-- EW #699, part 3 of 3 (database). The writes of the timesheet: save and undo days, guards added by hand, empty posts, requests and answers, the check of a
-- store's half month. Adds functions only; nothing existing is replaced. Goes live with 20270402100050.
--
-- Callable by the app (service_role only; p_actor is the user id the app's gate returned):
--   timesheet_save_days, timesheet_undo_batch, timesheet_add_guard, timesheet_remove_guard, timesheet_set_empty_posts, timesheet_set_no_order,
--   timesheet_ask, timesheet_take_back, timesheet_may_answer, timesheet_answer, timesheet_check_store, timesheet_open_again, timesheet_mark_copied,
--   timesheet_set_compare_store.
-- Internal (no grant to anyone): timesheet__lock, timesheet__log, timesheet__entry, timesheet__record_value, timesheet__on_list, timesheet__waits,
--   timesheet__day_refusal, timesheet__value_refusal, timesheet__write_day, timesheet__here_row, timesheet__here_waits.
--
-- EVERY WRITE, in this order: the actor's level (cheap: keeps outsiders off the locks) -> a save of days only: the advisory lock of its batch id, so that one id
-- is one press (nothing else takes it) -> the advisory lock of (store, half month), stores in uuid order ->
-- the guards FOR KEY SHARE in id order -> the stores FOR KEY SHARE in uuid order (employee, then store: the store merge's own order) -> the level AGAIN
-- (a right can be taken away during the wait) -> timesheet__facts in ONE statement: the stamp and everything "seen" come from that one snapshot -> checks ->
-- rows by (guard, date) -> timesheet__close_orphans -> history.
--
-- REPLIES are jsonb: status 'ok' | 'changed' | 'two_stores' | 'refused' (+ 'why'). Only "not allowed" raises (42501 timesheet_not_allowed); a call the app
-- cannot make raises 22023. Nothing is written unless the status is 'ok'.
--
-- ROLLBACK (after the app that calls them is rolled back):
--   do $rb$ begin
--     execute 'drop function if exists public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid), public.timesheet_undo_batch(uuid, uuid)';
--     execute 'drop function if exists public.timesheet_add_guard(uuid, uuid, uuid, date, date), public.timesheet_remove_guard(uuid, uuid)';
--     execute 'drop function if exists public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb), public.timesheet_open_again(uuid, uuid, date, text, text)';
--     execute 'drop function if exists public.timesheet_mark_copied(uuid, uuid, date, text, text), public.timesheet_set_compare_store(uuid, uuid, boolean)';
--     execute 'drop function if exists public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text), public.timesheet_may_answer(uuid, uuid)';
--     execute 'drop function if exists public.timesheet_take_back(uuid, uuid), public.timesheet_ask(uuid, uuid, date, text, text, uuid, date, text, text, text, jsonb)';
--     execute 'drop function if exists public.timesheet_set_no_order(uuid, uuid, date, text, numeric, numeric, text)';
--     execute 'drop function if exists public.timesheet_set_empty_posts(uuid, uuid, date, text, date, text, integer, text, text)';
--     execute 'drop function if exists public.timesheet__write_day(uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid, text, uuid), public.timesheet__value_refusal(jsonb, jsonb)';
--     execute 'drop function if exists public.timesheet__day_refusal(uuid, jsonb, jsonb, uuid), public.timesheet__waits(jsonb, uuid, date, text[], uuid)';
--     execute 'drop function if exists public.timesheet__on_list(jsonb, uuid, date), public.timesheet__record_value(jsonb), public.timesheet__entry(jsonb, uuid, date)';
--     execute 'drop function if exists public.timesheet__log(uuid, text, uuid, date, uuid, uuid, date, jsonb, jsonb), public.timesheet__lock(uuid[], date, uuid[])';
--     execute 'drop function if exists public.timesheet__here_waits(uuid, date, date, uuid), public.timesheet__here_row(public.timesheet_days)';
--   end $rb$;
--
-- replay-ok: reads only objects earlier migrations created.

-- 0. Prerequisites.
do $pre$
begin
  if to_regclass('public.timesheet_days') is null or to_regclass('public.branch_guard_slots') is null
     or to_regprocedure('public.timesheet__facts(uuid, date)') is null or to_regprocedure('public.timesheet__close_orphans(uuid, date)') is null
     or to_regprocedure('public.timesheet__put_back(uuid)') is null
     or to_regprocedure('public.timesheet__may_answer(uuid, text, uuid, uuid, uuid, date, text)') is null then
    raise exception 'timesheet writes: a table or function they need is missing; nothing changed';
  end if;
end
$pre$;

-- ===== 1. the steps every write shares ===============================================================================================================

create or replace function public.timesheet__lock(p_stores uuid[], p_half_start date, p_guards uuid[])
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_store uuid;
begin
  -- Every write waits on a lock here and then reads again: that needs a fresh snapshot per statement. Under repeatable read the wait ends with the old snapshot,
  -- so two presses of one batch id would both be written.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'timesheet: a write needs a read committed transaction' using errcode = '22023';
  end if;
  for v_store in select distinct s.id from unnest(p_stores) s(id) where s.id is not null and p_half_start is not null order by s.id loop
    perform pg_advisory_xact_lock(hashtextextended('timesheet:' || v_store || ':' || to_char(p_half_start, 'YYYY-MM-DD'), 0));
  end loop;
  perform 1 from public.employees e where e.id = any (p_guards) order by e.id for key share;
  perform 1 from public.detachments d where d.id = any (p_stores) order by d.id for key share;
end
$function$;
revoke all on function public.timesheet__lock(uuid[], date, uuid[]) from public, anon, authenticated, service_role;

create or replace function public.timesheet__log(p_actor uuid, p_action text, p_detachment uuid, p_half_start date, p_batch uuid, p_guard uuid, p_date date,
                                                 p_old jsonb, p_new jsonb)
returns void
language sql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, old, new)
  values (p_actor, p_action, p_detachment, p_half_start, p_batch, p_guard, p_date, p_old, p_new)
$function$;
revoke all on function public.timesheet__log(uuid, text, uuid, date, uuid, uuid, date, jsonb, jsonb) from public, anon, authenticated, service_role;

-- Whether this row, under the batch it has now, was written by a "here" answer: its history line says so. A day of another store is the other half of one only
-- then. A shared batch id alone is not enough, a save takes its batch from the caller.
create or replace function public.timesheet__here_row(p_row public.timesheet_days)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select exists (select 1 from public.timesheet_log l
                  where l.batch_id = p_row.batch_id and l.guard_id = p_row.guard_id and l.work_date = p_row.work_date and l.action = 'answer:here'
                    and l.new ->> 'id' = p_row.id::text)
$function$;
revoke all on function public.timesheet__here_row(public.timesheet_days) from public, anon, authenticated, service_role;

-- Whether this store holds a day a "here" answer wrote whose other half (the same batch, guard and date at another store) still waits. A refusal or a take back
-- there puts this store's day back, so until then nothing is written or signed over it. p_guard null = any guard.
create or replace function public.timesheet__here_waits(p_detachment uuid, p_from date, p_to date, p_guard uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select exists (select 1 from public.timesheet_days t
                   join public.timesheet_days o on o.batch_id = t.batch_id and o.guard_id = t.guard_id and o.work_date = t.work_date
                                               and o.detachment_id <> t.detachment_id
                  where t.detachment_id = p_detachment and t.work_date between p_from and p_to and (p_guard is null or t.guard_id = p_guard)
                    and cardinality(o.needs) > 0 and public.timesheet__here_row(t))
$function$;
revoke all on function public.timesheet__here_waits(uuid, date, date, uuid) from public, anon, authenticated, service_role;

-- One guard's element of a facts list (records, days) for one date.
create or replace function public.timesheet__entry(p_list jsonb, p_guard uuid, p_date date)
returns jsonb
language sql
immutable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select e from jsonb_array_elements(p_list) e where e ->> 'guard_id' = p_guard::text and e ->> 'work_date' = to_char(p_date, 'YYYY-MM-DD') limit 1
$function$;
revoke all on function public.timesheet__entry(jsonb, uuid, date) from public, anon, authenticated, service_role;

-- A time record as the value a saved day would hold: kind, shift, hours.
create or replace function public.timesheet__record_value(p_record jsonb)
returns jsonb
language sql
immutable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select case
    when p_record is null or jsonb_typeof(p_record) <> 'object' then null
    when p_record ->> 'status' = 'present' then jsonb_build_object('kind', 'worked', 'shift', p_record ->> 'shift',
           'hours', coalesce((p_record ->> 'hours_rendered')::numeric, (p_record ->> 'hours_worked')::numeric))
    else jsonb_build_object('kind', p_record ->> 'status', 'shift', null, 'hours', null)
  end
$function$;
revoke all on function public.timesheet__record_value(jsonb) from public, anon, authenticated, service_role;

-- Roster spans with a different `via` can overlap: "on the list" is any span that holds the day.
create or replace function public.timesheet__on_list(p_facts jsonb, p_guard uuid, p_date date)
returns boolean
language sql
immutable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select exists (select 1 from jsonb_array_elements(p_facts -> 'roster') e
                  where e ->> 'guard_id' = p_guard::text and p_date between (e ->> 'from_date')::date and (e ->> 'to_date')::date)
$function$;
revoke all on function public.timesheet__on_list(jsonb, uuid, date) from public, anon, authenticated, service_role;

-- Is something waiting about this guard and date (or, with p_shifts, a question about one of those shifts)? p_except = the request being answered.
create or replace function public.timesheet__waits(p_facts jsonb, p_guard uuid, p_date date, p_shifts text[], p_except uuid)
returns boolean
language sql
immutable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select coalesce(jsonb_array_length(public.timesheet__entry(p_facts -> 'days', p_guard, p_date) -> 'needs') > 0, false)
      or exists (select 1 from jsonb_array_elements(p_facts -> 'requests') q
                  where q ->> 'status' <> 'answered' and q ->> 'id' is distinct from p_except::text and q ->> 'work_date' = to_char(p_date, 'YYYY-MM-DD')
                    and (q ->> 'guard_id' = p_guard::text
                         or (q ->> 'kind' = 'sent_up' and q ->> 'guard_id' is null and q ->> 'shift' = any (p_shifts))))
$function$;
revoke all on function public.timesheet__waits(jsonb, uuid, date, text[], uuid) from public, anon, authenticated, service_role;

-- The refusals every written day shares.
create or replace function public.timesheet__day_refusal(p_actor uuid, p_facts jsonb, p_day jsonb, p_except uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_guard uuid := (p_day ->> 'guard_id')::uuid;
  v_date  date := (p_day ->> 'work_date')::date;
begin
  if public.timesheet_is_own(p_actor, v_guard) then
    return 'own_line';
  end if;
  if not public.timesheet__on_list(p_facts, v_guard, v_date) then
    return 'not_on_list';
  end if;
  if v_date > (now() at time zone 'Asia/Manila')::date then
    return 'not_yet';
  end if;
  if public.timesheet__waits(p_facts, v_guard, v_date,
       array[p_day ->> 'shift', public.timesheet__entry(p_facts -> 'days', v_guard, v_date) ->> 'shift',
             public.timesheet__entry(p_facts -> 'records', v_guard, v_date) ->> 'shift'], p_except)
     or public.timesheet__here_waits((p_facts ->> 'detachment_id')::uuid, v_date, v_date, v_guard) then
    return 'waiting';
  end if;
  return null;
end
$function$;
revoke all on function public.timesheet__day_refusal(uuid, jsonb, jsonb, uuid) from public, anon, authenticated, service_role;

-- May this value be written over what is there now? null, 'changed' or 'two_stores'.
create or replace function public.timesheet__value_refusal(p_facts jsonb, p_day jsonb)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_guard  uuid := (p_day ->> 'guard_id')::uuid;
  v_date   date := (p_day ->> 'work_date')::date;
  v_kind   text := p_day ->> 'kind';
  v_how    text := p_day ->> 'how';
  v_record jsonb := public.timesheet__entry(p_facts -> 'records', v_guard, v_date);
  v_saved  jsonb := public.timesheet__entry(p_facts -> 'days', v_guard, v_date);
  v_any    boolean;
  v_worked boolean;
begin
  select count(*) > 0, coalesce(bool_or(e ->> 'kind' = 'worked'), false) into v_any, v_worked
    from jsonb_array_elements(p_facts -> 'elsewhere') e
   where e ->> 'guard_id' = v_guard::text and e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD');

  -- A fill is for a day nobody says anything about; every other way keeps or changes something that is there.
  if (v_how = 'filled') = (v_record is not null or v_saved is not null or v_any) then
    return 'changed';
  end if;
  if v_how = 'new_record' then
    if v_record is not null then
      if public.timesheet__record_value(v_record)
         is distinct from jsonb_build_object('kind', v_kind, 'shift', p_day ->> 'shift', 'hours', (p_day ->> 'hours')::numeric) then
        return 'changed';
      end if;
    elsif not v_worked or v_kind <> 'other_store' then
      return 'changed';
    end if;
  end if;
  if v_kind = 'other_store' and (v_how not in ('kept', 'new_record') or not v_worked) then
    return 'changed';
  end if;
  if v_kind = 'worked' and v_worked then
    return 'two_stores';
  end if;
  return null;
end
$function$;
revoke all on function public.timesheet__value_refusal(jsonb, jsonb) from public, anon, authenticated, service_role;

-- Writes one checked day with its history line, and works out what it waits for. Returns whether it waits. p_seen: timesheet__seen of the caller's own facts.
-- p_approval_batch: set by a save, so that its Undo finds the approvals the save wrote itself.
create or replace function public.timesheet__write_day(p_actor uuid, p_detachment uuid, p_facts jsonb, p_day jsonb, p_seen jsonb, p_over jsonb, p_batch uuid,
                                                       p_action text, p_approval_batch uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_half   date := (p_facts ->> 'half_start')::date;
  v_guard  uuid := (p_day ->> 'guard_id')::uuid;
  v_date   date := (p_day ->> 'work_date')::date;
  v_kind   text := p_day ->> 'kind';
  v_shift  text := p_day ->> 'shift';
  v_needs  text[] := '{}';
  v_total  jsonb;
  v_silent jsonb;
  v_old    public.timesheet_days%rowtype;
  v_new    public.timesheet_days%rowtype;
begin
  -- Above the order: it counts when the actor may approve it, else it waits for head office.
  if coalesce((p_day ->> 'over_order')::boolean, false) then
    if v_kind <> 'worked' then
      raise exception 'timesheet: only worked hours can be above the order' using errcode = '22023';
    end if;
    if public.timesheet__may_answer(p_actor, 'over_order', p_detachment, null, null, v_date, v_shift) then
      if not exists (select 1 from public.timesheet_requests q
                      where q.detachment_id = p_detachment and q.half_start = v_half and q.kind = 'over_order' and q.work_date = v_date and q.shift = v_shift
                        and q.answer = 'approve' and q.batch_id = p_approval_batch) then
        select e into v_total from jsonb_array_elements(coalesce(p_over, '[]')) e
         where e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD') and e ->> 'shift' = v_shift limit 1;
        if v_total ->> 'guards' is null or v_total ->> 'hours' is null then
          raise exception 'timesheet: the totals of the shift are required to approve it' using errcode = '22023';
        end if;
        insert into public.timesheet_requests (detachment_id, half_start, kind, work_date, shift, status, reason, note, asked_by, answer, answered_by,
                                               answered_at, guards, hours, batch_id)
        values (p_detachment, v_half, 'over_order', v_date, v_shift, 'answered', p_day ->> 'reason', p_day ->> 'note', p_actor, 'approve', p_actor,
                now(), (v_total ->> 'guards')::int, (v_total ->> 'hours')::numeric, p_approval_batch);
      end if;
    else
      v_needs := array_append(v_needs, 'over_order');
      if not exists (select 1 from public.timesheet_requests q
                      where q.detachment_id = p_detachment and q.half_start = v_half and q.kind = 'over_order' and q.work_date = v_date and q.shift = v_shift
                        and q.status <> 'answered') then
        insert into public.timesheet_requests (detachment_id, half_start, kind, work_date, shift, with_days, reason, note, asked_by)
        values (p_detachment, v_half, 'over_order', v_date, v_shift, true, p_day ->> 'reason', p_day ->> 'note', p_actor);
      end if;
    end if;
  end if;

  -- A silent guard filled by hand two half months running: head office answers. Hours that rest on no record and on no worked day are a fill, however the
  -- call names them (a filled day off changed into 12 hours is one too).
  if v_kind = 'worked' and public.timesheet__entry(p_facts -> 'records', v_guard, v_date) is null
     and public.timesheet__entry(p_facts -> 'days', v_guard, v_date) ->> 'kind' is distinct from 'worked'
     and not exists (select 1 from jsonb_array_elements(p_facts -> 'elsewhere') e
                      where e ->> 'guard_id' = v_guard::text and e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD') and e ->> 'kind' = 'worked')
     and public.timesheet_level(p_actor, p_detachment, true) is distinct from 'office' then
    select e into v_silent from jsonb_array_elements(p_facts -> 'silent') e where e ->> 'guard_id' = v_guard::text;
    if (v_silent -> 'before' ->> 0)::boolean and (v_silent -> 'before' ->> 1)::boolean and not (v_silent ->> 'sounded_now')::boolean
       and not exists (select 1 from jsonb_array_elements(p_facts -> 'requests') q
                        where q ->> 'kind' = 'repeat_fill' and q ->> 'guard_id' = v_guard::text and q ->> 'answer' = 'approve') then
      v_needs := array_append(v_needs, 'repeat_fill');
      if not exists (select 1 from public.timesheet_requests q
                      where q.detachment_id = p_detachment and q.half_start = v_half and q.kind = 'repeat_fill' and q.guard_id = v_guard
                        and q.status <> 'answered') then
        insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, with_days, reason, note, asked_by)
        values (p_detachment, v_half, 'repeat_fill', v_guard, true, p_day ->> 'reason', p_day ->> 'note', p_actor);
      end if;
    end if;
  end if;

  select * into v_old from public.timesheet_days t where t.detachment_id = p_detachment and t.guard_id = v_guard and t.work_date = v_date for update;
  if v_old.id is null then
    insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, reason, known_by, note, needs, seen, batch_id, saved_by)
    values (p_detachment, v_guard, v_date, v_kind, v_shift, (p_day ->> 'hours')::numeric, p_day ->> 'how', p_day ->> 'reason', p_day ->> 'known_by',
            p_day ->> 'note', v_needs, p_seen, p_batch, p_actor)
    returning * into v_new;
  else
    update public.timesheet_days
       set kind = v_kind, shift = v_shift, hours = (p_day ->> 'hours')::numeric, how = p_day ->> 'how', reason = p_day ->> 'reason',
           known_by = p_day ->> 'known_by', note = p_day ->> 'note', needs = v_needs, seen = p_seen,
           batch_id = p_batch, saved_by = p_actor, saved_at = now(), version = v_old.version + 1
     where id = v_old.id
    returning * into v_new;
  end if;
  perform public.timesheet__log(p_actor, p_action, p_detachment, v_half, p_batch, v_guard, v_date,
                                case when v_old.id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return cardinality(v_needs) > 0;
end
$function$;
revoke all on function public.timesheet__write_day(uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid, text, uuid) from public, anon, authenticated, service_role;

-- ===== 2. days =======================================================================================================================================

create or replace function public.timesheet_save_days(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_days jsonb, p_over jsonb, p_batch uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts   jsonb;
  v_day     jsonb;
  v_why     text;
  v_saved   int := 0;
  v_waiting int := 0;
  v_index   text;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_batch is null or p_half_start is null or extract(day from p_half_start) not in (1, 16) or jsonb_typeof(p_days) is distinct from 'array' then
    raise exception 'timesheet_save_days: a half month, a list of days and a batch are required' using errcode = '22023';
  end if;
  if jsonb_array_length(p_days) not between 1 and 200
     or exists (select 1 from jsonb_array_elements(p_days) e
                 where e ->> 'guard_id' is null or e ->> 'work_date' is null or e ->> 'kind' is null or e ->> 'how' is null or e ->> 'how' = 'record')
     or (select count(distinct (e ->> 'guard_id', e ->> 'work_date')) from jsonb_array_elements(p_days) e) <> jsonb_array_length(p_days) then
    raise exception 'timesheet_save_days: 1 to 200 days, each guard and date once, none written as record' using errcode = '22023';
  end if;

  -- Two saves under one id for two half months or two stores take different store locks, and both would pass the batch checks below. Always before
  -- timesheet__lock, so the order of the locks is one way.
  perform pg_advisory_xact_lock(hashtextextended('timesheet-batch:' || p_batch, 0));
  perform public.timesheet__lock(array[p_detachment], p_half_start, array(select (e ->> 'guard_id')::uuid from jsonb_array_elements(p_days) e));
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  -- The same press again (a slow phone, a retry): the first answer, nothing written.
  select count(*), count(*) filter (where jsonb_array_length(l.new -> 'needs') > 0) into v_saved, v_waiting
    from public.timesheet_log l
   where l.batch_id = p_batch and l.action = 'save' and l.actor = p_actor and l.detachment_id = p_detachment and l.half_start = p_half_start;
  if v_saved > 0 then
    return jsonb_build_object('status', 'ok', 'saved', v_saved, 'waiting', v_waiting, 'batch', p_batch);
  end if;
  -- any other use of the id (another store, person, half month or action) is not a retry
  if exists (select 1 from public.timesheet_log l where l.batch_id = p_batch) then
    raise exception 'timesheet_save_days: a batch belongs to one press' using errcode = '22023';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp
     or exists (select 1 from jsonb_array_elements(p_days) e
                 where (e ->> 'expect_version')::int
                       is distinct from (public.timesheet__entry(v_facts -> 'days', (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date) ->> 'version')::int) then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  -- A checked store takes only Keep (the value it holds) and Use the new one, on a day whose records moved. What is written is checked again below.
  if v_facts -> 'period' ->> 'status' = 'checked'
     and exists (select 1 from jsonb_array_elements(p_days) e
                  cross join lateral (select public.timesheet__entry(v_facts -> 'days', (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date) as j) s
                  where not coalesce((s.j ->> 'moved')::boolean, false) or e ->> 'how' not in ('kept', 'new_record')
                     or (e ->> 'how' = 'kept' and jsonb_build_object('kind', s.j -> 'kind', 'shift', s.j -> 'shift', 'hours', s.j -> 'hours')
                                                  is distinct from jsonb_build_object('kind', e -> 'kind', 'shift', e -> 'shift', 'hours', e -> 'hours'))) then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  -- Nor anything while a day here is the other half of a transfer that still waits: the room it left would be used, and a refusal brings the day back.
  if v_facts -> 'period' ->> 'status' = 'checked'
     and public.timesheet__here_waits(p_detachment, p_half_start, (v_facts ->> 'half_end')::date, null) then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;

  for v_day in select e from jsonb_array_elements(p_days) e order by (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date loop
    v_why := public.timesheet__day_refusal(p_actor, v_facts, v_day, null);
    if v_why is not null then
      return jsonb_build_object('status', 'refused', 'why', v_why);
    end if;
    v_why := public.timesheet__value_refusal(v_facts, v_day);
    if v_why is not null then
      return jsonb_build_object('status', v_why);
    end if;
  end loop;

  -- All or nothing: a worked day saved at another store meanwhile undoes every day of this call.
  begin
    for v_day in select e from jsonb_array_elements(p_days) e order by (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date loop
      v_saved := v_saved + 1;
      if public.timesheet__write_day(p_actor, p_detachment, v_facts, v_day,
           public.timesheet__seen(v_facts, (v_day ->> 'guard_id')::uuid, (v_day ->> 'work_date')::date), p_over, p_batch, 'save', p_batch) then
        v_waiting := v_waiting + 1;
      end if;
    end loop;
    -- Under a signature nothing waits, and no date and shift goes UP past what was checked there unless an approval covers it (the comparison of
    -- timesheet_check_store, on the days and approvals as this save leaves them). Hours that go down or stay the same are taken.
    if v_facts -> 'period' ->> 'status' = 'checked' and (v_waiting > 0 or exists (
         select 1
           from (select to_char(d.work_date, 'YYYY-MM-DD') as work_date, d.shift, count(*) as guards, sum(d.hours) as hours
                   from public.timesheet_days d
                  where d.detachment_id = p_detachment and d.work_date between p_half_start and public.timesheet_half_end(p_half_start) and d.kind = 'worked'
                  group by d.work_date, d.shift) s
          cross join lateral (
            select count(*) as guards, coalesce(sum((w ->> 'hours')::numeric), 0) as hours
              from jsonb_array_elements(v_facts -> 'days') w
             where w ->> 'kind' = 'worked' and w ->> 'work_date' = s.work_date and w ->> 'shift' = s.shift) was
          cross join lateral (
            select coalesce(max(q.guards), 0) as guards, coalesce(max(q.hours), 0) as hours
              from public.timesheet_requests q
             where q.detachment_id = p_detachment and q.half_start = p_half_start and q.kind = 'over_order' and q.answer = 'approve'
               and q.work_date = s.work_date::date and q.shift = s.shift) a
          where (s.guards > was.guards
                 and s.guards > greatest(coalesce((v_facts -> 'period' -> 'checked_orders' -> s.work_date -> lower(s.shift) ->> 'n')::numeric, 0), a.guards))
             or (s.hours > was.hours
                 and s.hours > greatest(coalesce((v_facts -> 'period' -> 'checked_orders' -> s.work_date -> lower(s.shift) ->> 'h')::numeric, 0), a.hours)))) then
      raise sqlstate 'TS001';   -- takes every write of this call back
    end if;
  exception
    when unique_violation then
      get stacked diagnostics v_index = constraint_name;
      if v_index <> 'timesheet_days_one_worked' then
        raise;
      end if;
      return jsonb_build_object('status', 'two_stores');
    when sqlstate 'TS001' then
      return jsonb_build_object('status', 'refused', 'why', 'over_order');
  end;
  perform public.timesheet__close_orphans(p_detachment, p_half_start);
  return jsonb_build_object('status', 'ok', 'saved', v_saved, 'waiting', v_waiting, 'batch', p_batch);
end
$function$;

-- Takes back one press of timesheet_save_days: the same person, every row still as that press wrote it.
create or replace function public.timesheet_undo_batch(p_actor uuid, p_batch uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_det    uuid;
  v_half   date;
  v_mine   boolean;
  v_guards uuid[];
  v_ids    uuid[];
  v_facts  jsonb;
  v_undo   uuid := gen_random_uuid();
  v_done   int := 0;
  v_index  text;
  v_row    public.timesheet_days%rowtype;
begin
  select (array_agg(l.detachment_id))[1], min(l.half_start), bool_and(l.actor = p_actor), array_agg(l.guard_id), array_agg((l.new ->> 'id')::uuid)
    into v_det, v_half, v_mine, v_guards, v_ids
    from public.timesheet_log l
   where l.batch_id = p_batch and l.action = 'save';
  if v_ids is null then
    return jsonb_build_object('status', 'refused', 'why', 'moved_on');
  end if;
  if not coalesce(v_mine, false) then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  -- where the rows are now: a store merge moves them
  v_det := coalesce((select t.detachment_id from public.timesheet_days t where t.id = any (v_ids) order by t.id limit 1), v_det);
  if not exists (select 1 from public.detachments d where d.id = v_det) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, v_det, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  perform public.timesheet__lock(array[v_det], v_half, v_guards);
  if not exists (select 1 from public.detachments d where d.id = v_det) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, v_det, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(v_det, v_half);
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if v_facts -> 'period' ->> 'status' = 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if exists (select 1 from public.timesheet_log l
              where l.batch_id = p_batch and l.action = 'save'
                and not exists (select 1 from public.timesheet_days t
                                 where t.id = (l.new ->> 'id')::uuid and t.detachment_id = v_det and t.batch_id = p_batch
                                   and t.version = (l.new ->> 'version')::int)) then
    return jsonb_build_object('status', 'refused', 'why', 'moved_on');
  end if;
  -- a question about a shift counts for the shift the day has now, the one it would get back, and the record's (it returns when the day goes), as a save
  if exists (select 1 from public.timesheet_log l
               join public.timesheet_days t on t.id = (l.new ->> 'id')::uuid
               join jsonb_array_elements(v_facts -> 'requests') q
                 on q ->> 'status' <> 'answered' and q ->> 'kind' in ('two_stores', 'sent_up') and q ->> 'work_date' = to_char(t.work_date, 'YYYY-MM-DD')
                and (q ->> 'guard_id' = t.guard_id::text
                     or (q ->> 'guard_id' is null
                         and q ->> 'shift' in (t.shift, l.old ->> 'shift', public.timesheet__entry(v_facts -> 'records', t.guard_id, t.work_date) ->> 'shift')))
              where l.batch_id = p_batch and l.action = 'save') then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;

  begin
    for v_row in select * from public.timesheet_days t where t.id = any (v_ids) order by t.guard_id, t.work_date for update loop
      perform public.timesheet__put_back(v_row.id);
      perform public.timesheet__log(p_actor, 'undo', v_det, v_half, v_undo, v_row.guard_id, v_row.work_date, to_jsonb(v_row),
                                    (select to_jsonb(t) from public.timesheet_days t where t.id = v_row.id));
      v_done := v_done + 1;
    end loop;
  exception when unique_violation then
    get stacked diagnostics v_index = constraint_name;
    if v_index <> 'timesheet_days_one_worked' then
      raise;
    end if;
    return jsonb_build_object('status', 'two_stores');
  end;
  -- the approvals this press wrote itself no longer count
  update public.timesheet_requests q set answer = 'withdrawn' where q.batch_id = p_batch and q.status = 'answered' and q.answer = 'approve';
  perform public.timesheet__close_orphans(v_det, v_half);
  return jsonb_build_object('status', 'ok', 'undone', v_done);
end
$function$;

-- ===== 3. guards added by hand =======================================================================================================================

create or replace function public.timesheet_add_guard(p_actor uuid, p_detachment uuid, p_guard uuid, p_from date, p_to date)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  c_exits constant text[] := array['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'];
  v_half  date;
  v_old   public.timesheet_guards%rowtype;
  v_new   public.timesheet_guards%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  v_half := public.timesheet__half_start(p_from);
  if p_guard is null or p_from is null or p_to is null or p_to < p_from or p_to > public.timesheet_half_end(v_half) then
    raise exception 'timesheet_add_guard: a guard and days of one half month are required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], v_half, array[p_guard]);
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if exists (select 1 from public.detachments d where d.id = p_detachment and d.dar_owns_hours_from <= public.timesheet_half_end(v_half)) then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if exists (select 1 from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = v_half and p.status = 'checked') then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if public.timesheet_is_own(p_actor, p_guard) then
    return jsonb_build_object('status', 'refused', 'why', 'own_line');
  end if;
  -- The hard line for the client: a guard of one of its stores, or the reliever (slot 5) of this store's group. An unknown id gets the same answer.
  if not exists (
    select 1 from public.employees e join public.detachments s on s.id = p_detachment
     where e.id = p_guard
       and ((coalesce(e.status, '') <> all (c_exits)
             and exists (select 1 from public.detachments h where h.id = e.detachment_id and h.client_id = s.client_id))
         or (e.status in ('on_duty', 'borrowed')
             and exists (select 1 from public.detachments o join public.branch_guard_slots b on b.detachment_id = o.id and b.slot_number = 5
                          where b.employee_id = e.id
                            and (o.id = s.id or (o.client_id = s.client_id and o.store_group = s.store_group and o.status in ('operational', 'single_post'))))))) then
    return jsonb_build_object('status', 'refused', 'why', 'not_in_pool');
  end if;

  select * into v_old from public.timesheet_guards g where g.detachment_id = p_detachment and g.guard_id = p_guard and g.from_date = p_from for update;
  if v_old.id is null then
    insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (p_detachment, p_guard, p_from, p_to, p_actor)
    returning * into v_new;
  elsif v_old.to_date >= p_to then
    return jsonb_build_object('status', 'ok', 'id', v_old.id);
  else
    update public.timesheet_guards set to_date = p_to where id = v_old.id returning * into v_new;
  end if;
  perform public.timesheet__log(p_actor, 'add_guard', p_detachment, v_half, null, p_guard, null,
                                case when v_old.id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return jsonb_build_object('status', 'ok', 'id', v_new.id);
end
$function$;

create or replace function public.timesheet_remove_guard(p_actor uuid, p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_row  public.timesheet_guards%rowtype;
  v_det  uuid;
  v_half date;
begin
  select * into v_row from public.timesheet_guards g where g.id = p_id;
  if v_row.id is null then
    return jsonb_build_object('status', 'changed');
  end if;
  v_det := v_row.detachment_id;
  if public.timesheet_level(p_actor, v_det, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  v_half := public.timesheet__half_start(v_row.from_date);
  perform public.timesheet__lock(array[v_det], v_half, array[v_row.guard_id]);
  select * into v_row from public.timesheet_guards g where g.id = p_id and g.detachment_id = v_det for update;
  if v_row.id is null or not exists (select 1 from public.detachments d where d.id = v_det) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, v_det, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if exists (select 1 from public.detachments d where d.id = v_det and d.dar_owns_hours_from <= public.timesheet_half_end(v_half)) then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if exists (select 1 from public.timesheet_periods p where p.detachment_id = v_det and p.half_start = v_half and p.status = 'checked') then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if public.timesheet_is_own(p_actor, v_row.guard_id) then
    return jsonb_build_object('status', 'refused', 'why', 'own_line');
  end if;
  if exists (select 1 from public.timesheet_days t
              where t.detachment_id = v_det and t.guard_id = v_row.guard_id and t.work_date between v_row.from_date and v_row.to_date) then
    return jsonb_build_object('status', 'refused', 'why', 'has_days');
  end if;
  if exists (select 1 from public.timesheet_requests q
              where q.status <> 'answered' and (q.detachment_id = v_det or q.other_detachment_id = v_det)
                and q.guard_id = v_row.guard_id and q.work_date between v_row.from_date and v_row.to_date) then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;
  delete from public.timesheet_guards g where g.id = v_row.id;
  perform public.timesheet__log(p_actor, 'remove_guard', v_det, v_half, null, v_row.guard_id, null, to_jsonb(v_row), null);
  return jsonb_build_object('status', 'ok');
end
$function$;

-- ===== 4. empty posts and "no order" =================================================================================================================

-- "Post was empty": how many posts of a shift had nobody. 0 removes the row.
create or replace function public.timesheet_set_empty_posts(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_work_date date, p_shift text,
                                                            p_posts int, p_reason text, p_note text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts jsonb;
  v_old   public.timesheet_empty_posts%rowtype;
  v_new   public.timesheet_empty_posts%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or p_work_date is null
     or p_work_date not between p_half_start and public.timesheet_half_end(p_half_start) or p_posts is null or p_posts < 0
     or coalesce(p_shift not in ('DS', 'NS'), true) then
    raise exception 'timesheet_set_empty_posts: a date of the half month, a shift and a number of posts are required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], p_half_start, '{}');
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if v_facts -> 'period' ->> 'status' = 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if p_work_date > (now() at time zone 'Asia/Manila')::date then
    return jsonb_build_object('status', 'refused', 'why', 'not_yet');
  end if;
  if exists (select 1 from jsonb_array_elements(v_facts -> 'requests') q
              where q ->> 'status' <> 'answered' and q ->> 'work_date' = to_char(p_work_date, 'YYYY-MM-DD') and q ->> 'shift' = p_shift) then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;

  select * into v_old from public.timesheet_empty_posts t where t.detachment_id = p_detachment and t.work_date = p_work_date and t.shift = p_shift for update;
  if p_posts = 0 then
    if v_old.id is null then
      return jsonb_build_object('status', 'ok');
    end if;
    delete from public.timesheet_empty_posts t where t.id = v_old.id;
  elsif v_old.id is null then
    insert into public.timesheet_empty_posts (detachment_id, work_date, shift, posts, reason, note, saved_by)
    values (p_detachment, p_work_date, p_shift, p_posts, p_reason, p_note, p_actor)
    returning * into v_new;
  else
    update public.timesheet_empty_posts
       set posts = p_posts, reason = p_reason, note = p_note, saved_by = p_actor, saved_at = now(), version = v_old.version + 1
     where id = v_old.id
    returning * into v_new;
  end if;
  perform public.timesheet__log(p_actor, 'empty_posts', p_detachment, p_half_start, null, null, p_work_date,
                                case when v_old.id is not null then to_jsonb(v_old) end, case when v_new.id is not null then to_jsonb(v_new) end);
  return jsonb_build_object('status', 'ok');
end
$function$;

-- A store with no permanent post order: how long its day and night shifts are, as the SA says. Both null clears it.
create or replace function public.timesheet_set_no_order(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_ds numeric, p_ns numeric,
                                                         p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts jsonb;
  v_set   boolean := p_ds is not null or p_ns is not null;
  v_old   public.timesheet_periods%rowtype;
  v_new   public.timesheet_periods%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or char_length(p_reason) > 200
     or exists (select 1 from unnest(array[p_ds, p_ns]) x(h) where x.h < 0.5 or x.h > 24 or x.h * 2 <> trunc(x.h * 2)) then
    raise exception 'timesheet_set_no_order: a half month and shift lengths in half hours are required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], p_half_start, '{}');
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if v_facts -> 'period' ->> 'status' = 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;

  select * into v_old from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = p_half_start for update;
  if not v_set and v_old.no_order is null then
    return jsonb_build_object('status', 'ok');
  end if;
  insert into public.timesheet_periods as p (detachment_id, half_start, no_order, no_order_reason, no_order_by, no_order_at)
  values (p_detachment, p_half_start, case when v_set then jsonb_build_object('ds', p_ds, 'ns', p_ns) end, case when v_set then p_reason end,
          case when v_set then p_actor end, case when v_set then now() end)
  on conflict (detachment_id, half_start) do update
     set no_order = excluded.no_order, no_order_reason = excluded.no_order_reason, no_order_by = excluded.no_order_by, no_order_at = excluded.no_order_at,
         version = p.version + 1
  returning * into v_new;
  perform public.timesheet__log(p_actor, 'no_order', p_detachment, p_half_start, null, null, null,
                                case when v_old.detachment_id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return jsonb_build_object('status', 'ok');
end
$function$;

-- ===== 5. requests and answers =======================================================================================================================

-- "This guard worked here" (two_stores), "send it up" (sent_up: a guard's day, or a shift when p_guard is null) and "Extra duty" (over_order, a shift).
-- A request writes no day. An SA may ask about their own line.
create or replace function public.timesheet_ask(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_kind text, p_guard uuid, p_work_date date,
                                                p_shift text, p_reason text, p_note text, p_over jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts  jsonb;
  v_others uuid[] := '{}';
  v_other  uuid;
  v_total  jsonb;
  v_may    boolean := false;
  v_new    public.timesheet_requests%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or p_work_date is null
     or p_work_date not between p_half_start and public.timesheet_half_end(p_half_start)
     or coalesce(p_kind not in ('two_stores', 'sent_up', 'over_order'), true)
     or (p_kind = 'two_stores' and p_guard is null)
     or (p_kind = 'sent_up' and p_guard is null and coalesce(p_shift not in ('DS', 'NS'), true))
     or (p_kind = 'over_order' and (p_guard is not null or coalesce(p_shift not in ('DS', 'NS'), true) or p_reason is null)) then
    raise exception 'timesheet_ask: a kind, a date of the half month and what it is about are required' using errcode = '22023';
  end if;
  -- "This guard worked here" counts at both stores: the other one is locked too, so a check there cannot slip past.
  if p_kind = 'two_stores' then
    v_others := array(select (e ->> 'detachment_id')::uuid
                        from jsonb_array_elements(public.timesheet__facts(p_detachment, p_half_start) -> 'elsewhere') e
                       where e ->> 'guard_id' = p_guard::text and e ->> 'work_date' = to_char(p_work_date, 'YYYY-MM-DD') and e ->> 'kind' = 'worked');
  end if;
  perform public.timesheet__lock(p_detachment || v_others, p_half_start, array[p_guard]);
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if v_facts -> 'period' ->> 'status' = 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if p_guard is not null and not public.timesheet__on_list(v_facts, p_guard, p_work_date) then
    return jsonb_build_object('status', 'refused', 'why', 'not_on_list');
  end if;
  if p_work_date > (now() at time zone 'Asia/Manila')::date then
    return jsonb_build_object('status', 'refused', 'why', 'not_yet');
  end if;
  if (p_guard is not null and public.timesheet__waits(v_facts, p_guard, p_work_date,
        array[public.timesheet__entry(v_facts -> 'days', p_guard, p_work_date) ->> 'shift',
              public.timesheet__entry(v_facts -> 'records', p_guard, p_work_date) ->> 'shift'], null))
     or (p_guard is null and exists (select 1 from jsonb_array_elements(v_facts -> 'requests') q
                                      where q ->> 'status' <> 'answered' and q ->> 'guard_id' is null and q ->> 'kind' in (p_kind, 'sent_up')
                                        and q ->> 'work_date' = to_char(p_work_date, 'YYYY-MM-DD') and q ->> 'shift' = p_shift)) then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;
  if p_kind = 'two_stores' then
    -- the page showed a worked row elsewhere; a saved one names the store first
    select (e ->> 'detachment_id')::uuid into v_other
      from jsonb_array_elements(v_facts -> 'elsewhere') e
     where e ->> 'guard_id' = p_guard::text and e ->> 'work_date' = to_char(p_work_date, 'YYYY-MM-DD') and e ->> 'kind' = 'worked'
     order by (e ->> 'from') desc, e ->> 'detachment_id'
     limit 1;
    if not found or not coalesce(v_other = any (v_others), v_other is null) then
      return jsonb_build_object('status', 'changed');
    end if;
  end if;

  if p_kind = 'over_order' then
    v_may := public.timesheet__may_answer(p_actor, 'over_order', p_detachment, null, null, p_work_date, p_shift);
  end if;
  if v_may then
    select e into v_total from jsonb_array_elements(coalesce(p_over, '[]')) e
     where e ->> 'work_date' = to_char(p_work_date, 'YYYY-MM-DD') and e ->> 'shift' = p_shift limit 1;
    if v_total ->> 'guards' is null or v_total ->> 'hours' is null then
      raise exception 'timesheet: the totals of the shift are required to approve it' using errcode = '22023';
    end if;
  end if;
  insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, shift, other_detachment_id, status, reason, note, asked_by,
                                         answer, answered_by, answered_at, guards, hours)
  values (p_detachment, p_half_start, p_kind, p_guard, p_work_date, case when p_guard is null then p_shift end, v_other,
          case when v_may then 'answered' else 'open' end, p_reason, p_note, p_actor,
          case when v_may then 'approve' end, case when v_may then p_actor end, case when v_may then now() end,
          (v_total ->> 'guards')::int, (v_total ->> 'hours')::numeric)
  returning * into v_new;
  perform public.timesheet__log(p_actor, 'ask', p_detachment, p_half_start, null, null, null, null, to_jsonb(v_new));
  return jsonb_build_object('status', 'ok', 'request', v_new.id);
end
$function$;

-- "Take it back": for whoever asked, and for whoever saved a day that waits for it. It decides no hours, so it takes no stamp and replies with the status alone.
-- A "here" answer writes a day at both stores under one batch: when the day that waits is put back, the other store's day goes back with it (until then nothing
-- else writes it: timesheet__here_waits). Both stores are locked, in one call. A day of another store counts only with that answer's history line
-- (timesheet__here_row).
create or replace function public.timesheet_take_back(p_actor uuid, p_request uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_q     public.timesheet_requests%rowtype;
  v_now   public.timesheet_requests%rowtype;
  v_batch  uuid := gen_random_uuid();
  v_stores uuid[];
  v_ids    uuid[];
  v_row    public.timesheet_days%rowtype;
begin
  select * into v_q from public.timesheet_requests q where q.id = p_request;
  if v_q.id is null then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, v_q.detachment_id, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  v_stores := array[v_q.detachment_id, v_q.other_detachment_id] || array(
    select o.detachment_id from public.timesheet_days t
      join public.timesheet_days o on o.batch_id = t.batch_id and o.guard_id = t.guard_id and o.work_date = t.work_date
     where t.detachment_id = v_q.detachment_id and v_q.kind = any (t.needs) and public.timesheet__here_row(o));
  perform public.timesheet__lock(v_stores, v_q.half_start,
    v_q.guard_id || array(select t.guard_id from public.timesheet_days t where t.detachment_id = v_q.detachment_id and v_q.kind = any (t.needs)));
  select * into v_now from public.timesheet_requests q where q.id = p_request for update;
  -- answered meanwhile, or a store merge moved it (then other locks are needed)
  if v_now.id is null or v_now.status = 'answered' or v_now.detachment_id <> v_q.detachment_id
     or v_now.other_detachment_id is distinct from v_q.other_detachment_id then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, v_now.detachment_id, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  -- the actor's own days that wait for THIS request (only over_order and repeat_fill make days wait)
  -- each with itself, and with the other store's day of the same "here" answer
  select coalesce(array_agg(o.id), '{}') into v_ids
    from public.timesheet_days t
    join public.timesheet_days o on o.batch_id = t.batch_id and o.guard_id = t.guard_id and o.work_date = t.work_date
                                and (o.id = t.id or public.timesheet__here_row(o))
   where t.detachment_id = v_now.detachment_id and t.work_date between v_now.half_start and public.timesheet_half_end(v_now.half_start)
     and t.saved_by = p_actor and v_now.kind = any (t.needs)
     and case v_now.kind when 'over_order' then t.work_date = v_now.work_date and t.shift = v_now.shift else t.guard_id = v_now.guard_id end;
  if v_now.asked_by <> p_actor and cardinality(v_ids) = 0 then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  -- a day that began to wait after the stores were read can have its other half at a store that is not locked
  if exists (select 1 from public.timesheet_days t where t.id = any (v_ids) and t.detachment_id <> all (array_remove(v_stores, null))) then
    return jsonb_build_object('status', 'changed');
  end if;

  if v_now.kind in ('over_order', 'repeat_fill') then
    -- this store's day goes back first: only one of the two stores may say worked
    for v_row in select * from public.timesheet_days t where t.id = any (v_ids)
                  order by t.detachment_id <> v_now.detachment_id, t.guard_id, t.work_date for update loop
      perform public.timesheet__put_back(v_row.id);
      perform public.timesheet__log(p_actor, 'take_back', v_row.detachment_id, v_now.half_start, v_batch, v_row.guard_id, v_row.work_date, to_jsonb(v_row),
                                    (select to_jsonb(t) from public.timesheet_days t where t.id = v_row.id));
    end loop;
    -- "Extra duty": what was asked is gone with its asker; somebody else's day may still wait.
    if v_now.kind = 'over_order' and v_now.asked_by = p_actor then
      update public.timesheet_requests set with_days = true where id = v_now.id;
    end if;
    perform public.timesheet__close_orphans(v_now.detachment_id, v_now.half_start);
  else
    update public.timesheet_requests set status = 'answered', answer = 'withdrawn', answered_by = p_actor, answered_at = now() where id = v_now.id;
  end if;
  perform public.timesheet__log(p_actor, 'take_back', v_now.detachment_id, v_now.half_start, null, null, null, to_jsonb(v_now),
                                (select to_jsonb(q) from public.timesheet_requests q where q.id = v_now.id));
  return jsonb_build_object('status', 'ok');
end
$function$;

create or replace function public.timesheet_may_answer(p_actor uuid, p_request uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
  select coalesce((select public.timesheet__may_answer(p_actor, q.kind, q.detachment_id, q.other_detachment_id, q.guard_id, q.work_date, q.shift)
                     from public.timesheet_requests q where q.id = p_request), false)
$function$;

-- approve / refuse (over_order, repeat_fill: head office), here / there (two_stores), done (sent_up), hold (all). An answer may change a checked store.
create or replace function public.timesheet_answer(p_actor uuid, p_request uuid, p_stamp text, p_other_stamp text, p_answer text, p_day jsonb, p_over jsonb,
                                                   p_note text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_q         public.timesheet_requests%rowtype;
  v_now       public.timesheet_requests%rowtype;
  v_on_page   boolean;
  v_facts     jsonb;
  v_other     jsonb;
  v_guard     uuid;
  v_date      date;
  v_day       jsonb;
  v_elsewhere jsonb;
  v_seen      jsonb;
  v_their_seen jsonb;
  v_total     jsonb;
  v_why       text;
  v_batch     uuid := gen_random_uuid();
  v_stores    uuid[];
  v_ids       uuid[];
  v_row       public.timesheet_days%rowtype;
  v_saved     int := 0;
  v_waiting   int := 0;
  v_index     text;
begin
  select * into v_q from public.timesheet_requests q where q.id = p_request;
  if v_q.id is null then
    return jsonb_build_object('status', 'changed');
  end if;
  if not public.timesheet__may_answer(p_actor, v_q.kind, v_q.detachment_id, v_q.other_detachment_id, v_q.guard_id, v_q.work_date, v_q.shift) then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  v_stores := array[v_q.detachment_id, v_q.other_detachment_id];
  -- a refusal also puts back the other store's day of a "here" answer: that store is locked in the same call, never in a later one
  if p_answer = 'refuse' then
    v_stores := v_stores || array(
      select o.detachment_id from public.timesheet_days t
        join public.timesheet_days o on o.batch_id = t.batch_id and o.guard_id = t.guard_id and o.work_date = t.work_date
       where t.detachment_id = v_q.detachment_id and v_q.kind = any (t.needs) and public.timesheet__here_row(o));
  end if;
  perform public.timesheet__lock(v_stores, v_q.half_start, array[v_q.guard_id, (p_day ->> 'guard_id')::uuid]);
  select * into v_now from public.timesheet_requests q where q.id = p_request for update;
  -- answered meanwhile, or a store merge moved it (then other locks are needed)
  if v_now.id is null or v_now.status = 'answered' or v_now.detachment_id <> v_q.detachment_id
     or v_now.other_detachment_id is distinct from v_q.other_detachment_id then
    return jsonb_build_object('status', 'changed');
  end if;
  if not public.timesheet__may_answer(p_actor, v_now.kind, v_now.detachment_id, v_now.other_detachment_id, v_now.guard_id, v_now.work_date, v_now.shift) then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if coalesce(p_answer <> all (case when v_now.kind in ('over_order', 'repeat_fill') then array['approve', 'refuse', 'hold']
                                    when v_now.kind = 'two_stores' then array['here', 'there', 'hold']
                                    else array['done', 'hold'] end), true) then
    raise exception 'timesheet_answer: not an answer of this kind of request' using errcode = '22023';
  end if;

  -- A store of a client without the page is never read into an answer, and never written.
  v_on_page := v_now.kind = 'two_stores'
    and exists (select 1 from public.detachments d join public.timesheet_clients c on c.client_id = d.client_id where d.id = v_now.other_detachment_id);
  -- ONE statement: both stores' facts are the same moment.
  select public.timesheet__facts(v_now.detachment_id, v_now.half_start),
         case when v_on_page then public.timesheet__facts(v_now.other_detachment_id, v_now.half_start) end
    into v_facts, v_other;
  if md5(v_facts::text) is distinct from p_stamp or (v_on_page and md5(v_other::text) is distinct from p_other_stamp) then
    return jsonb_build_object('status', 'changed');
  end if;

  if p_answer = 'hold' then
    update public.timesheet_requests set status = 'held' where id = v_now.id;
  else
    if p_answer <> 'refuse'
       and ((v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date
            or (v_other -> 'store' ->> 'dar_owns_hours_from')::date <= (v_other ->> 'half_end')::date) then
      return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
    end if;

    if v_now.kind in ('over_order', 'repeat_fill') then
      if p_answer = 'approve' and v_now.kind = 'over_order' then
        select e into v_total from jsonb_array_elements(coalesce(p_over, '[]')) e
         where e ->> 'work_date' = to_char(v_now.work_date, 'YYYY-MM-DD') and e ->> 'shift' = v_now.shift limit 1;
        if v_total ->> 'guards' is null or v_total ->> 'hours' is null then
          raise exception 'timesheet: the totals of the shift are required to approve it' using errcode = '22023';
        end if;
      end if;
      -- the days that carry this need: the shift's, or the guard's fills. A refusal takes with each the other store's day of the same "here" answer.
      v_ids := array(select o.id from public.timesheet_days t
                       join public.timesheet_days o on o.batch_id = t.batch_id and o.guard_id = t.guard_id and o.work_date = t.work_date
                                                   and (o.id = t.id or (p_answer = 'refuse' and public.timesheet__here_row(o)))
                      where t.detachment_id = v_now.detachment_id and v_now.kind = any (t.needs)
                        and t.work_date between v_now.half_start and public.timesheet_half_end(v_now.half_start)
                        and case v_now.kind when 'over_order' then t.work_date = v_now.work_date and t.shift = v_now.shift else t.guard_id = v_now.guard_id end);
      -- a day that began to wait after the stores were read can have its other half at a store that is not locked
      if exists (select 1 from public.timesheet_days t where t.id = any (v_ids) and t.detachment_id <> all (array_remove(v_stores, null))) then
        return jsonb_build_object('status', 'changed');
      end if;
      -- this store's day goes back first: only one of the two stores may say worked
      for v_row in select * from public.timesheet_days t where t.id = any (v_ids)
                    order by t.detachment_id <> v_now.detachment_id, t.guard_id, t.work_date for update loop
        if p_answer = 'approve' then
          update public.timesheet_days set needs = array_remove(needs, v_now.kind), version = version + 1 where id = v_row.id;
        else
          perform public.timesheet__put_back(v_row.id);
        end if;
        perform public.timesheet__log(p_actor, 'answer:' || p_answer, v_row.detachment_id, v_now.half_start, v_batch, v_row.guard_id, v_row.work_date,
                                      to_jsonb(v_row), (select to_jsonb(t) from public.timesheet_days t where t.id = v_row.id));
      end loop;
    else
      v_guard := coalesce(v_now.guard_id, (p_day ->> 'guard_id')::uuid);
      v_date := v_now.work_date;
      if (p_answer = 'here' and p_day is null)
         or (p_day is not null
             and ((p_day ->> 'guard_id')::uuid is distinct from v_guard or (p_day ->> 'work_date')::date is distinct from v_date
                  or coalesce(p_day ->> 'how', '') = 'record'
                  or (p_answer = 'here' and p_day ->> 'kind' is distinct from 'worked')
                  or (v_now.guard_id is null and p_day ->> 'kind' = 'worked' and p_day ->> 'shift' is distinct from v_now.shift))) then
        raise exception 'timesheet_answer: the day answered must be the day asked' using errcode = '22023';
      end if;
      if p_day is not null and (p_day ->> 'expect_version')::int
                               is distinct from (public.timesheet__entry(v_facts -> 'days', v_guard, v_date) ->> 'version')::int then
        return jsonb_build_object('status', 'changed');
      end if;

      v_day := case p_answer
                 when 'here' then p_day || jsonb_build_object('kind', 'worked', 'how', 'changed', 'reason', 'two_stores')
                 when 'there' then jsonb_build_object('guard_id', v_guard, 'work_date', v_date, 'kind', 'other_store', 'how', 'changed', 'reason', 'two_stores',
                                                      'note', coalesce(p_day ->> 'note', p_note))
                 else p_day
               end;
      if v_day is not null then
        v_why := public.timesheet__day_refusal(p_actor, v_facts, v_day, v_now.id);
        if v_why is null and v_other is not null
           and public.timesheet__waits(v_other, v_guard, v_date, array[v_day ->> 'shift', public.timesheet__entry(v_other -> 'days', v_guard, v_date) ->> 'shift',
                                       public.timesheet__entry(v_other -> 'records', v_guard, v_date) ->> 'shift'], v_now.id) then
          v_why := 'waiting';
        end if;
        if v_why is not null then
          return jsonb_build_object('status', 'refused', 'why', v_why);
        end if;
        select coalesce(jsonb_agg(e), '[]') into v_elsewhere from jsonb_array_elements(v_facts -> 'elsewhere') e
         where e ->> 'guard_id' = v_guard::text and e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD') and e ->> 'kind' = 'worked';
        if p_answer = 'done' then
          v_why := public.timesheet__value_refusal(v_facts, v_day);
        elsif p_answer = 'here' and exists (select 1 from jsonb_array_elements(v_elsewhere) e
                                             where (e ->> 'detachment_id')::uuid is distinct from v_now.other_detachment_id) then
          v_why := 'two_stores';   -- a third store says worked: this answer does not settle it
        elsif p_answer in ('here', 'there') and jsonb_array_length(v_elsewhere) = 0 then
          v_why := 'changed';      -- nobody else claims the guard: "there" would lose the hours, "here" would be a fill under another name
        end if;
        if v_why is not null then
          return jsonb_build_object('status', v_why);
        end if;

        v_seen := public.timesheet__seen(v_facts, v_guard, v_date);
        if p_answer = 'here' and v_on_page then
          -- What each of the two days saw is kept as it is AFTER the transfer, or both would read as moved at once. It is worked out from what is written
          -- here, never read again: a change that lands now must still show. The day there gives no row; the day here is a saved worked row for it.
          v_seen := jsonb_set(v_seen, '{elsewhere}', (
            select coalesce(jsonb_agg(u.e order by u.i), '[]') from jsonb_array_elements(v_seen -> 'elsewhere') with ordinality u(e, i)
             where u.e ->> 'detachment_id' is distinct from v_now.other_detachment_id::text));
          v_their_seen := public.timesheet__seen(v_other, v_guard, v_date);
          v_their_seen := jsonb_set(v_their_seen, '{elsewhere}', (
            select jsonb_agg(x.e order by (x.e ->> 'detachment_id')::uuid, x.e ->> 'from')
              from (select u.e from jsonb_array_elements(v_their_seen -> 'elsewhere') u(e) where u.e ->> 'detachment_id' is distinct from v_now.detachment_id::text
                    union all
                    select jsonb_build_object('guard_id', v_guard, 'work_date', v_date, 'kind', 'worked', 'from', 'saved',
                             'hours', (v_day ->> 'hours')::numeric(4,2), 'detachment_id', v_now.detachment_id,
                             'client_has_page', exists (select 1 from public.detachments d join public.timesheet_clients c on c.client_id = d.client_id
                                                         where d.id = v_now.detachment_id))) x(e)));
        end if;

        begin
          -- "here": the other store's day turns into "worked elsewhere" FIRST, so one guard is never worked at two stores.
          if p_answer = 'here' and v_on_page then
            perform public.timesheet__write_day(p_actor, v_now.other_detachment_id, v_other,
              jsonb_build_object('guard_id', v_guard, 'work_date', v_date, 'kind', 'other_store', 'how', 'changed', 'reason', 'two_stores', 'note', v_day ->> 'note'),
              v_their_seen, null, v_batch, 'answer:here', null);
            v_saved := v_saved + 1;
          end if;
          if public.timesheet__write_day(p_actor, v_now.detachment_id, v_facts, v_day, v_seen, p_over, v_batch,
                                         'answer:' || p_answer, null) then
            v_waiting := 1;
          end if;
          v_saved := v_saved + 1;
        exception when unique_violation then
          get stacked diagnostics v_index = constraint_name;
          if v_index <> 'timesheet_days_one_worked' then
            raise;
          end if;
          return jsonb_build_object('status', 'two_stores');
        end;
      end if;
    end if;
    update public.timesheet_requests
       set status = 'answered', answer = p_answer, answered_by = p_actor, answered_at = now(),
           guards = (v_total ->> 'guards')::int, hours = (v_total ->> 'hours')::numeric
     where id = v_now.id;
    perform public.timesheet__close_orphans(v_now.detachment_id, v_now.half_start);
    if v_on_page then
      perform public.timesheet__close_orphans(v_now.other_detachment_id, v_now.half_start);
    end if;
  end if;
  -- the answerer's note is kept in the history; the asker's note stays on the request
  perform public.timesheet__log(p_actor, 'answer:' || p_answer, v_now.detachment_id, v_now.half_start, null, null, null, to_jsonb(v_now),
    (select to_jsonb(q) || jsonb_build_object('answer_note', p_note) from public.timesheet_requests q where q.id = v_now.id));
  return jsonb_build_object('status', 'ok', 'saved', v_saved, 'waiting', v_waiting);
end
$function$;

-- ===== 6. the check of a store's half month ==========================================================================================================

-- "Check": p_days holds the record rows of the days nobody saved, p_orders what is ordered per date and shift {date: {ds: {n, h}, ns: {n, h}}}. Every guard
-- and day of the list ends up with a saved row, and the half month is signed with the store's SA.
create or replace function public.timesheet_check_store(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_days jsonb, p_orders jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  c_exits   constant text[] := array['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'];
  v_facts   jsonb;
  v_day     jsonb;
  v_guard   uuid;
  v_date    date;
  v_record  jsonb;
  v_worked  boolean;
  v_missing jsonb;
  v_batch   uuid := gen_random_uuid();
  v_row     public.timesheet_days%rowtype;
  v_new     public.timesheet_days%rowtype;
  v_old     public.timesheet_periods%rowtype;
  v_period  public.timesheet_periods%rowtype;
  v_sa      uuid;
  v_saved   int := 0;
  v_index   text;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or jsonb_typeof(p_days) is distinct from 'array'
     or jsonb_typeof(p_orders) is distinct from 'object' then
    raise exception 'timesheet_check_store: a half month, a list of days and the orders are required' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_days) e
              where e ->> 'guard_id' is null or e ->> 'work_date' is null or e ->> 'kind' is null or e ->> 'how' is distinct from 'record')
     or (select count(distinct (e ->> 'guard_id', e ->> 'work_date')) from jsonb_array_elements(p_days) e) <> jsonb_array_length(p_days) then
    raise exception 'timesheet_check_store: record rows only, each guard and date once' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], p_half_start, array(select (e ->> 'guard_id')::uuid from jsonb_array_elements(p_days) e));
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if v_facts -> 'period' ->> 'status' = 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'checked');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if (now() at time zone 'Asia/Manila')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'not_over');
  end if;
  -- the facts hold the requests of this store, also the ones another store asks about it
  if exists (select 1 from jsonb_array_elements(v_facts -> 'requests') q where q ->> 'status' <> 'answered')
     or exists (select 1 from jsonb_array_elements(v_facts -> 'days') d where jsonb_array_length(d -> 'needs') > 0)
     or public.timesheet__here_waits(p_detachment, p_half_start, public.timesheet_half_end(p_half_start), null) then
    return jsonb_build_object('status', 'refused', 'why', 'waiting');
  end if;

  -- a record row says what the record says
  for v_day in select e from jsonb_array_elements(p_days) e order by (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date loop
    v_guard := (v_day ->> 'guard_id')::uuid;
    v_date := (v_day ->> 'work_date')::date;
    if public.timesheet__entry(v_facts -> 'days', v_guard, v_date) is not null then
      return jsonb_build_object('status', 'changed');
    end if;
    if public.timesheet_is_own(p_actor, v_guard) then
      return jsonb_build_object('status', 'refused', 'why', 'own_line');
    end if;
    if not public.timesheet__on_list(v_facts, v_guard, v_date) then
      return jsonb_build_object('status', 'refused', 'why', 'not_on_list');
    end if;
    v_record := public.timesheet__record_value(public.timesheet__entry(v_facts -> 'records', v_guard, v_date));
    v_worked := exists (select 1 from jsonb_array_elements(v_facts -> 'elsewhere') e
                         where e ->> 'guard_id' = v_guard::text and e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD') and e ->> 'kind' = 'worked');
    if v_day ->> 'kind' = 'other_store' then
      if not v_worked or coalesce(v_record ->> 'kind' = 'worked', false) or v_day ->> 'shift' is not null or v_day ->> 'hours' is not null then
        return jsonb_build_object('status', 'refused', 'why', 'not_the_record');
      end if;
    elsif v_record is distinct from jsonb_build_object('kind', v_day ->> 'kind', 'shift', v_day ->> 'shift', 'hours', (v_day ->> 'hours')::numeric) then
      return jsonb_build_object('status', 'refused', 'why', 'not_the_record');
    elsif v_day ->> 'kind' = 'worked' and (v_day ->> 'shift' is null
          or coalesce((v_day ->> 'hours')::numeric not between 0.5 and 24 or mod((v_day ->> 'hours')::numeric, 0.5) <> 0, true)) then
      -- a saved day cannot hold it: it is rounded or completed and saved first
      return jsonb_build_object('status', 'refused', 'why', 'not_the_record');
    elsif v_day ->> 'kind' = 'worked' and v_worked then
      return jsonb_build_object('status', 'two_stores');
    end if;
  end loop;
  -- nobody signs for their own day: somebody else saved it, or it is not checked
  if exists (select 1 from jsonb_array_elements(v_facts -> 'days') d
              where d ->> 'saved_by' = p_actor::text and public.timesheet_is_own(p_actor, (d ->> 'guard_id')::uuid)) then
    return jsonb_build_object('status', 'refused', 'why', 'own_line');
  end if;
  -- moved: the record now differs from the saved value AND from what was seen at the save, or the hours at other stores changed
  if exists (select 1 from jsonb_array_elements(v_facts -> 'days') d
              cross join lateral (
                select public.timesheet__record_value(public.timesheet__entry(v_facts -> 'records', (d ->> 'guard_id')::uuid, (d ->> 'work_date')::date)) as live,
                       public.timesheet__record_value(d -> 'seen_record') as seen) x
              where (d ->> 'elsewhere_changed')::boolean
                 or (x.live is distinct from jsonb_build_object('kind', d -> 'kind', 'shift', d -> 'shift', 'hours', d -> 'hours')
                     and x.live is distinct from x.seen)) then
    return jsonb_build_object('status', 'refused', 'why', 'moved');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', m.guard_id, 'work_date', m.work_date) order by m.guard_id, m.work_date), '[]') into v_missing
    from (select distinct (r ->> 'guard_id')::uuid as guard_id, x.d::date as work_date
            from jsonb_array_elements(v_facts -> 'roster') r
           cross join lateral generate_series((r ->> 'from_date')::date::timestamp, (r ->> 'to_date')::date::timestamp, interval '1 day') x(d)) m
   where public.timesheet__entry(v_facts -> 'days', m.guard_id, m.work_date) is null
     and public.timesheet__entry(p_days, m.guard_id, m.work_date) is null;
  if exists (select 1 from jsonb_array_elements(v_missing) m where public.timesheet_is_own(p_actor, (m ->> 'guard_id')::uuid)) then
    return jsonb_build_object('status', 'refused', 'why', 'own_line');
  end if;
  if jsonb_array_length(v_missing) > 0 then
    return jsonb_build_object('status', 'refused', 'why', 'incomplete', 'missing', v_missing);
  end if;
  -- above the order: guards and hours of a date and shift, over the larger of the order and what head office approved
  if exists (
    select 1
      from (select w.work_date, w.shift, count(*) as guards, sum(w.hours) as hours
              from (select d ->> 'work_date' as work_date, d ->> 'shift' as shift, (d ->> 'hours')::numeric as hours
                      from jsonb_array_elements(v_facts -> 'days') d where d ->> 'kind' = 'worked'
                    union all
                    select d ->> 'work_date', d ->> 'shift', (d ->> 'hours')::numeric from jsonb_array_elements(p_days) d where d ->> 'kind' = 'worked') w
             group by w.work_date, w.shift) s
     cross join lateral (
       select coalesce(max((q ->> 'guards')::int), 0) as guards, coalesce(max((q ->> 'hours')::numeric), 0) as hours
         from jsonb_array_elements(v_facts -> 'requests') q
        where q ->> 'kind' = 'over_order' and q ->> 'answer' = 'approve' and q ->> 'work_date' = s.work_date and q ->> 'shift' = s.shift) a
     where s.guards > greatest(coalesce((p_orders -> s.work_date -> lower(s.shift) ->> 'n')::numeric, 0), a.guards)
        or s.hours > greatest(coalesce((p_orders -> s.work_date -> lower(s.shift) ->> 'h')::numeric, 0), a.hours)) then
    return jsonb_build_object('status', 'refused', 'why', 'over_order');
  end if;

  begin
    for v_day in select e from jsonb_array_elements(p_days) e order by (e ->> 'guard_id')::uuid, (e ->> 'work_date')::date loop
      v_guard := (v_day ->> 'guard_id')::uuid;
      v_date := (v_day ->> 'work_date')::date;
      insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, seen, batch_id, saved_by)
      values (p_detachment, v_guard, v_date, v_day ->> 'kind', v_day ->> 'shift', (v_day ->> 'hours')::numeric, 'record',
              public.timesheet__seen(v_facts, v_guard, v_date), v_batch, p_actor)
      returning * into v_new;
      perform public.timesheet__log(p_actor, 'check', p_detachment, p_half_start, v_batch, v_guard, v_date, null, to_jsonb(v_new));
      v_saved := v_saved + 1;
    end loop;
  exception when unique_violation then
    get stacked diagnostics v_index = constraint_name;
    if v_index <> 'timesheet_days_one_worked' then
      raise;
    end if;
    return jsonb_build_object('status', 'two_stores');
  end;
  -- any other day whose records moved: the check has seen what is there now
  for v_day in select d from jsonb_array_elements(v_facts -> 'days') d where (d ->> 'moved')::boolean
                order by (d ->> 'guard_id')::uuid, (d ->> 'work_date')::date loop
    v_guard := (v_day ->> 'guard_id')::uuid;
    v_date := (v_day ->> 'work_date')::date;
    select * into v_row from public.timesheet_days t where t.detachment_id = p_detachment and t.guard_id = v_guard and t.work_date = v_date for update;
    update public.timesheet_days set seen = public.timesheet__seen(v_facts, v_guard, v_date), version = v_row.version + 1 where id = v_row.id
    returning * into v_new;
    perform public.timesheet__log(p_actor, 'check', p_detachment, p_half_start, v_batch, v_guard, v_date, to_jsonb(v_row), to_jsonb(v_new));
  end loop;

  select s.employee_id into v_sa
    from public.detachment_supervisors s join public.employees e on e.id = s.employee_id
   where s.detachment_id = p_detachment and s.position = 'Security Assistant' and coalesce(e.status, '') <> all (c_exits)
   order by s.created_at, s.id
   limit 1;
  select * into v_old from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = p_half_start for update;
  insert into public.timesheet_periods as p (detachment_id, half_start, status, sa_employee_id, checked_by, checked_at, checked_orders, checked_roster)
  values (p_detachment, p_half_start, 'checked', v_sa, p_actor, now(), p_orders, v_facts -> 'roster')
  on conflict (detachment_id, half_start) do update
     set status = 'checked', sa_employee_id = excluded.sa_employee_id, checked_by = excluded.checked_by, checked_at = excluded.checked_at,
         checked_orders = excluded.checked_orders, checked_roster = excluded.checked_roster, version = p.version + 1
  returning * into v_period;
  perform public.timesheet__log(p_actor, 'check', p_detachment, p_half_start, v_batch, null, null,
                                case when v_old.detachment_id is not null then to_jsonb(v_old) end, to_jsonb(v_period));
  perform public.timesheet__close_orphans(p_detachment, p_half_start);
  return jsonb_build_object('status', 'ok', 'saved', v_saved);
end
$function$;

-- "Open again": the signature goes (it stays in the history), the days stay. p_stamp: the signature on the page, so that a late retry cannot take a newer one.
create or replace function public.timesheet_open_again(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts jsonb;
  v_old   public.timesheet_periods%rowtype;
  v_new   public.timesheet_periods%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or coalesce(btrim(p_reason), '') = '' or char_length(p_reason) > 200 then
    raise exception 'timesheet_open_again: a half month and a reason are required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], p_half_start, '{}');
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  select * into v_old from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = p_half_start for update;
  if v_old.status is distinct from 'checked' then
    return jsonb_build_object('status', 'changed');
  end if;
  update public.timesheet_periods
     set status = 'open', sa_employee_id = null, checked_by = null, checked_at = null, checked_orders = null, checked_roster = null, version = v_old.version + 1
   where detachment_id = p_detachment and half_start = p_half_start
  returning * into v_new;
  perform public.timesheet__log(p_actor, 'open_again', p_detachment, p_half_start, null, null, null, to_jsonb(v_old),
                                to_jsonb(v_new) || jsonb_build_object('reason', p_reason));
  return jsonb_build_object('status', 'ok');
end
$function$;

-- The page's numbers were copied to the sheet: only of a checked store, never of a store typed by hand to compare. p_print = what was copied.
create or replace function public.timesheet_mark_copied(p_actor uuid, p_detachment uuid, p_half_start date, p_stamp text, p_print text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_facts jsonb;
  v_old   public.timesheet_periods%rowtype;
  v_new   public.timesheet_periods%rowtype;
begin
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_half_start is null or extract(day from p_half_start) not in (1, 16) or coalesce(p_print, '') = '' then
    raise exception 'timesheet_mark_copied: a half month and what was copied are required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], p_half_start, '{}');
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if public.timesheet_level(p_actor, p_detachment, true) is null then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;

  v_facts := public.timesheet__facts(p_detachment, p_half_start);
  if md5(v_facts::text) is distinct from p_stamp then
    return jsonb_build_object('status', 'changed');
  end if;
  if (v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= (v_facts ->> 'half_end')::date then
    return jsonb_build_object('status', 'refused', 'why', 'dar_owned');
  end if;
  if v_facts -> 'period' ->> 'status' is distinct from 'checked' then
    return jsonb_build_object('status', 'refused', 'why', 'not_checked');
  end if;
  if exists (select 1 from public.timesheet_compare_stores c where c.detachment_id = p_detachment) then
    return jsonb_build_object('status', 'refused', 'why', 'compare_store');
  end if;
  select * into v_old from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = p_half_start for update;
  update public.timesheet_periods set copied_by = p_actor, copied_at = now(), copied_print = p_print, version = v_old.version + 1
   where detachment_id = p_detachment and half_start = p_half_start
  returning * into v_new;
  perform public.timesheet__log(p_actor, 'copied', p_detachment, p_half_start, null, null, null, to_jsonb(v_old), to_jsonb(v_new));
  return jsonb_build_object('status', 'ok');
end
$function$;

-- A store typed by hand to compare has no Copy. The head SA or head office says which.
create or replace function public.timesheet_set_compare_store(p_actor uuid, p_detachment uuid, p_on boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '15s'
as $function$
declare
  v_row public.timesheet_compare_stores%rowtype;
begin
  if coalesce(public.timesheet_level(p_actor, p_detachment, true) not in ('head_sa', 'office'), true) then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_on is null then
    raise exception 'timesheet_set_compare_store: on or off is required' using errcode = '22023';
  end if;
  perform public.timesheet__lock(array[p_detachment], null, '{}');
  if not exists (select 1 from public.detachments d where d.id = p_detachment) then
    return jsonb_build_object('status', 'changed');
  end if;
  if coalesce(public.timesheet_level(p_actor, p_detachment, true) not in ('head_sa', 'office'), true) then
    raise exception 'timesheet_not_allowed' using errcode = '42501';
  end if;
  if p_on then
    insert into public.timesheet_compare_stores (detachment_id, set_by) values (p_detachment, p_actor)
    on conflict (detachment_id) do nothing
    returning * into v_row;
  else
    delete from public.timesheet_compare_stores c where c.detachment_id = p_detachment returning * into v_row;
  end if;
  if v_row.detachment_id is not null then
    perform public.timesheet__log(p_actor, 'compare', p_detachment, null, null, null, null, case when not p_on then to_jsonb(v_row) end,
                                  case when p_on then to_jsonb(v_row) end);
  end if;
  return jsonb_build_object('status', 'ok');
end
$function$;

revoke all on function public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid), public.timesheet_undo_batch(uuid, uuid),
  public.timesheet_add_guard(uuid, uuid, uuid, date, date), public.timesheet_remove_guard(uuid, uuid),
  public.timesheet_set_empty_posts(uuid, uuid, date, text, date, text, integer, text, text),
  public.timesheet_set_no_order(uuid, uuid, date, text, numeric, numeric, text),
  public.timesheet_ask(uuid, uuid, date, text, text, uuid, date, text, text, text, jsonb),
  public.timesheet_take_back(uuid, uuid),
  public.timesheet_may_answer(uuid, uuid),
  public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text),
  public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb),
  public.timesheet_open_again(uuid, uuid, date, text, text),
  public.timesheet_mark_copied(uuid, uuid, date, text, text),
  public.timesheet_set_compare_store(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid), public.timesheet_undo_batch(uuid, uuid),
  public.timesheet_add_guard(uuid, uuid, uuid, date, date), public.timesheet_remove_guard(uuid, uuid),
  public.timesheet_set_empty_posts(uuid, uuid, date, text, date, text, integer, text, text),
  public.timesheet_set_no_order(uuid, uuid, date, text, numeric, numeric, text),
  public.timesheet_ask(uuid, uuid, date, text, text, uuid, date, text, text, text, jsonb),
  public.timesheet_take_back(uuid, uuid),
  public.timesheet_may_answer(uuid, uuid),
  public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text),
  public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb),
  public.timesheet_open_again(uuid, uuid, date, text, text),
  public.timesheet_mark_copied(uuid, uuid, date, text, text),
  public.timesheet_set_compare_store(uuid, uuid, boolean)
  to service_role;

-- Postconditions.
do $post$
declare
  v_bad  text[] := '{}';
  v_role text;
  f      record;
begin
  -- every function of this file: (signature, callable by the app)
  for f in select * from (values
      ('public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid)', true), ('public.timesheet_undo_batch(uuid, uuid)', true),
      ('public.timesheet_add_guard(uuid, uuid, uuid, date, date)', true), ('public.timesheet_remove_guard(uuid, uuid)', true),
      ('public.timesheet_set_empty_posts(uuid, uuid, date, text, date, text, integer, text, text)', true),
      ('public.timesheet_set_no_order(uuid, uuid, date, text, numeric, numeric, text)', true),
      ('public.timesheet_ask(uuid, uuid, date, text, text, uuid, date, text, text, text, jsonb)', true),
      ('public.timesheet_take_back(uuid, uuid)', true),
      ('public.timesheet_may_answer(uuid, uuid)', true),
      ('public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text)', true),
      ('public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)', true),
      ('public.timesheet_open_again(uuid, uuid, date, text, text)', true),
      ('public.timesheet_mark_copied(uuid, uuid, date, text, text)', true),
      ('public.timesheet_set_compare_store(uuid, uuid, boolean)', true),
      ('public.timesheet__lock(uuid[], date, uuid[])', false), ('public.timesheet__log(uuid, text, uuid, date, uuid, uuid, date, jsonb, jsonb)', false),
      ('public.timesheet__entry(jsonb, uuid, date)', false), ('public.timesheet__record_value(jsonb)', false),
      ('public.timesheet__on_list(jsonb, uuid, date)', false), ('public.timesheet__waits(jsonb, uuid, date, text[], uuid)', false),
      ('public.timesheet__day_refusal(uuid, jsonb, jsonb, uuid)', false), ('public.timesheet__value_refusal(jsonb, jsonb)', false),
      ('public.timesheet__write_day(uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid, text, uuid)', false),
      ('public.timesheet__here_row(public.timesheet_days)', false), ('public.timesheet__here_waits(uuid, date, date, uuid)', false)) v(sig, service)
  loop
    if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(f.sig) and p.prosecdef
                      and p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s', 'statement_timeout=15s']) then
      v_bad := v_bad || format('%s is not SECURITY DEFINER with its search_path and timeouts', f.sig);
    end if;
    foreach v_role in array array['public', 'anon', 'authenticated'] loop
      if has_function_privilege(v_role, f.sig, 'EXECUTE') then
        v_bad := v_bad || format('%s is executable by %s', f.sig, v_role);
      end if;
    end loop;
    if has_function_privilege('service_role', f.sig, 'EXECUTE') is distinct from f.service then
      v_bad := v_bad || format('%s has the wrong service_role EXECUTE', f.sig);
    end if;
  end loop;
  if cardinality(v_bad) > 0 then
    raise exception 'timesheet writes postcondition not met: %', array_to_string(v_bad, '; ');
  end if;
end
$post$;
