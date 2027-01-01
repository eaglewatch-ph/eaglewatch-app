-- EW #699 PR 1: empty posts, requests, take back and answers (supabase/migrations/20270402100200_timesheet_writes.sql).
-- Synthetic data only; everything rolls back. Each assertion names the production failure it catches.
-- Stores 1 (A) and 2 (B) belong to client 801, 3 (C) to client 802, both with the page; 4 (D) is of a client without it.
-- Logins: 901 SA of A, 902 SA of B, 905 head SA of 801, 906 head office, 907 head office whose own record works at A, 908 head SA of 801 and 802.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69906000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.stamp(store uuid, half date) returns text language sql as $$ select md5(public.timesheet__facts(store, half)::text) $$;
create function pg_temp.world() returns text language sql as $$
  select md5(concat(
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_days t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_requests t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_empty_posts t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.detachment_id, t.half_start) from public.timesheet_periods t),
    (select count(*) from public.timesheet_log)))
$$;
-- runs a call that returns a reply: 'status[:why]' or the SQLSTATE, plus ' +' when something was written
create function pg_temp.run(p_sql text) returns text language plpgsql as $$
declare v_before text := pg_temp.world(); r jsonb; t text;
begin
  begin
    execute p_sql into r;
    t := concat_ws(':', r ->> 'status', r ->> 'why');
  exception when others then t := sqlstate;
  end;
  return t || case when pg_temp.world() <> v_before then ' +' else '' end;
end
$$;
create function pg_temp.d(g int, d date, k text default 'worked', h numeric default 12, hw text default 'filled', x jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('guard_id', pg_temp.u(100 + g), 'work_date', d, 'kind', k, 'shift', case when k = 'worked' then 'DS' end,
    'hours', case when k = 'worked' then h end, 'how', hw, 'known_by', case when hw = 'filled' and k = 'worked' then 'visited' end) || x
$$;
-- a day above the order
create function pg_temp.hi(g int, d date, h numeric default 12.5, hw text default 'filled') returns jsonb language sql as $$
  select pg_temp.d(g, d, 'worked', h, hw, '{"over_order": true}')
$$;
create function pg_temp.over(d date, guards int default 1, hours numeric default 12.5) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('work_date', d, 'shift', 'DS', 'guards', guards, 'hours', hours))
$$;
-- one save at a store with a fresh stamp and the versions the page showed
create function pg_temp.sv(actor int, days jsonb, over jsonb default '[]', batch int default null, store int default 1) returns text language plpgsql as $$
declare
  v_half date := public.timesheet__half_start((days -> 0 ->> 'work_date')::date);
  v_days jsonb;
begin
  select jsonb_agg(e || jsonb_build_object('expect_version',
           (select t.version from public.timesheet_days t where t.detachment_id = pg_temp.u(store) and t.guard_id = (e ->> 'guard_id')::uuid and t.work_date = (e ->> 'work_date')::date)))
    into v_days from jsonb_array_elements(days) e;
  return pg_temp.run(format('select public.timesheet_save_days(%L, %L, %L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), v_half,
                            pg_temp.stamp(pg_temp.u(store), v_half), v_days, over, coalesce(pg_temp.u(batch), gen_random_uuid())));
end
$$;
create function pg_temp.undo(actor int, batch int) returns text language sql as $$
  select pg_temp.run(format('select public.timesheet_undo_batch(%L, %L)', pg_temp.u(actor), pg_temp.u(batch)))
$$;
create function pg_temp.ask(actor int, kind text, g int, d date, shift text default null, store int default 1, reason text default null, over jsonb default '[]',
                            half date default '2026-11-16') returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_ask(%L, %L, %L, %L, %L, %L, %L, %L, %L, null, %L)', pg_temp.u(actor), pg_temp.u(store), half,
                            pg_temp.stamp(pg_temp.u(store), half), kind, pg_temp.u(100 + g), d, shift, reason, over));
end
$$;
-- answer with fresh stamps of the request's stores, unless one is given
create function pg_temp.ans(actor int, req uuid, answer text, day jsonb default null, over jsonb default '[]', stamp text default null, other text default null)
returns text language plpgsql as $$
declare q public.timesheet_requests%rowtype; v_day jsonb := day;
begin
  select * into q from public.timesheet_requests where id = req;
  if v_day is not null then
    v_day := v_day || jsonb_build_object('expect_version',
      (select t.version from public.timesheet_days t where t.detachment_id = q.detachment_id and t.guard_id = (v_day ->> 'guard_id')::uuid and t.work_date = (v_day ->> 'work_date')::date));
  end if;
  return pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, %L, %L, %L, %L, %L)', pg_temp.u(actor), req,
                            coalesce(stamp, pg_temp.stamp(q.detachment_id, q.half_start)),
                            coalesce(other, case when q.other_detachment_id is not null then pg_temp.stamp(q.other_detachment_id, q.half_start) end),
                            answer, v_day, over, 'pgTAP answer'));
end
$$;
create function pg_temp.tb(actor int, req uuid) returns text language sql as $$
  select pg_temp.run(format('select public.timesheet_take_back(%L, %L)', pg_temp.u(actor), req))
$$;
create function pg_temp.may(actor int, req uuid) returns boolean language sql as $$ select public.timesheet_may_answer(pg_temp.u(actor), req) $$;
create function pg_temp.rid(kind text, d date default null, g int default null, store int default 1) returns uuid language sql as $$
  select q.id from public.timesheet_requests q
   where q.kind = $1 and ($2 is null or q.work_date = $2) and ($3 is null or q.guard_id = pg_temp.u(100 + $3)) and q.detachment_id = pg_temp.u($4)
   order by (q.status = 'answered'), q.asked_at, q.id limit 1
$$;
create function pg_temp.req(id uuid) returns text language sql as $$
  select concat_ws('/', q.status, q.answer, q.guards, q.hours, case when q.with_days then 'days' end, 'by' || right(q.asked_by::text, 2))
    from public.timesheet_requests q where q.id = $1
$$;
create function pg_temp.row(g int, d date, store int default 1) returns text language sql as $$
  select coalesce((select concat_ws('/', t.kind, t.hours, t.how, t.reason, nullif(array_to_string(t.needs, ','), ''))
    from public.timesheet_days t where t.detachment_id = pg_temp.u(store) and t.guard_id = pg_temp.u(100 + g) and t.work_date = d), 'no row')
$$;
create function pg_temp.rec(g int, store int, d date, h numeric) returns void language sql as $$
  insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
  values (pg_temp.u(100 + g), pg_temp.u(store), d, 'present', 'DS', h, 'manual')
$$;

set local session_replication_role = replica;
insert into public.clients (id, name) select pg_temp.u(800 + n), 'pgTAP TQ client ' || n from generate_series(1, 3) n;
insert into public.timesheet_clients (client_id) values (pg_temp.u(801)), (pg_temp.u(802));
insert into public.detachments (id, name, area, city, client_id, store_group)
select pg_temp.u(s), 'pgTAP TQ store ' || s, 'NCR', 'Pgtap City', pg_temp.u(800 + c), s from (values (1, 1), (2, 1), (3, 2), (4, 3)) v(s, c);
insert into auth.users (id, email, aud, role) select pg_temp.u(900 + n), 'pgtap-tq-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from unnest(array[1, 2, 5, 6, 7, 8]) n;
insert into public.profiles (id, email, roles, status)
select pg_temp.u(900 + n), 'pgtap-tq-' || n || '@pgtap.invalid', r, 'active'
  from (values (1, array['sa']), (2, array['sa']), (5, array['sa']), (6, array['admin', 'super_admin']), (7, array['admin', 'super_admin']), (8, array['sa'])) v(n, r)
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, full_name, user_id, detachment_id, status)
select pg_temp.u(200 + n), 'sa', 'TQ Person ' || n, pg_temp.u(900 + n), case when n = 7 then pg_temp.u(1) end, 'on_duty' from unnest(array[1, 2, 5, 6, 7, 8]) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values (pg_temp.u(1), pg_temp.u(201), 'Security Assistant'), (pg_temp.u(2), pg_temp.u(202), 'Security Assistant');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.u(205), pg_temp.u(801)), (pg_temp.u(208), pg_temp.u(801)), (pg_temp.u(208), pg_temp.u(802));
insert into public.employees (id, employee_type, full_name, detachment_id, status)
select pg_temp.u(100 + n), 'guard', 'TQ Guard ' || n, pg_temp.u(1), 'on_duty' from generate_series(1, 80) n;
-- 30-39: filled by hand in the two half months before, no sound-off
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
select pg_temp.u(1), pg_temp.u(100 + g), d::date, 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(901)
  from generate_series(30, 39) g cross join unnest(array['2026-10-17', '2026-11-02']) d;
-- the record of head office 907 works the day shift at A on the 24th
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
values (pg_temp.u(207), pg_temp.u(1), '2026-11-24', 'present', 'DS', 12, 'manual');
set local session_replication_role = origin;

-- ===== 1. above the order: head office answers =====================================================================================================================
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(1, '2026-11-16')), pg_temp.over('2026-11-16'))
          || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(2, '2026-11-17')), pg_temp.over('2026-11-17')), 'ok +ok +', 'two days above the order wait');
select ok(pg_temp.may(906, pg_temp.rid('over_order', '2026-11-16')) and not pg_temp.may(905, pg_temp.rid('over_order', '2026-11-16'))
          and not pg_temp.may(901, pg_temp.rid('over_order', '2026-11-16')), 'head office may answer, the head SA and the SA may not');
select is(pg_temp.ans(901, pg_temp.rid('over_order', '2026-11-16'), 'approve', over => pg_temp.over('2026-11-16')), '42501', 'an SA answers nothing');
select is(pg_temp.ans(905, pg_temp.rid('over_order', '2026-11-16'), 'approve', over => pg_temp.over('2026-11-16')), '42501', 'nor the head SA an hour above the order');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'here'), '22023', 'not an answer of this kind');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'approve'), '22023', 'approval needs the totals');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'approve', over => pg_temp.over('2026-11-16'), stamp => 'old'), 'changed', 'an old page answers nothing');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'hold'), 'ok +', 'not sure yet');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-16')), 'held/days/by01', 'held, still the SA''s');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'approve', over => pg_temp.over('2026-11-16', 1, 12.5)), 'ok +', 'approve');
select is(pg_temp.row(1, '2026-11-16') || ' | ' || pg_temp.req(pg_temp.rid('over_order', '2026-11-16')), 'worked/12.50/filled | answered/approve/1/12.50/days/by01',
          'the day counts and the totals are what was approved');
select is((select concat_ws(' ', t.saved_by = pg_temp.u(901), t.version) from public.timesheet_days t where t.guard_id = pg_temp.u(101) and t.work_date = '2026-11-16'),
          't 2', 'an approval keeps who saved it');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-16'), 'refuse'), 'changed', 'an answered request is not answered again');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-17'), 'refuse'), 'ok +', 'refuse');
select is(pg_temp.row(2, '2026-11-17') || ' | ' || pg_temp.req(pg_temp.rid('over_order', '2026-11-17')), 'no row | answered/refuse/days/by01', 'the day is gone');
-- catches: a person approves the hours of the shift they worked
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(3, '2026-11-24')), pg_temp.over('2026-11-24')), 'ok +', 'a waiting day on the shift head office 907 worked');
select is(pg_temp.ans(907, pg_temp.rid('over_order', '2026-11-24'), 'approve', over => pg_temp.over('2026-11-24')), '42501', 'they may not approve it');

-- ===== 2. take back, undo, and the value saved before ==============================================================================================================
-- two people on one request: the one who asked takes back first
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(4, '2026-11-18'))) || pg_temp.sv(905, jsonb_build_array(pg_temp.hi(5, '2026-11-18'))), 'ok +ok +', 'SA and head SA wait');
select is(pg_temp.tb(902, pg_temp.rid('over_order', '2026-11-18')), '42501', 'another store''s SA takes nothing back');
select is(pg_temp.tb(906, pg_temp.rid('over_order', '2026-11-18')), '42501', 'nor somebody who neither asked nor has a day waiting');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-18')), 'ok +', 'the SA takes it back');
select is(concat_ws(' | ', pg_temp.row(4, '2026-11-18'), pg_temp.row(5, '2026-11-18'), pg_temp.req(pg_temp.rid('over_order', '2026-11-18'))),
          'no row | worked/12.50/filled/over_order | open/days/by05', 'only their own day goes; the request passes to the head SA');
select is(pg_temp.tb(905, pg_temp.rid('over_order', '2026-11-18')), 'ok +', 'the head SA too');
select is(concat_ws(' | ', pg_temp.row(5, '2026-11-18'), pg_temp.req(pg_temp.rid('over_order', '2026-11-18'))), 'no row | answered/gone/days/by05', 'closed');
select is(pg_temp.tb(905, pg_temp.rid('over_order', '2026-11-18')), 'changed', 'taken back after it was closed');
select is(pg_temp.tb(906, gen_random_uuid()), 'changed', 'a request that is not there');
-- the other order: the joiner first
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(6, '2026-11-19'))) || pg_temp.sv(905, jsonb_build_array(pg_temp.hi(7, '2026-11-19'))), 'ok +ok +', 'again');
select is(pg_temp.tb(905, pg_temp.rid('over_order', '2026-11-19')), 'ok +', 'the head SA takes back first');
select is(concat_ws(' | ', pg_temp.row(6, '2026-11-19'), pg_temp.row(7, '2026-11-19'), pg_temp.req(pg_temp.rid('over_order', '2026-11-19'))),
          'worked/12.50/filled/over_order | no row | open/days/by01', 'only that day is gone, the request stays the SA''s');

-- one press, two waiting days: one taken back, so Undo may not touch the other
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(8, '2026-11-20'), pg_temp.hi(8, '2026-11-21')), batch => 601), 'ok +', 'two waiting days');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-20')), 'ok +', 'one request taken back');
select is(concat_ws(' | ', pg_temp.row(8, '2026-11-20'), pg_temp.row(8, '2026-11-21')), 'no row | worked/12.50/filled/over_order', 'the other day still waits');
select is(pg_temp.undo(901, 601), 'refused:moved_on', 'undo of the press is refused');
select is(pg_temp.row(8, '2026-11-21'), 'worked/12.50/filled/over_order', 'and leaves it alone');

-- undo while somebody else waits on the same request
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(9, '2026-11-22', h => 11))), 'ok +', 'an 11');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(9, '2026-11-22', hw => 'changed')), batch => 602)
          || pg_temp.sv(905, jsonb_build_array(pg_temp.hi(10, '2026-11-22'))), 'ok +ok +', 'changed to 12.5; the head SA joins');
select is(pg_temp.undo(901, 602), 'ok +', 'the SA undoes');
select is(concat_ws(' | ', pg_temp.row(9, '2026-11-22'), pg_temp.row(10, '2026-11-22'), pg_temp.req(pg_temp.rid('over_order', '2026-11-22'))),
          'worked/11.00/filled | worked/12.50/filled/over_order | open/days/by05', 'the SA''s day is back as it was, the head SA''s still waits');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-22'), 'approve', over => pg_temp.over('2026-11-22', 2, 23.5)), 'ok +', 'and head office can approve it');

-- "keep 12.5", taken back: the day is open again
select pg_temp.rec(11, 1, '2026-11-23', 12.5);
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(11, '2026-11-23', hw => 'kept'))), 'ok +', 'the SA keeps the record''s 12.5');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-23')), 'ok +', 'and takes it back');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(11, '2026-11-23', hw => 'changed', x => '{"reason": "wrong_entry"}'))), 'ok +', 'then saves 12');
select is(pg_temp.row(11, '2026-11-23'), 'worked/12.00/changed/wrong_entry', 'which counts');

-- a value saved before comes back: open store
select pg_temp.rec(12, 1, '2026-11-25', 12);
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(12, '2026-11-25', h => 11, hw => 'changed', x => '{"reason": "left_early"}'))), 'ok +', '11 with a reason');
update public.dtr_entries set hours_worked = 12.5 where guard_id = pg_temp.u(112) and work_date = '2026-11-25';
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(12, '2026-11-25', hw => 'new_record'))), 'ok +', 'use the new 12.5: it waits');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-25')), 'ok +', 'taken back');
select is(pg_temp.row(12, '2026-11-25'), 'worked/11.00/changed/left_early', 'the 11 and its reason are back');

-- a value saved before comes back: checked store, taken back and refused
select pg_temp.rec(13, 1, '2026-11-05', 12);
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, seen, batch_id, saved_by)
values (pg_temp.u(1), pg_temp.u(113), '2026-11-05', 'worked', 'DS', 12, 'record',
        public.timesheet__seen(public.timesheet__facts(pg_temp.u(1), '2026-11-01'), pg_temp.u(113), '2026-11-05'), pg_temp.u(699), pg_temp.u(901));
insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, new)
select pg_temp.u(901), 'check', pg_temp.u(1), '2026-11-01', t.batch_id, t.guard_id, t.work_date, to_jsonb(t) from public.timesheet_days t where t.batch_id = pg_temp.u(699);
insert into public.timesheet_periods (detachment_id, half_start, status, checked_by, checked_at) values (pg_temp.u(1), '2026-11-01', 'checked', pg_temp.u(901), now());
create temp table seen13 as select t.seen from public.timesheet_days t where t.batch_id = pg_temp.u(699);
update public.dtr_entries set hours_worked = 12.5 where guard_id = pg_temp.u(113) and work_date = '2026-11-05';
-- a save leaves nothing waiting under a signature, so the wait is made with the half month open and it is signed again afterwards: a day that waits in a
-- signed half month can still be put back
create function pg_temp.sign13(status text) returns void language sql as $$
  update public.timesheet_periods p set status = $1 where p.detachment_id = pg_temp.u(1) and p.half_start = '2026-11-01'
$$;
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(13, '2026-11-05', hw => 'new_record'))), 'refused:over_order', 'use the new 12.5 on a checked store: nothing may wait');
select pg_temp.sign13('open');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(13, '2026-11-05', hw => 'new_record'))), 'ok +', 'use the new 12.5: it waits');
select pg_temp.sign13('checked');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-05')), 'ok +', 'taken back');
select ok(pg_temp.row(13, '2026-11-05') = 'worked/12.00/record' and (select t.seen from public.timesheet_days t where t.guard_id = pg_temp.u(113)) = (select seen from seen13),
          'the 12 of the check is back with what was seen then, not gone');
select pg_temp.sign13('open');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(13, '2026-11-05', hw => 'new_record'))), 'ok +', 'again');
select pg_temp.sign13('checked');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-05'), 'refuse'), 'ok +', 'refused, in a checked store');
select ok(pg_temp.row(13, '2026-11-05') = 'worked/12.00/record' and (select t.seen from public.timesheet_days t where t.guard_id = pg_temp.u(113)) = (select seen from seen13),
          'again the 12 of the check');
select ok(exists (select 1 from public.timesheet_log where action = 'answer:refuse' and guard_id = pg_temp.u(113)), 'logged as an answer');
select is(pg_temp.ask(901, 'sent_up', 13, '2026-11-05', half => '2026-11-01'), 'refused:checked', 'a checked store is opened again before anybody asks');

-- ===== 3. extra duty ===============================================================================================================================================
select is(pg_temp.ask(901, 'over_order', null, '2026-11-26', 'DS'), '22023', 'extra duty says why');
select is(pg_temp.ask(902, 'over_order', null, '2026-11-26', 'DS', reason => 'store_request'), '42501', 'another store''s SA asks nothing here');
select is(pg_temp.ask(901, 'repeat_fill', 1, '2026-11-26'), '22023', 'nobody asks a repeat fill: a save makes it');
select is(pg_temp.ask(901, 'over_order', null, '2026-11-26', 'DS', reason => 'store_request'), 'ok +', 'the SA asks for extra duty');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-26')), 'open/by01', 'no day waits for it');
select is(pg_temp.ask(905, 'over_order', null, '2026-11-26', 'DS', reason => 'store_request'), 'refused:waiting', 'once per shift');
select is(pg_temp.sv(905, jsonb_build_array(pg_temp.hi(14, '2026-11-26'))), 'ok +', 'the head SA''s day joins it');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-26')), 'open/by01', 'still "extra duty"');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-26')), 'ok +', 'the SA takes the question back');
select is(concat_ws(' | ', pg_temp.row(14, '2026-11-26'), pg_temp.req(pg_temp.rid('over_order', '2026-11-26'))), 'worked/12.50/filled/over_order | open/days/by05',
          'the head SA''s day still waits');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-26'), 'approve', over => pg_temp.over('2026-11-26')), 'ok +', 'and can be answered');
select is(pg_temp.row(14, '2026-11-26'), 'worked/12.50/filled', 'it counts');
-- catches: lowering a day closes the question somebody asked about the shift
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(15, '2026-11-27'))), 'ok +', 'a day');
select is(pg_temp.ask(901, 'over_order', null, '2026-11-27', 'DS', reason => 'training'), 'ok +', 'extra duty asked');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(15, '2026-11-27', h => 8, hw => 'changed'))), 'ok +', 'then a day of the shift is lowered');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-27')), 'open/by01', 'the question stays');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-27'), 'refuse'), 'ok +', 'refused with no day of its own');
select is(concat_ws(' | ', pg_temp.row(15, '2026-11-27'), pg_temp.req(pg_temp.rid('over_order', '2026-11-27'))), 'worked/8.00/changed | answered/refuse/by01', 'only closes');
select is(pg_temp.ask(901, 'over_order', null, '2026-11-28', 'DS', reason => 'training'), 'ok +', 'asked');
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-11-28')), 'ok +', 'taken back');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-28')), 'answered/gone/days/by01', 'closed');
select is(pg_temp.ask(906, 'over_order', null, '2026-11-29', 'DS', reason => 'training'), '22023', 'head office approves with the totals');
select is(pg_temp.ask(906, 'over_order', null, '2026-11-29', 'DS', reason => 'training', over => pg_temp.over('2026-11-29', 3, 36)), 'ok +', 'head office asks');
select is(pg_temp.req(pg_temp.rid('over_order', '2026-11-29')), 'answered/approve/3/36.00/by06', 'and it is approved at once');

-- ===== 4. a repeat fill: head office answers =======================================================================================================================
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(30, '2026-11-16'), pg_temp.d(30, '2026-11-17'), pg_temp.d(30, '2026-11-18'), pg_temp.d(30, '2026-11-19'),
                                           pg_temp.d(30, '2026-11-20'))), 'ok +', 'five fills of a silent guard');
select is(pg_temp.sv(906, jsonb_build_array(pg_temp.d(30, '2026-11-21'))), 'ok +', 'and one head office fills');
select is(pg_temp.ans(905, pg_temp.rid('repeat_fill', g => 30), 'approve'), '42501', 'the head SA does not answer a repeat fill');
select is(pg_temp.ans(901, pg_temp.rid('repeat_fill', g => 30), 'refuse'), '42501', 'nor the SA');
select is(pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 30), 'hold'), 'ok +', 'held');
select is(pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 30), 'refuse'), 'ok +', 'refused');
select is((select concat_ws(' ', count(*) filter (where t.work_date >= '2026-11-16'), max(t.work_date)) from public.timesheet_days t where t.guard_id = pg_temp.u(130)),
          '1 2026-11-21', 'the five are gone, head office''s own fill stays');
select is((select count(*)::int from public.timesheet_log where action = 'answer:refuse' and guard_id = pg_temp.u(130)), 5, 'five history lines');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(31, '2026-11-16'), pg_temp.d(31, '2026-11-17'))), 'ok +', 'two fills');
select is(pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 31), 'approve'), 'ok +', 'approved');
select is(concat_ws(' ', pg_temp.row(31, '2026-11-16'), pg_temp.row(31, '2026-11-17')), 'worked/12.00/filled worked/12.00/filled', 'both count');

-- both kinds on one day, in both orders
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(32, '2026-11-21'))) || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(33, '2026-11-22')))
          || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(34, '2026-11-23'))) || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(35, '2026-11-25'))), 'ok +ok +ok +ok +',
          'four days that wait for two answers');
select is(pg_temp.row(32, '2026-11-21'), 'worked/12.50/filled/over_order,repeat_fill', 'both');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-21'), 'approve', over => pg_temp.over('2026-11-21'))
          || pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 32), 'approve'), 'ok +ok +', 'approve, approve');
select is(pg_temp.row(32, '2026-11-21'), 'worked/12.50/filled', 'it counts');
select is(pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 33), 'approve'), 'ok +', 'the fill approved first');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-22'), 'refuse'), 'ok +', 'the hours refused');
select is(pg_temp.row(33, '2026-11-22'), 'no row', 'the day is gone, though one answer was yes');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-23'), 'refuse'), 'ok +', 'the hours refused first');
select is(concat_ws(' | ', pg_temp.row(34, '2026-11-23'), pg_temp.req(pg_temp.rid('repeat_fill', g => 34))), 'no row | answered/gone/days/by01',
          'the other request closes by itself');
select is(pg_temp.ans(906, pg_temp.rid('repeat_fill', g => 35), 'refuse'), 'ok +', 'the fill refused first');
select is(concat_ws(' | ', pg_temp.row(35, '2026-11-25'), pg_temp.req(pg_temp.rid('over_order', '2026-11-25'))), 'no row | answered/gone/days/by01', 'the same');

-- ===== 5. sent up: head SA or head office ==========================================================================================================================
select is(pg_temp.ask(901, 'sent_up', 40, '2026-11-16'), 'ok +', 'the SA sends a day up');
select is(pg_temp.ask(905, 'sent_up', 40, '2026-11-16'), 'refused:waiting', 'once');
select is(pg_temp.ask(901, 'sent_up', 999, '2026-11-16'), 'refused:not_on_list', 'about a guard on the list');
select is(pg_temp.ask(901, 'sent_up', 40, (now() at time zone 'Asia/Manila')::date + 1,
                      half => public.timesheet__half_start((now() at time zone 'Asia/Manila')::date + 1)), 'refused:not_yet', 'about a day that has come');
select is(pg_temp.ans(901, pg_temp.rid('sent_up', '2026-11-16', 40), 'done'), '42501', 'the SA does not answer it');
select is(pg_temp.tb(905, pg_temp.rid('sent_up', '2026-11-16', 40)), '42501', 'only who asked takes it back');
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-16', 40), 'hold'), 'ok +', 'the head SA holds it');
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-16', 40), 'done', pg_temp.d(41, '2026-11-16')), '22023', 'the day answered is the day asked');
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-16', 40), 'done', pg_temp.hi(40, '2026-11-16'), pg_temp.over('2026-11-16', 2, 25)), 'ok +',
          'the head SA settles it above the order');
select is(concat_ws(' | ', pg_temp.row(40, '2026-11-16'), pg_temp.req(pg_temp.rid('sent_up', '2026-11-16', 40))), 'worked/12.50/filled/over_order | answered/done/by01',
          'which still waits for head office');
select is(pg_temp.ask(901, 'sent_up', 42, '2026-11-17'), 'ok +', 'sent up');
select is(pg_temp.tb(901, pg_temp.rid('sent_up', '2026-11-17', 42)), 'ok +', 'and taken back');
select is(pg_temp.req(pg_temp.rid('sent_up', '2026-11-17', 42)), 'answered/withdrawn/by01', 'withdrawn, no day');
-- about a shift
select is(pg_temp.ask(901, 'sent_up', null, '2026-11-18', 'DS'), 'ok +', 'a short shift sent up');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(43, '2026-11-18'))), 'refused:waiting', 'its days wait for the answer');
select is(pg_temp.ans(906, (select id from public.timesheet_requests where kind = 'sent_up' and guard_id is null), 'done', pg_temp.d(43, '2026-11-18')), 'ok +',
          'head office settles it with a day');
select is(pg_temp.row(43, '2026-11-18'), 'worked/12.00/filled', 'saved');
select is(pg_temp.ask(901, 'sent_up', 44, '2026-11-19'), 'ok +', 'sent up');
select is(pg_temp.ans(906, pg_temp.rid('sent_up', '2026-11-19', 44), 'done'), 'ok +', 'done with no day');
select is(pg_temp.row(44, '2026-11-19'), 'no row', 'nothing saved');
select is(pg_temp.ask(901, 'sent_up', 45, '2026-11-19'), 'ok +', 'sent up');
select pg_temp.rec(45, 1, '2026-11-19', 12);
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-19', 45), 'done', pg_temp.d(45, '2026-11-19')), 'changed', 'the save rules hold for an answer');
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-19', 45), 'done', pg_temp.d(45, '2026-11-19', hw => 'record')), '22023', 'which writes no record row');

-- ===== 6. two stores ===============================================================================================================================================
-- guards 50-59 are on A's list; their records are at B (50-55, 58), D (56), C (57)
select pg_temp.rec(g, 2, '2026-11-20', 9) from generate_series(50, 55) g;
select pg_temp.rec(56, 4, '2026-11-20', 9), pg_temp.rec(57, 3, '2026-11-20', 9), pg_temp.rec(58, 2, '2026-11-20', 9);
select is(pg_temp.ask(901, 'two_stores', 59, '2026-11-20'), 'changed', 'nothing elsewhere, nothing to ask');
-- the SA may not see B, asks, and takes it back
select is(pg_temp.ask(901, 'two_stores', 58, '2026-11-20'), 'ok +', '"this guard worked here"');
select is((select concat_ws(' ', q.other_detachment_id = pg_temp.u(2), q.status) from public.timesheet_requests q where q.id = pg_temp.rid('two_stores', '2026-11-20', 58)),
          't open', 'the request names the other store and writes no day');
select is(public.timesheet_take_back(pg_temp.u(901), pg_temp.rid('two_stores', '2026-11-20', 58)), '{"status": "ok"}'::jsonb, 'taken back: the reply is a status alone');
select is(concat_ws(' | ', pg_temp.row(58, '2026-11-20'), pg_temp.req(pg_temp.rid('two_stores', '2026-11-20', 58))), 'no row | answered/withdrawn/by01', 'closed, no day changed');

-- B settled the day as worked there before A asks: it turns into "worked elsewhere", never a second worked row
select is(pg_temp.sv(902, jsonb_build_array(pg_temp.d(50, '2026-11-20', h => 9, hw => 'kept')), store => 2), 'ok +', 'B settles it as worked there');
select is(pg_temp.ask(901, 'two_stores', 50, '2026-11-20'), 'ok +', 'asked');
select is(pg_temp.ask(901, 'two_stores', 50, '2026-11-20'), 'refused:waiting', 'once');
select is(pg_temp.ans(901, pg_temp.rid('two_stores', '2026-11-20', 50), 'there'), '42501', 'the SA does not answer it');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 50), 'here', other => 'old'), 'changed', 'the other store''s page was old');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 50), 'here'), '22023', '"here" says what was worked');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 50), 'hold'), 'ok +', 'held');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 50), 'here', pg_temp.d(50, '2026-11-20', h => 10)), 'ok +', 'the head SA says: here');
select is(concat_ws(' | ', pg_temp.row(50, '2026-11-20'), pg_temp.row(50, '2026-11-20', 2), pg_temp.req(pg_temp.rid('two_stores', '2026-11-20', 50))),
          'worked/10.00/changed/two_stores | other_store/changed/two_stores | answered/here/by01', 'worked here, "worked elsewhere" there');

-- catches: a settled transfer reads as "moved" at both stores on a day nobody touched, and neither store can be checked
create function pg_temp.moved(g int, d date, store int default 1) returns text language sql as $$
  select concat_ws('/', e ->> 'moved', e ->> 'elsewhere_changed')
    from jsonb_array_elements(public.timesheet__facts(pg_temp.u(store), public.timesheet__half_start(d)) -> 'days') e
   where e ->> 'guard_id' = pg_temp.u(100 + g)::text and e ->> 'work_date' = d::text
$$;
select is(concat_ws(' | ', pg_temp.moved(50, '2026-11-20'), pg_temp.moved(50, '2026-11-20', 2)), 'false/false | false/false', 'neither day of the answer reads as moved');
-- catches: a guard whose hours were moved here from another store is counted as filled by hand, and a later fill goes to head office
select is((select e -> 'before' ->> 0 from jsonb_array_elements(public.timesheet__facts(pg_temp.u(1), '2026-12-01') -> 'silent') e where e ->> 'guard_id' = pg_temp.u(150)::text),
          'false', 'the hours rest on the other store''s claim');
-- the same with a third store that says "day off": its row stays where it was among the rows seen
select pg_temp.rec(65, 2, '2026-11-20', 9);
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, how, seen, batch_id, saved_by)
values (pg_temp.u(3), pg_temp.u(165), '2026-11-20', 'day_off', 'changed', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(902));
select is(pg_temp.ask(901, 'two_stores', 65, '2026-11-20') || pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 65), 'here', pg_temp.d(65, '2026-11-20', h => 10)), 'ok +ok +', 'here');
select is(concat_ws(' | ', pg_temp.moved(65, '2026-11-20'), pg_temp.moved(65, '2026-11-20', 2)), 'false/false | false/false', 'neither has moved');

-- here with hours above the order: it still waits for head office
select is(pg_temp.ask(901, 'two_stores', 51, '2026-11-20'), 'ok +', 'asked');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 51), 'here', pg_temp.hi(51, '2026-11-20'), pg_temp.over('2026-11-20')), 'ok +', 'here, 12.5');
select is(pg_temp.row(51, '2026-11-20'), 'worked/12.50/changed/two_stores/over_order', 'waits');
select is(concat_ws(' | ', pg_temp.moved(51, '2026-11-20'), pg_temp.moved(51, '2026-11-20', 2)), 'false/false | false/false', 'a day that waits has not moved either');

-- there
select is(pg_temp.ask(901, 'two_stores', 52, '2026-11-20'), 'ok +', 'asked');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 52), 'there'), 'ok +', 'there');
select is(concat_ws(' | ', pg_temp.row(52, '2026-11-20'), pg_temp.row(52, '2026-11-20', 2)), 'other_store/changed/two_stores | no row', 'only this store is written');
select is(pg_temp.ask(901, 'two_stores', 53, '2026-11-20'), 'ok +', 'asked');
-- catches: a question is closed as "claim gone" while the other store still says worked, and both stores go on counting the guard
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 53), 'gone'), 'changed', 'not "gone" while B still says worked');
delete from public.dtr_entries where guard_id = pg_temp.u(153);
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 53), 'there'), 'changed', '"there" with nothing there would lose the hours');
-- catches: a question whose claim is gone can never be closed and neither store can be checked, or somebody who may not answer it closes it
select is(pg_temp.ans(901, pg_temp.rid('two_stores', '2026-11-20', 53), 'gone'), '42501', 'the SA does not close it');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 53), 'gone', pg_temp.d(53, '2026-11-20')), 'ok +', 'the head SA does, also with a day sent along');
select is(concat_ws(' | ', pg_temp.row(53, '2026-11-20'), pg_temp.row(53, '2026-11-20', 2), pg_temp.req(pg_temp.rid('two_stores', '2026-11-20', 53)),
                    (select count(*) from public.timesheet_log where action = 'answer:gone')), 'no row | no row | answered/gone/by01 | 1',
          'closed and logged, no day written');
-- catches: B's record turns into a day off between ask and answer, and "here" writes hours no claim stands behind, which the repeat-fill history never counts
select pg_temp.rec(66, 2, '2026-11-20', 9);
select is(pg_temp.ask(901, 'two_stores', 66, '2026-11-20'), 'ok +', 'asked');
update public.dtr_entries set status = 'day_off', hours_worked = 0 where guard_id = pg_temp.u(166);
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 66), 'here', pg_temp.d(66, '2026-11-20', h => 10)), 'changed', '"here" with no claim left');

-- the other store changed, and a second question is open there: nothing at either store
select is(pg_temp.ask(901, 'two_stores', 54, '2026-11-20'), 'ok +', 'asked');
create temp table ob as select pg_temp.stamp(pg_temp.u(2), '2026-11-16') as v;
select is(pg_temp.ask(902, 'sent_up', 54, '2026-11-20', store => 2), 'refused:waiting', 'B sees the question and asks no second one');
insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, asked_by)
values (pg_temp.u(2), '2026-11-16', 'sent_up', pg_temp.u(154), '2026-11-20', pg_temp.u(902));
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 54), 'here', pg_temp.d(54, '2026-11-20'), other => (select v from ob)), 'changed', 'old page of B');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 54), 'here', pg_temp.d(54, '2026-11-20')), 'refused:waiting', 'a fresh page: B''s question first');
select is(concat_ws(' | ', pg_temp.row(54, '2026-11-20'), pg_temp.row(54, '2026-11-20', 2)), 'no row | no row', 'nothing written');

-- the DAR owns the other store
select is(pg_temp.ask(901, 'two_stores', 55, '2026-11-20'), 'ok +', 'asked');
set local session_replication_role = replica;
update public.detachments set dar_owns_hours_from = '2026-11-30' where id = pg_temp.u(2);
set local session_replication_role = origin;
select is(pg_temp.ans(906, pg_temp.rid('two_stores', '2026-11-20', 55), 'here', pg_temp.d(55, '2026-11-20')), 'refused:dar_owned', 'nothing is written there');
set local session_replication_role = replica;
update public.detachments set dar_owns_hours_from = null where id = pg_temp.u(2);
set local session_replication_role = origin;

-- a store of a client without the page is never written
select is(pg_temp.ask(901, 'two_stores', 56, '2026-11-20'), 'ok +', 'the guard''s record is at D');
select is(pg_temp.ans(908, pg_temp.rid('two_stores', '2026-11-20', 56), 'here', pg_temp.d(56, '2026-11-20')), '42501', 'D is head office''s to answer');
select is(pg_temp.ans(906, pg_temp.rid('two_stores', '2026-11-20', 56), 'here', pg_temp.d(56, '2026-11-20')), 'ok +', 'head office: here');
select is((select count(*)::int from public.timesheet_days where guard_id = pg_temp.u(156)), 1, 'one row, at A');

-- a store of another client with the page: the head SA of both
select is(pg_temp.ask(901, 'two_stores', 57, '2026-11-20'), 'ok +', 'the guard''s record is at C');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 57), 'here', pg_temp.d(57, '2026-11-20')), '42501', 'a head SA of one of the two does not answer');
select ok(not pg_temp.may(905, pg_temp.rid('two_stores', '2026-11-20', 57)) and pg_temp.may(908, pg_temp.rid('two_stores', '2026-11-20', 57)), 'and is told so');
-- a third store claims the guard too
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
values (pg_temp.u(2), pg_temp.u(157), '2026-11-20', 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(902));
select is(pg_temp.ans(908, pg_temp.rid('two_stores', '2026-11-20', 57), 'here', pg_temp.d(57, '2026-11-20')), 'two_stores', 'not while a third store says worked');
delete from public.timesheet_days where guard_id = pg_temp.u(157);
select is(pg_temp.ans(908, pg_temp.rid('two_stores', '2026-11-20', 57), 'here', pg_temp.d(57, '2026-11-20')), 'ok +', 'the head SA of both');
select is(concat_ws(' | ', pg_temp.row(57, '2026-11-20'), pg_temp.row(57, '2026-11-20', 3)), 'worked/12.00/changed/two_stores | other_store/changed/two_stores', 'both stores');
select is(pg_temp.tb(901, pg_temp.rid('two_stores', '2026-11-20', 57)), 'changed', 'taken back after it was answered');

-- taking a repeat fill back removes only that guard's waiting fills
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.d(36, '2026-11-16'), pg_temp.d(37, '2026-11-16'))), 'ok +', 'two silent guards filled');
select is(pg_temp.tb(901, pg_temp.rid('repeat_fill', g => 36)), 'ok +', 'one taken back');
select is(concat_ws(' | ', pg_temp.row(36, '2026-11-16'), pg_temp.row(37, '2026-11-16'), pg_temp.req(pg_temp.rid('repeat_fill', g => 36))),
          'no row | worked/12.00/filled/repeat_fill | answered/gone/days/by01', 'the other guard''s stays');
select is(pg_temp.ans(906, gen_random_uuid(), 'approve'), 'changed', 'a request that is not there');
select is(pg_temp.ask(901, 'sent_up', 46, '2026-11-20'), 'ok +', 'sent up');
select is(pg_temp.ans(905, pg_temp.rid('sent_up', '2026-11-20', 46), 'done', pg_temp.d(46, '2026-11-20') || '{"guard_id": null}'), '22023', 'the day names the guard');

-- catches: the guard is saved as worked at a third store after the facts were read, and the answer errors out or half of it stays
select pg_temp.rec(60, 2, '2026-11-20', 9);
select is(pg_temp.ask(901, 'two_stores', 60, '2026-11-20'), 'ok +', 'asked');
create function public.pgtap_third_store_wins() returns trigger language plpgsql as $$
begin
  if new.guard_id = pg_temp.u(160) and new.detachment_id = pg_temp.u(1) then
    insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, seen, batch_id, saved_by)
    values (pg_temp.u(3), new.guard_id, new.work_date, 'worked', 'DS', 8, 'kept', '{}', gen_random_uuid(), new.saved_by);
  end if;
  return new;
end
$$;
create trigger pgtap_third_store_wins before insert on public.timesheet_days for each row execute function public.pgtap_third_store_wins();
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 60), 'here', pg_temp.d(60, '2026-11-20')), 'two_stores', 'two_stores, nothing at either store');
drop trigger pgtap_third_store_wins on public.timesheet_days;

-- catches: the hours above the order are refused or taken back and the other store stays "worked elsewhere", so neither store counts the guard
select pg_temp.rec(g, 2, d, 9) from (values (61, date '2026-11-17'), (62, '2026-11-18'), (63, '2026-11-21')) v(g, d);
create function pg_temp.here(g int, d date) returns text language sql as $$
  select pg_temp.ask(901, 'two_stores', g, d) || pg_temp.ans(905, pg_temp.rid('two_stores', d, g), 'here', pg_temp.hi(g, d), pg_temp.over(d))
$$;
select is(pg_temp.here(61, '2026-11-17'), 'ok +ok +', 'here, 12.5: B had saved nothing');
create function pg_temp.waits(actor int, store int) returns jsonb language sql as $$
  select public.timesheet_read(pg_temp.u(actor), array[pg_temp.u(store)], '2026-11-16') -> 0 -> 'here_waits'
$$;
create function pg_temp.wait(g int, d date) returns jsonb language sql as $$ select jsonb_build_object('guard_id', pg_temp.u(100 + g), 'work_date', d) $$;
-- catches: B offers buttons on a day every write refuses as "waiting", or the wait tells B's SA which store it is
select is(pg_temp.waits(902, 2), jsonb_build_array(pg_temp.wait(51, '2026-11-20'), pg_temp.wait(61, '2026-11-17')), 'B waits on two days: guard and date only');
select is(pg_temp.waits(901, 1), '[]'::jsonb, 'A, whose own days are the ones that wait, waits for no other store');
select is(position(pg_temp.u(1)::text in public.timesheet_read(pg_temp.u(902), array[pg_temp.u(2)], '2026-11-16')::text), 0, 'nothing in the answer to B names A');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-17'), 'refuse'), 'ok +', 'head office refuses');
select is(concat_ws(' | ', pg_temp.row(61, '2026-11-17'), pg_temp.row(61, '2026-11-17', 2)), 'no row | no row', 'both stores are back to their records');
select is((select concat_ws(' ', count(*), bool_and(l.new is null)) from public.timesheet_log l
            where l.action = 'answer:refuse' and l.guard_id = pg_temp.u(161) and l.detachment_id = pg_temp.u(2)), '1 t', 'logged at the other store too');
select is(pg_temp.waits(902, 2), jsonb_build_array(pg_temp.wait(51, '2026-11-20')), 'and that day no longer waits');
select is(pg_temp.sv(902, jsonb_build_array(pg_temp.d(62, '2026-11-18', h => 9, hw => 'kept')), store => 2), 'ok +', 'B saves its 9');
select is(pg_temp.here(62, '2026-11-18'), 'ok +ok +', 'here, 12.5');
select is(pg_temp.tb(905, pg_temp.rid('over_order', '2026-11-18')), 'ok +', 'the head SA takes it back');
select is(concat_ws(' | ', pg_temp.row(62, '2026-11-18'), pg_temp.row(62, '2026-11-18', 2)), 'no row | worked/9.00/kept', 'B''s 9 is back');
select is(pg_temp.moved(62, '2026-11-18', 2), 'false/false', 'and does not read as moved');
-- catches: B writes its "worked elsewhere" day again during the wait, the two days are no longer a pair, and the refusal leaves neither store counting the guard
select is(pg_temp.here(63, '2026-11-21'), 'ok +ok +', 'here, 12.5');
select is(pg_temp.sv(902, jsonb_build_array(pg_temp.d(63, '2026-11-21', 'other_store', hw => 'kept')), store => 2), 'refused:waiting', 'not by a save');
select is(pg_temp.ask(902, 'sent_up', 63, '2026-11-21', store => 2), 'ok +', 'B may still ask about it');
select is(pg_temp.ans(906, pg_temp.rid('sent_up', '2026-11-21', 63, 2), 'done', pg_temp.d(63, '2026-11-21', 'other_store', hw => 'kept')), 'refused:waiting',
          'nor by an answer');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-11-21'), 'refuse'), 'ok +', 'refused');
select is(concat_ws(' | ', pg_temp.row(63, '2026-11-21'), pg_temp.row(63, '2026-11-21', 2)), 'no row | no row', 'both stores are back to their records');

-- a guard who is no longer on the asking store's list: the read then looks at no other store for them
-- 81-85 have no home store, so they are on A's list only while something at A puts them there (an add, or a record)
set local session_replication_role = replica;
insert into public.employees (id, employee_type, full_name, status)
select pg_temp.u(100 + n), 'guard', 'TQ Guard ' || n, 'on_duty' from generate_series(81, 85) n;
set local session_replication_role = origin;
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
select pg_temp.u(1), pg_temp.u(100 + g), d::date, d::date, pg_temp.u(901)
  from (values (81, '2026-11-20'), (83, '2026-11-20'), (84, '2026-11-20'), (85, '2026-11-20'), (85, '2026-11-21')) v(g, d);
select pg_temp.rec(g, 2, '2026-11-20', 9) from unnest(array[81, 83, 84, 85]) g;
-- 82: A's record, and B saved the day as worked
select pg_temp.rec(82, 1, '2026-11-20', 12);
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
values (pg_temp.u(2), pg_temp.u(182), '2026-11-20', 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(902));
select is((select string_agg(pg_temp.ask(901, 'two_stores', g, '2026-11-20'), '' order by g) from generate_series(81, 85) g), 'ok +ok +ok +ok +ok +', 'five asked');
-- A takes its adds and its record back
delete from public.timesheet_guards where detachment_id = pg_temp.u(1) and guard_id in (pg_temp.u(181), pg_temp.u(183), pg_temp.u(184));
delete from public.timesheet_guards where guard_id = pg_temp.u(185) and from_date = '2026-11-20';
delete from public.dtr_entries where guard_id = pg_temp.u(182);
-- B's record of 83 is gone; B saves the day of 84 as off, which replaces its record
delete from public.dtr_entries where guard_id = pg_temp.u(183);
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, how, seen, batch_id, saved_by)
values (pg_temp.u(2), pg_temp.u(184), '2026-11-20', 'day_off', 'changed', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(902));
select is(jsonb_path_query_array(public.timesheet__facts(pg_temp.u(1), '2026-11-16') -> 'roster', '$[*] ? (@.guard_id == $a || @.guard_id == $b).guard_id',
                                 jsonb_build_object('a', pg_temp.u(181), 'b', pg_temp.u(182))), '[]'::jsonb, '81 and 82 are off A''s list');
-- catches: the claim is still at B, the guard only left A's list, and the question is closed as "claim gone"
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 81), 'gone'), 'changed', 'not "gone" over a record at B');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 82), 'gone'), 'changed', 'nor over a day saved at B');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 81), 'here', pg_temp.d(81, '2026-11-20')), 'refused:not_on_list', 'no "here" either');
select is(pg_temp.ans(901, pg_temp.rid('two_stores', '2026-11-20', 81), 'there'), '42501', 'the SA does not answer it');
-- catches: a question nobody can answer, so that neither store can ever be checked
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 81), 'there', pg_temp.d(81, '2026-11-20')), 'ok +', '"there" closes it, whatever is sent along');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 82), 'there'), 'ok +', 'also over a saved day');
select is(concat_ws(' | ', pg_temp.row(81, '2026-11-20'), pg_temp.row(81, '2026-11-20', 2), pg_temp.req(pg_temp.rid('two_stores', '2026-11-20', 81)),
                    pg_temp.row(82, '2026-11-20'), pg_temp.row(82, '2026-11-20', 2)),
          'no row | no row | answered/there/by01 | no row | worked/12.00/filled', 'no day written, B''s stays');
-- catches: "worked at the other store" is saved although no store has the guard's hours any more
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 83), 'there'), 'changed', 'not "there" with no claim left');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 84), 'there'), 'changed', 'nor over a day saved as off at B');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 83), 'gone'), 'ok +', 'with no claim left it is "gone"');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 84), 'gone'), 'ok +', 'a day saved as off at B replaces its record');
select is(pg_temp.ans(905, pg_temp.rid('two_stores', '2026-11-20', 85), 'there'), 'ok +', 'on the list on another date only: "there" closes it');
select is(pg_temp.row(85, '2026-11-20'), 'no row', 'and writes no day');

-- ===== 7. empty posts and "no order" ===============================================================================================================================
create function pg_temp.ep(actor int, d date, posts int, shift text default 'DS', stamp text default null) returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_set_empty_posts(%L, %L, %L, %L, %L, %L, %L, %L, null)', pg_temp.u(actor), pg_temp.u(1), '2026-11-16',
                            coalesce(stamp, pg_temp.stamp(pg_temp.u(1), '2026-11-16')), d, shift, posts, 'no_reliever'));
end
$$;
create function pg_temp.no(actor int, ds numeric, ns numeric, stamp text default null) returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_set_no_order(%L, %L, %L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(1), '2026-11-16',
                            coalesce(stamp, pg_temp.stamp(pg_temp.u(1), '2026-11-16')), ds, ns, 'the store has no post order yet'));
end
$$;
select is(pg_temp.ep(902, '2026-11-30', 1), '42501', 'another store''s SA');
select is(pg_temp.ep(901, '2026-11-30', 1, stamp => 'old'), 'changed', 'an old page');
select is(pg_temp.ep(901, '2026-11-30', 1), 'ok +', 'a post was empty');
select is(pg_temp.ep(901, '2026-11-30', 2), 'ok +', 'two');
select is((select concat_ws(' ', p.posts, p.version, p.saved_by = pg_temp.u(901)) from public.timesheet_empty_posts p), '2 2 t', 'one row per shift');
select is(pg_temp.ep(901, '2026-11-30', 0), 'ok +', 'zero removes it');
select is((select count(*)::int from public.timesheet_empty_posts), 0, 'gone');
select is(pg_temp.ep(901, '2026-11-30', 0), 'ok', 'and again is nothing');
select is(pg_temp.ask(901, 'sent_up', null, '2026-11-30', 'NS'), 'ok +', 'a question about that night');
select is(pg_temp.ep(901, '2026-11-30', 1, 'NS'), 'refused:waiting', 'is answered before posts are marked empty');
select is(pg_temp.no(902, 12, null), '42501', 'another store''s SA');
select is(pg_temp.no(901, 12.25, null), '22023', 'half hours');
select is(pg_temp.no(901, 12, null, 'old'), 'changed', 'an old page');
select is(pg_temp.no(901, 12, 10), 'ok +', 'the SA says how long the shifts are');
select is((select concat_ws(' ', p.no_order, p.no_order_by = pg_temp.u(901), p.status) from public.timesheet_periods p where p.half_start = '2026-11-16'),
          '{"ds": 12, "ns": 10} t open', 'kept on the half month');
select is(pg_temp.no(901, null, null), 'ok +', 'and clears it');
select is((select num_nulls(p.no_order, p.no_order_reason, p.no_order_by, p.no_order_at) from public.timesheet_periods p where p.half_start = '2026-11-16'), 4, 'all four');

-- ===== a batch id shared by two plain saves is not one "here" answer ================================================================================================
-- The half month before, so that B (store 2) has nothing else in it. A save takes its batch from the caller, so the rows and their history lines are given the
-- same batch here by hand: two days that were never halves of one answer.
create function pg_temp.share(batch int, other int) returns void language sql as $$
  update public.timesheet_days set batch_id = pg_temp.u($2) where batch_id = pg_temp.u($1);
  update public.timesheet_log set batch_id = pg_temp.u($2) where batch_id = pg_temp.u($1);
$$;
create function pg_temp.kept_b(g int, d date) returns text language sql as $$
  select concat_ws(' ', pg_temp.row(g, d, 2),
    (select concat_ws(' ', t.version, p.status) from public.timesheet_days t
       left join public.timesheet_periods p on p.detachment_id = t.detachment_id and p.half_start = '2026-10-16'
      where t.detachment_id = pg_temp.u(2) and t.guard_id = pg_temp.u(100 + g) and t.work_date = d))
$$;
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
select pg_temp.u(2), pg_temp.u(100 + g), d::date, d::date, pg_temp.u(902) from (values (70, '2026-10-26'), (71, '2026-10-27'), (72, '2026-10-28')) v(g, d);
select is(pg_temp.sv(902, jsonb_build_array(pg_temp.d(70, '2026-10-26', 'day_off')), batch => 611, store => 2)
          || pg_temp.sv(902, jsonb_build_array(pg_temp.d(71, '2026-10-27', 'day_off')), batch => 612, store => 2)
          || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(72, '2026-10-28')), pg_temp.over('2026-10-28'), batch => 615)
          || pg_temp.sv(902, jsonb_build_array(pg_temp.d(72, '2026-10-28', 'other_store', hw => 'kept')), batch => 616, store => 2), 'ok +ok +ok +ok +',
          'two days off and one worked elsewhere at B; that last guard waits at A for office');
select pg_temp.share(615, 616);
-- catches: a store cannot be checked because a day elsewhere that only shares a batch id waits
select is(pg_temp.run(format('select public.timesheet_check_store(%L, %L, %L, %L, %L, %L)', pg_temp.u(902), pg_temp.u(2), '2026-10-16',
                             pg_temp.stamp(pg_temp.u(2), '2026-10-16'), '[]', '{}')), 'ok +', 'B is checked: that wait is not its own');
select is(pg_temp.sv(901, jsonb_build_array(pg_temp.hi(70, '2026-10-26', hw => 'changed')), pg_temp.over('2026-10-26'), batch => 613)
          || pg_temp.sv(901, jsonb_build_array(pg_temp.hi(71, '2026-10-27', hw => 'changed')), pg_temp.over('2026-10-27'), batch => 614), 'ok +ok +',
          'two days at A above the order wait');
select pg_temp.share(613, 611);
select pg_temp.share(614, 612);
-- catches: taking back or refusing the wait at A removes a day of B, also of a checked B, with no look at the actor's level there
select is(pg_temp.tb(901, pg_temp.rid('over_order', '2026-10-26')), 'ok +', 'the SA of A takes the wait back');
select is(concat_ws(' | ', pg_temp.row(70, '2026-10-26'), pg_temp.kept_b(70, '2026-10-26')), 'no row | day_off/filled 1 checked',
          'A''s day is put back, B''s day and its check stay');
select is(pg_temp.ans(906, pg_temp.rid('over_order', '2026-10-27'), 'refuse'), 'ok +', 'head office refuses the other');
select is(concat_ws(' | ', pg_temp.row(71, '2026-10-27'), pg_temp.kept_b(71, '2026-10-27')), 'no row | day_off/filled 1 checked',
          'the same for a refusal');

-- ===== 8. who may execute ==========================================================================================================================================
create temp table fns as select unnest(array['public.timesheet_set_empty_posts(uuid, uuid, date, text, date, text, integer, text, text)',
  'public.timesheet_set_no_order(uuid, uuid, date, text, numeric, numeric, text)',
  'public.timesheet_ask(uuid, uuid, date, text, text, uuid, date, text, text, text, jsonb)', 'public.timesheet_take_back(uuid, uuid)',
  'public.timesheet_may_answer(uuid, uuid)', 'public.timesheet_answer(uuid, uuid, text, text, text, jsonb, jsonb, text)']) as f;
select is((select count(*)::int from fns cross join unnest(array['anon', 'authenticated', 'public']) r where has_function_privilege(r, f, 'EXECUTE')), 0,
          'no session or anon call reaches them');
select is((select count(*)::int from fns where has_function_privilege('service_role', f, 'EXECUTE')), 6, 'the app server can');

select * from finish();
rollback;
