-- supabase/migrations/20270422100000_timesheet_save_says_repeat.sql
--
-- EW #827. One function of the timesheet is replaced; nothing else changes (no table, no grant).
--   timesheet_save_days adds "repeat": true to the answer of "the same press again" (a batch id that already has its save lines). Only the function can
--   tell: two identical presses at the same moment both read an empty history, and the second waits for the batch lock. A fresh save's answer is as before.
-- The body is the one of 20270402100200 with that one key.
--
-- ORDER: apply BEFORE the app code that goes with this file, so before the merge. The old app works with it (it ignores the extra key); the new app on the old
-- function would log a repeated save as a first one.
--
-- ROLLBACK: run the "create or replace" of timesheet_save_days in 20270402100200 again. The grants stay.
--
-- replay-ok: reads only objects earlier migrations created.
-- definer-grant-ok: timesheet_save_days — create or replace only; the revoke and grant of 20270402100200 stay (service_role only).

-- 0. Prerequisites.
do $pre$
begin
  if to_regprocedure('public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid)') is null then
    raise exception 'timesheet save says repeat: the function it replaces is missing; nothing changed';
  end if;
end
$pre$;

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
    return jsonb_build_object('status', 'ok', 'saved', v_saved, 'waiting', v_waiting, 'batch', p_batch, 'repeat', true);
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
