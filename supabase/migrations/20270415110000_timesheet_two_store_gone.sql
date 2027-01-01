-- supabase/migrations/20270415110000_timesheet_two_store_gone.sql
--
-- EW #719. Three functions of the timesheet are replaced; nothing else changes (no table, no grant).
--   timesheet_answer takes one more answer for a two_stores request, 'gone': the claim it asked about is no longer there. Same people as for every answer
--     of that request; refused as 'changed' while any other store still says the guard worked that date. It writes no day and closes the request.
--     'there' for a guard who is no longer on the asking store's list that date also closes the request and writes no day; it is 'changed' when no other
--     store says the guard worked that date.
--   timesheet_read gives each store here_waits [{guard_id, work_date}]: the days that wait for the other half of a "here" answer (timesheet__here_waits).
--     Beside the facts, never inside them: the stamp does not change. [] for a covering SA.
--     It also gives added [{id, guard_id, from_date, to_date}]: the store's timesheet_guards rows of that half month, so an add can be taken off again.
--     Beside the facts too, and [] for a covering SA.
--   timesheet_check_store also takes a day_off / absent / leave record row, with no shift and no hours, for a guard and date with NO record at this store,
--     when no store says worked and another store says that same kind. Before, such a store could not be checked: the page reads the day as off.
-- The bodies are the ones of 20270402100100 (timesheet_read) and 20270402100200 (timesheet_answer, timesheet_check_store) with those three changes.
--
-- The app before this file works with it (an extra key, an answer it does not send, a check that takes more). The app after it must read a missing
-- here_waits as none.
--
-- ROLLBACK (after the app that sends 'gone' is rolled back): run the "create or replace" of timesheet_read in 20270402100100 and of timesheet_answer and
--   timesheet_check_store in 20270402100200 again. The grants stay. Days already checked this way stay saved and valid.
--
-- replay-ok: reads only objects earlier migrations created.

-- 0. Prerequisites.
do $pre$
begin
  if to_regprocedure('public.timesheet_read(uuid, uuid[], date)') is null
     or to_regprocedure('public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text)') is null
     or to_regprocedure('public.timesheet__here_waits(uuid, date, date, uuid)') is null
     or to_regprocedure('public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)') is null then
    raise exception 'timesheet two-store gone: a function it needs is missing; nothing changed';
  end if;
end
$pre$;

-- ===== 1. the read ====================================================================================================================================
create or replace function public.timesheet_read(p_actor uuid, p_detachments uuid[], p_half_start date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
declare
  c_dated  constant text[] := array['records', 'elsewhere', 'relief', 'days', 'empty_posts', 'requests'];
  v_out    jsonb := '[]';
  v_end    date;
  v_det    uuid;
  v_level  text;
  v_cover  date[];
  v_facts  jsonb;
  v_stamp  text;
  v_write  boolean;
  v_key    text;
  v_part   jsonb;
  v_guards uuid[];
  v_names  jsonb;
  v_own    jsonb;
  v_usual  jsonb;
  v_offers jsonb;
  v_answers jsonb;
  v_waits jsonb;
  v_added jsonb;
begin
  if cardinality(p_detachments) > 25 then
    raise exception 'timesheet_read: at most 25 stores in one call' using errcode = '22023';
  end if;
  if p_actor is null or p_half_start is null or extract(day from p_half_start) not in (1, 16) then
    raise exception 'timesheet_read: an actor and the first day of a half month are required' using errcode = '22023';
  end if;
  v_end := public.timesheet_half_end(p_half_start);

  for v_det in select u.d from unnest(p_detachments) with ordinality u(d, i) group by u.d order by min(u.i) loop
    v_level := public.timesheet_level(p_actor, v_det, false);
    v_cover := null;
    if v_level is null then
      v_cover := public.timesheet_cover_dates(p_actor, v_det, p_half_start, v_end);
      if cardinality(v_cover) = 0 then
        continue;   -- not theirs: no element, not an error
      end if;
      v_level := 'cover';
    end if;
    v_facts := public.timesheet__facts(v_det, p_half_start);
    if v_facts is null then
      continue;
    end if;
    v_stamp := md5(v_facts::text);
    v_write := v_level <> 'cover' and public.timesheet_level(p_actor, v_det, true) is not null
               and not coalesce((v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= v_end, false);

    -- A covering SA gets the covered days only.
    if v_level = 'cover' then
      foreach v_key in array c_dated loop
        select coalesce(jsonb_agg(u.e order by u.i), '[]') into v_part
          from jsonb_array_elements(v_facts -> v_key) with ordinality u(e, i) where (u.e ->> 'work_date')::date = any (v_cover);
        v_facts := jsonb_set(v_facts, array[v_key], v_part);
      end loop;
      select coalesce(jsonb_agg(u.e order by u.i), '[]') into v_part
        from jsonb_array_elements(v_facts -> 'served') with ordinality u(e, i) where (u.e #>> '{}')::date = any (v_cover);
      v_facts := jsonb_set(v_facts, '{served}', v_part);
      select coalesce(jsonb_agg(jsonb_build_object('guard_id', z.g, 'from_date', z.f, 'to_date', z.t, 'via', z.via) order by z.g, z.f, z.via), '[]') into v_part
        from (select y.g, y.via, min(y.d) as f, max(y.d) as t
                from (select x.g, x.via, x.d, x.d - (row_number() over (partition by x.g, x.via order by x.d))::int as island
                        from (select distinct e ->> 'guard_id' as g, e ->> 'via' as via, c.d
                                from jsonb_array_elements(v_facts -> 'roster') e
                                join unnest(v_cover) c(d) on c.d between (e ->> 'from_date')::date and (e ->> 'to_date')::date) x) y
               group by y.g, y.via, y.island) z;
      v_facts := jsonb_set(v_facts, '{roster}', v_part) || jsonb_build_object('silent', '[]'::jsonb,
        'period', case when jsonb_typeof(v_facts -> 'period') = 'object' then
                    jsonb_build_object('status', v_facts -> 'period' -> 'status', 'checked_by', v_facts -> 'period' -> 'checked_by',
                                       'checked_at', v_facts -> 'period' -> 'checked_at') end);
    end if;

    -- A store the viewer may not see: guard, date and kind, the rest null.
    select coalesce(jsonb_agg(case when u.e ->> 'detachment_id' is null or public.timesheet__sees(p_actor, (u.e ->> 'detachment_id')::uuid, (u.e ->> 'work_date')::date) then u.e
                   else u.e || '{"from": null, "hours": null, "detachment_id": null, "client_has_page": null}' end order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'elsewhere') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{elsewhere}', v_part);
    select coalesce(jsonb_agg(u.e || jsonb_build_object('seen_elsewhere', (
             select coalesce(jsonb_agg(case when s.e ->> 'detachment_id' is null or public.timesheet__sees(p_actor, (s.e ->> 'detachment_id')::uuid, (s.e ->> 'work_date')::date) then s.e
                               else s.e || '{"from": null, "hours": null, "detachment_id": null, "client_has_page": null}' end order by s.i), '[]')
               from jsonb_array_elements(u.e -> 'seen_elsewhere') with ordinality s(e, i))) order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'days') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{days}', v_part);
    select coalesce(jsonb_agg(
             case when u.e ->> 'detachment_id' <> v_det::text and not public.timesheet__sees(p_actor, (u.e ->> 'detachment_id')::uuid, (u.e ->> 'work_date')::date)
                    then u.e || '{"detachment_id": null, "note": null}'
                  when u.e ->> 'other_detachment_id' <> v_det::text and not public.timesheet__sees(p_actor, (u.e ->> 'other_detachment_id')::uuid, (u.e ->> 'work_date')::date)
                    then u.e || '{"other_detachment_id": null}'
                  else u.e end order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'requests') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{requests}', v_part);

    select coalesce(array_agg(distinct (e ->> 'guard_id')::uuid), '{}') into v_guards
      from jsonb_array_elements((v_facts -> 'roster') || (v_facts -> 'records') || (v_facts -> 'elsewhere') || (v_facts -> 'relief')
                                || (v_facts -> 'days') || (v_facts -> 'requests')) e
     where e ->> 'guard_id' is not null;
    select coalesce(jsonb_object_agg(e.id, coalesce(e.full_name, '')), '{}') into v_names from public.employees e where e.id = any (v_guards);
    select coalesce(jsonb_agg(g.id order by g.id), '[]') into v_own from unnest(v_guards) g(id) where public.timesheet_is_own(p_actor, g.id);

    v_usual := '{}';
    v_offers := '[]';
    v_answers := '{}';
    v_waits := '[]';
    v_added := '[]';
    if v_level <> 'cover' then
      -- The guards added by hand, each with the id timesheet_remove_guard takes. One row lies inside one half month.
      select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'guard_id', g.guard_id, 'from_date', g.from_date, 'to_date', g.to_date)
                                order by g.from_date, g.guard_id), '[]')
        into v_added
        from public.timesheet_guards g
       where g.detachment_id = v_det and g.from_date between p_half_start and v_end;
      -- Days here that a "here" answer wrote and whose other half still waits: the writes refuse them as "waiting". The rule is timesheet__here_waits,
      -- asked once for the half month and then day by day. Beside the facts, so the stamp is the same with and without it; guard and date only.
      if public.timesheet__here_waits(v_det, p_half_start, v_end, null) then
        select coalesce(jsonb_agg(jsonb_build_object('guard_id', t.guard_id, 'work_date', t.work_date) order by t.guard_id, t.work_date), '[]')
          into v_waits
          from public.timesheet_days t
         where t.detachment_id = v_det and t.work_date between p_half_start and v_end
           and public.timesheet__here_waits(v_det, t.work_date, t.work_date, t.guard_id);
      end if;
      select coalesce(jsonb_object_agg(x.guard_id, x.shift), '{}') into v_usual
        from (select r.guard_id, mode() within group (order by r.shift) as shift from public.dtr_entries r
               where r.guard_id = any (v_guards) and r.shift is not null
                 and r.work_date between public.timesheet__half_start(public.timesheet__half_start(p_half_start - 1) - 1) and v_end
               group by r.guard_id) x;
      -- Slots 1-4 here, and slot 5 of any store in the same group. Never the phone column.
      select coalesce(jsonb_agg(jsonb_build_object('guard_id', s.employee_id, 'name', coalesce(e.full_name, s.guard_name), 'slot', s.slot_number)
                                order by s.slot_number, coalesce(e.full_name, s.guard_name), s.employee_id), '[]')
        into v_offers
        from public.detachments d
        join public.detachments o on o.id = d.id or (o.client_id = d.client_id and o.store_group = d.store_group and o.status in ('operational', 'single_post'))
        join public.branch_guard_slots s on s.detachment_id = o.id and (s.slot_number = 5 or (o.id = d.id and s.slot_number between 1 and 4))
        left join public.employees e on e.id = s.employee_id
       where d.id = v_det and coalesce(e.full_name, s.guard_name) is not null
         and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased');

      select coalesce(jsonb_object_agg(q.id, jsonb_build_object(
               'may', public.timesheet__may_answer(p_actor, q.kind, q.detachment_id, q.other_detachment_id, q.guard_id, q.work_date, q.shift),
               'by', case when q.kind in ('over_order', 'repeat_fill') then 'office'
                          when exists (select 1 from public.sa_client_heads h
                                        where h.client_id = (select d.client_id from public.detachments d where d.id = q.detachment_id)
                                          and (q.kind = 'sent_up' or exists (select 1 from public.sa_client_heads k join public.detachments o on o.client_id = k.client_id
                                                                              where k.employee_id = h.employee_id and o.id = q.other_detachment_id)))
                          then 'head_sa' else 'office' end,
               'take_back', public.timesheet_level(p_actor, q.detachment_id, true) is not null
                            and (q.asked_by = p_actor
                                 or (q.kind in ('over_order', 'repeat_fill') and exists (
                                       select 1 from public.timesheet_days t
                                        where t.detachment_id = q.detachment_id and t.saved_by = p_actor and q.kind = any (t.needs)
                                          and t.work_date between q.half_start and public.timesheet_half_end(q.half_start)
                                          and case q.kind when 'over_order' then t.work_date = q.work_date and t.shift = q.shift else t.guard_id = q.guard_id end))))), '{}')
        into v_answers
        from public.timesheet_requests q
       where q.status <> 'answered' and q.id in (select (e ->> 'id')::uuid from jsonb_array_elements(v_facts -> 'requests') e);
    end if;

    v_out := v_out || jsonb_build_array(jsonb_build_object('detachment_id', v_det, 'level', v_level, 'can_write', v_write,
      'stamp', case when v_level <> 'cover' then v_stamp end, 'facts', v_facts, 'names', v_names, 'own_guard_ids', v_own, 'usual_shift', v_usual,
      'offers', v_offers, 'answers', v_answers, 'here_waits', v_waits, 'added', v_added));
  end loop;
  return v_out;
end
$function$;

-- ===== 2. the answer ==================================================================================================================================

-- approve / refuse (over_order, repeat_fill: head office), here / there / gone (two_stores), done (sent_up), hold (all). An answer may change a checked store.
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
                                    when v_now.kind = 'two_stores' then array['here', 'there', 'hold', 'gone']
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
    if p_answer not in ('refuse', 'gone')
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
    elsif p_answer = 'gone' or (p_answer = 'there' and not public.timesheet__on_list(v_facts, v_now.guard_id, v_now.work_date)) then
      -- Neither writes a day: the question only closes (a day sent along is not read). 'gone' says the claim it was about is gone. 'there' for a guard off
      -- this store's list that date says another store still has it: nothing here says anything about the day, so there are no hours to lose.
      -- A worked claim left at another store, saved or on record, is 'changed' for 'gone'; none left is 'changed' for that 'there'. Read from the tables:
      -- the facts look at other stores only for guards on this store's list, and this guard may have left it. A saved day replaces its store's record.
      if (exists (select 1 from public.timesheet_days t
                   where t.guard_id = v_now.guard_id and t.work_date = v_now.work_date and t.kind = 'worked' and t.detachment_id <> v_now.detachment_id)
          or exists (select 1 from public.dtr_entries e
                       left join public.stores sh on sh.id = e.store_id and e.detachment_id is null
                      where e.guard_id = v_now.guard_id and e.work_date = v_now.work_date and e.status = 'present'
                        and coalesce(e.detachment_id, sh.detachment_id) is distinct from v_now.detachment_id
                        and not exists (select 1 from public.timesheet_days t
                                         where t.guard_id = e.guard_id and t.work_date = e.work_date
                                           and t.detachment_id = coalesce(e.detachment_id, sh.detachment_id)))) = (p_answer = 'gone') then
        return jsonb_build_object('status', 'changed');
      end if;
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

-- ===== 3. the check of a store's half month ==========================================================================================================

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
    elsif v_record is distinct from jsonb_build_object('kind', v_day ->> 'kind', 'shift', v_day ->> 'shift', 'hours', (v_day ->> 'hours')::numeric)
          -- or no record here and nobody says worked: a day off, absence or leave as another store says it
          and not (v_record is null and not v_worked and v_day ->> 'kind' in ('day_off', 'absent', 'leave')
                   and v_day ->> 'shift' is null and v_day ->> 'hours' is null
                   and exists (select 1 from jsonb_array_elements(v_facts -> 'elsewhere') e
                                where e ->> 'guard_id' = v_guard::text and e ->> 'work_date' = to_char(v_date, 'YYYY-MM-DD')
                                  and e ->> 'kind' = v_day ->> 'kind')) then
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

revoke all on function public.timesheet_read(uuid, uuid[], date), public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text),
  public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.timesheet_read(uuid, uuid[], date), public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text),
  public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)
  to service_role;

-- Postconditions.
do $post$
declare
  v_bad  text[] := '{}';
  v_role text;
  f      record;
begin
  for f in select * from (values
      ('public.timesheet_read(uuid, uuid[], date)', 's', array['search_path=public, pg_temp', 'plan_cache_mode=force_custom_plan']),
      ('public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text)', 'v',
       array['search_path=public, pg_temp', 'lock_timeout=5s', 'statement_timeout=15s']),
      ('public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)', 'v',
       array['search_path=public, pg_temp', 'lock_timeout=5s', 'statement_timeout=15s'])) v(sig, volatility, settings)
  loop
    if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(f.sig) and p.prosecdef and p.provolatile::text = f.volatility
                      and p.proconfig @> f.settings) then
      v_bad := v_bad || format('%s is not SECURITY DEFINER with its volatility and settings', f.sig);
    end if;
    foreach v_role in array array['public', 'anon', 'authenticated'] loop
      if has_function_privilege(v_role, f.sig, 'EXECUTE') then
        v_bad := v_bad || format('%s is executable by %s', f.sig, v_role);
      end if;
    end loop;
    if not has_function_privilege('service_role', f.sig, 'EXECUTE') then
      v_bad := v_bad || format('%s is not executable by service_role', f.sig);
    end if;
  end loop;
  if cardinality(v_bad) > 0 then
    raise exception 'timesheet two-store gone postcondition not met: %', array_to_string(v_bad, '; ');
  end if;
end
$post$;
