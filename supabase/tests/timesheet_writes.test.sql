-- EW #699 PR 1: saving days, undo and guards added by hand (supabase/migrations/20270402100200_timesheet_writes.sql).
-- Synthetic data only; everything rolls back. Each assertion names the production failure it catches.
-- Stores 1 (A) and 2 (B) belong to client 801, 3 (C) to client 802, both with the page; 4 (D) is of a client without it.
-- Logins: 901 SA of A, 902 SA of B, 905 head SA of 801, 906 and 907 head office (907's own record works at A), 910 a supervisor at A, 914 covering A.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69905000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.stamp(store int, half date) returns text language sql as $$ select md5(public.timesheet__facts(pg_temp.u(store), half)::text) $$;
-- everything the feature writes: a refusal must leave it as it was
create function pg_temp.world() returns text language sql as $$
  select md5(concat(
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_days t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_requests t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_guards t),
    (select count(*) from public.timesheet_log)))
$$;
-- one element of p_days; guard n is employee 100 + n
create function pg_temp.d(g int, d date, k text default 'worked', h numeric default 12, hw text default 'kept', x jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('guard_id', pg_temp.u(100 + g), 'work_date', d, 'kind', k, 'shift', case when k = 'worked' then 'DS' end,
    'hours', case when k = 'worked' then h end, 'how', hw, 'known_by', case when hw = 'filled' and k = 'worked' then 'visited' end) || x
$$;
create function pg_temp.over(d date, guards int, hours numeric) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('work_date', d, 'shift', 'DS', 'guards', guards, 'hours', hours))
$$;
-- save as the app does: a fresh stamp and the version the page showed. Answers 'status[:why]' (or the SQLSTATE), plus '+' when something was written.
create function pg_temp.sv(actor int, store int, days jsonb, over jsonb default '[]', batch int default null, half date default '2026-11-16', stamp text default null)
returns text language plpgsql as $$
declare
  v_before text := pg_temp.world();
  v_days jsonb;
  r jsonb;
  t text;
begin
  select jsonb_agg(case when e ? 'expect_version' then e else e || jsonb_build_object('expect_version',
           (select t.version from public.timesheet_days t where t.detachment_id = pg_temp.u(store) and t.guard_id = (e ->> 'guard_id')::uuid and t.work_date = (e ->> 'work_date')::date)) end)
    into v_days from jsonb_array_elements(days) e;
  begin
    r := public.timesheet_save_days(pg_temp.u(actor), pg_temp.u(store), half, coalesce(stamp, pg_temp.stamp(store, half)), v_days, over,
                                    case when batch is null then gen_random_uuid() else pg_temp.u(batch) end);
    t := concat_ws(':', r ->> 'status', r ->> 'why');
  exception when others then
    t := sqlstate;
  end;
  return t || case when pg_temp.world() <> v_before then ' +' else '' end;
end
$$;
create function pg_temp.undo(actor int, batch int) returns text language plpgsql as $$
declare v_before text := pg_temp.world(); r jsonb; t text;
begin
  begin
    r := public.timesheet_undo_batch(pg_temp.u(actor), pg_temp.u(batch));
    t := concat_ws(':', r ->> 'status', r ->> 'why');
  exception when others then t := sqlstate;
  end;
  return t || case when pg_temp.world() <> v_before then ' +' else '' end;
end
$$;
create function pg_temp.add(actor int, store int, guard int, f date default '2026-11-18', t date default '2026-11-20') returns text language plpgsql as $$
declare v_before text := pg_temp.world(); r jsonb; x text;
begin
  begin
    r := public.timesheet_add_guard(pg_temp.u(actor), pg_temp.u(store), pg_temp.u(100 + guard), f, t);
    x := concat_ws(':', r ->> 'status', r ->> 'why');
  exception when others then x := sqlstate;
  end;
  return x || case when pg_temp.world() <> v_before then ' +' else '' end;
end
$$;
create function pg_temp.rem(actor int, id uuid) returns text language plpgsql as $$
declare v_before text := pg_temp.world(); r jsonb; x text;
begin
  begin
    r := public.timesheet_remove_guard(pg_temp.u(actor), id);
    x := concat_ws(':', r ->> 'status', r ->> 'why');
  exception when others then x := sqlstate;
  end;
  return x || case when pg_temp.world() <> v_before then ' +' else '' end;
end
$$;
create function pg_temp.row(store int, g int, d date) returns text language sql as $$
  select concat_ws('/', t.kind, t.hours, t.how, nullif(array_to_string(t.needs, ','), ''))
    from public.timesheet_days t where t.detachment_id = pg_temp.u(store) and t.guard_id = pg_temp.u(100 + g) and t.work_date = d
$$;
create function pg_temp.req(kind text, d date default null, g int default null) returns text language sql as $$
  select string_agg(concat_ws('/', q.status, q.answer, q.guards, q.hours, case when q.with_days then 'days' end), ' ' order by q.asked_at, q.status)
    from public.timesheet_requests q
   where q.kind = $1 and ($2 is null or q.work_date = $2) and ($3 is null or q.guard_id = pg_temp.u(100 + $3)) and q.detachment_id = pg_temp.u(1)
$$;

set local session_replication_role = replica;
insert into public.clients (id, name) select pg_temp.u(800 + n), 'pgTAP TW client ' || n from generate_series(1, 3) n;
insert into public.timesheet_clients (client_id) values (pg_temp.u(801)), (pg_temp.u(802));
insert into public.detachments (id, name, area, city, client_id, store_group)
select pg_temp.u(s), 'pgTAP TW store ' || s, 'NCR', 'Pgtap City', pg_temp.u(800 + c), 7 from (values (1, 1), (2, 1), (3, 2), (4, 3)) v(s, c);
insert into auth.users (id, email, aud, role) select pg_temp.u(900 + n), 'pgtap-tw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from unnest(array[1, 2, 5, 6, 7, 10, 14]) n;
insert into public.profiles (id, email, roles, status)
select pg_temp.u(900 + n), 'pgtap-tw-' || n || '@pgtap.invalid', r, 'active'
  from (values (1, array['sa']), (2, array['sa']), (5, array['sa']), (6, array['admin', 'super_admin']), (7, array['admin', 'super_admin']),
               (10, array['supervisor']), (14, array['sa'])) v(n, r)
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
-- the logins' own employee records; 201, 206 and 207 are also on A's list
insert into public.employees (id, employee_type, full_name, user_id, detachment_id, status)
select pg_temp.u(200 + n), 'sa', 'TW Person ' || n, pg_temp.u(900 + n), case when n in (1, 6, 7) then pg_temp.u(1) end, 'on_duty'
  from unnest(array[1, 2, 5, 6, 7, 10, 14]) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values (pg_temp.u(1), pg_temp.u(201), 'Security Assistant'), (pg_temp.u(2), pg_temp.u(202), 'Security Assistant'), (pg_temp.u(1), pg_temp.u(210), 'Supervisor');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.u(205), pg_temp.u(801));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values (pg_temp.u(1), pg_temp.u(214), '2026-11-16', '2026-11-30');
-- guards 1-40 at A, 41-45 at B; 50 and 52 belong to the other client, 51 to client 802; 53 has left
insert into public.employees (id, employee_type, full_name, detachment_id, status)
select pg_temp.u(100 + n), 'guard', 'TW Guard ' || n, pg_temp.u(case when n <= 40 then 1 when n <= 45 then 2 when n = 51 then 3 else 4 end),
       case when n = 52 then 'on_vacation_leave' when n = 53 then 'resigned' else 'on_duty' end
  from unnest(array(select generate_series(1, 45)) || array[50, 51, 52, 53]) n;
update public.employees set detachment_id = null where id = pg_temp.u(153);
-- slot 5 of B (A's group): 50 is on duty there, 52 is on leave
insert into public.branch_guard_slots (detachment_id, slot_number, employee_id, guard_name)
values (pg_temp.u(2), 5, pg_temp.u(150), 'TW Guard 50'), (pg_temp.u(1), 5, pg_temp.u(152), 'TW Guard 52');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
select pg_temp.u(100 + g), pg_temp.u(s), d::date, 'present', 'DS', h, 'manual'
  from (values (1, 1, '2026-11-17', 9), (1, 1, '2026-11-18', 9), (2, 1, '2026-11-17', 12), (201, 1, '2026-11-17', 12), (206, 1, '2026-11-17', 12),
               (207, 1, '2026-11-24', 12)) v(g, s, d, h)
 where g < 100
union all
select pg_temp.u(g), pg_temp.u(s), d::date, 'present', 'DS', h, 'manual'
  from (values (201, 2, '2026-11-19', 8), (206, 1, '2026-11-17', 12), (207, 1, '2026-11-24', 12)) v(g, s, d, h);
set local session_replication_role = origin;

-- ===== 1. a save ===================================================================================================================================================
-- the stamp the page read, not one the test worked out
create temp table s0 as select public.timesheet_read(pg_temp.u(901), array[pg_temp.u(1)], '2026-11-16') -> 0 ->> 'stamp' as v;
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-17', h => 10, hw => 'changed', x => '{"reason": "wrong_entry"}')), batch => 501,
                     stamp => (select v from s0)), 'ok +', 'the SA saves 10 on a record of 9');
select is(pg_temp.row(1, 1, '2026-11-17'), 'worked/10.00/changed', 'the day is saved');
select is((select concat_ws(' ', t.seen #>> '{record,hours_worked}', t.saved_by = pg_temp.u(901), t.batch_id = pg_temp.u(501), t.version)
             from public.timesheet_days t where t.guard_id = pg_temp.u(101) and t.work_date = '2026-11-17'), '9.00 t t 1', 'with what was seen, who and the batch');
select is((select concat_ws(' ', count(*), bool_and(l.old is null), max(l.new ->> 'hours'), max(l.action)) from public.timesheet_log l where l.batch_id = pg_temp.u(501)),
          '1 t 10.00 save', 'and one history line with no earlier row');
-- catches: a slow phone sends the press twice and the second says "changed" or saves again
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-17', h => 10, hw => 'changed', x => '{"expect_version": null}')), batch => 501,
                     stamp => (select v from s0)), 'ok', 'the same press again answers ok and writes nothing');
select is(public.timesheet_save_days(pg_temp.u(901), pg_temp.u(1), '2026-11-16', 'old', jsonb_build_array(pg_temp.d(1, '2026-11-17')), '[]', pg_temp.u(501)),
          jsonb_build_object('status', 'ok', 'saved', 1, 'waiting', 0, 'batch', pg_temp.u(501), 'repeat', true), 'with the first answer, marked as a repeat');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-18', hw => 'changed')), stamp => (select v from s0)), 'changed', 'an old stamp saves nothing');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-17', hw => 'changed', x => '{"expect_version": null}'))), 'changed',
          'nor does a page that showed no saved day where there is one');

-- catches: a batch id used again answers "ok" for hours that were never written, or ties two unrelated presses together
select is(pg_temp.sv(902, 2, jsonb_build_array(pg_temp.d(41, '2026-11-17', hw => 'filled')), batch => 501), '22023', 'the id of a press at another store');
select is(pg_temp.sv(905, 1, jsonb_build_array(pg_temp.d(7, '2026-11-18', hw => 'filled')), batch => 501), '22023', 'of another person''s press at this store');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(7, '2026-11-02', hw => 'filled')), batch => 501, half => '2026-11-01'), '22023',
          'of a press in another half month');

-- ===== 2. who may not ==============================================================================================================================================
select is(pg_temp.sv(902, 1, jsonb_build_array(pg_temp.d(2, '2026-11-17'))), '42501', 'another store''s SA');
select is(pg_temp.sv(910, 1, jsonb_build_array(pg_temp.d(2, '2026-11-17'))), '42501', 'a supervisor on the store');
select is(pg_temp.sv(914, 1, jsonb_build_array(pg_temp.d(2, '2026-11-17'))), '42501', 'a covering SA');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(101, '2026-11-17'))), 'refused:own_line', 'nobody settles their own hours: the SA');
select is(pg_temp.sv(906, 1, jsonb_build_array(pg_temp.d(106, '2026-11-17'))), 'refused:own_line', 'nor a super admin');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'filled', x => '{"known_by": null}'))), '23514', 'a fill has to say how it is known');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(2, '2026-11-17', hw => 'filled'))), 'changed', 'a fill on a day that got a record is refused');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'kept'))), 'changed', 'and "kept" needs something to keep');
-- catches: half a bulk press saved
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'filled'), pg_temp.d(3, '2026-11-18', hw => 'filled'),
            pg_temp.d(3, '2026-11-19', hw => 'filled'), pg_temp.d(3, '2026-11-20', hw => 'filled'), pg_temp.d(2, '2026-11-17', hw => 'filled'))), 'changed',
          'one bad day in five saves nothing');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'filled'), pg_temp.d(41, '2026-11-18', hw => 'filled'))), 'refused:not_on_list',
          'a guard who is not on the list');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, (now() at time zone 'Asia/Manila')::date + 1, hw => 'filled')),
                     half => public.timesheet__half_start((now() at time zone 'Asia/Manila')::date + 1)), 'refused:not_yet', 'tomorrow has no hours yet');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'record'))), '22023', 'only the check writes a record row');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'filled'), pg_temp.d(3, '2026-11-17', hw => 'filled'))), '22023', 'one day twice in one press');

set local session_replication_role = replica;
update public.detachments set dar_owns_hours_from = '2026-11-30' where id = pg_temp.u(1);
set local session_replication_role = origin;
select is(pg_temp.sv(906, 1, jsonb_build_array(pg_temp.d(3, '2026-11-17', hw => 'filled'))), 'refused:dar_owned', 'a store the DAR owns');
select is(pg_temp.add(906, 1, 50), 'refused:dar_owned', 'nor a guard added there');
set local session_replication_role = replica;
update public.detachments set dar_owns_hours_from = null where id = pg_temp.u(1);
set local session_replication_role = origin;

insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, asked_by)
values (pg_temp.u(1), '2026-11-16', 'sent_up', pg_temp.u(104), '2026-11-17', pg_temp.u(901));
insert into public.timesheet_requests (detachment_id, half_start, kind, work_date, shift, asked_by)
values (pg_temp.u(1), '2026-11-16', 'sent_up', '2026-11-29', 'DS', pg_temp.u(901));
-- catches: the day somebody asked head office about is settled underneath the question
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(4, '2026-11-17', hw => 'filled'))), 'refused:waiting', 'a day with an open question');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(4, '2026-11-29', hw => 'filled'))), 'refused:waiting', 'a shift with an open question');

-- ===== 3. above the order ==========================================================================================================================================
-- catches: an hour above the order counts because an SA typed it
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(5, '2026-11-20', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-20', 1, 12.5)),
          'ok +', 'the SA''s 12.5 is saved');
select is(pg_temp.row(1, 5, '2026-11-20') || ' | ' || pg_temp.req('over_order', '2026-11-20'), 'worked/12.50/filled/over_order | open/days', 'and waits for one request');
select is(pg_temp.sv(905, 1, jsonb_build_array(pg_temp.d(6, '2026-11-20', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-20', 2, 25)),
          'ok +', 'the head SA''s too');
select is(pg_temp.row(1, 6, '2026-11-20') || ' | ' || pg_temp.req('over_order', '2026-11-20'), 'worked/12.50/filled/over_order | open/days', 'waits, on the same request');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(5, '2026-11-20', h => 12, hw => 'changed'))), 'refused:waiting', 'a waiting day is taken back, not saved over');
-- catches: a request on one guard blocks the whole shift
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(7, '2026-11-20', hw => 'filled'))), 'ok +', 'another guard''s day on that shift is saved');
select is(pg_temp.row(1, 7, '2026-11-20'), 'worked/12.00/filled', 'and counts');

select is(pg_temp.sv(906, 1, jsonb_build_array(pg_temp.d(5, '2026-11-21', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-21', 1, 12.5),
                     batch => 502), 'ok +', 'head office saves 12.5');
select is(pg_temp.row(1, 5, '2026-11-21') || ' | ' || pg_temp.req('over_order', '2026-11-21'), 'worked/12.50/filled | answered/approve/1/12.50',
          'it counts, with one approval holding the shift''s totals');
select is(pg_temp.sv(906, 1, jsonb_build_array(pg_temp.d(6, '2026-11-22', h => 12.5, hw => 'filled', x => '{"over_order": true}'))), '22023', 'no approval without the totals');
-- catches: a person approves the hours of the shift they themselves worked
select is(pg_temp.sv(907, 1, jsonb_build_array(pg_temp.d(5, '2026-11-24', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-24', 2, 24.5)),
          'ok +', 'head office whose own record works that shift saves');
select is(pg_temp.row(1, 5, '2026-11-24') || ' | ' || pg_temp.req('over_order', '2026-11-24'), 'worked/12.50/filled/over_order | open/days', 'and waits');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(5, '2026-11-25', h => 12.5, hw => 'filled', x => '{"over_order": true}'),
                                              pg_temp.d(6, '2026-11-25', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-25', 2, 25)),
          'ok +', 'two days of one shift in one press');
select is(pg_temp.req('over_order', '2026-11-25'), 'open/days', 'one request');

-- ===== 4. a silent guard filled again and again ====================================================================================================================
-- guards 8, 9, 10: filled by hand in the two half months before; 11: only in the one before; 9 sounded off this half month
set local session_replication_role = replica;
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
select pg_temp.u(1), pg_temp.u(100 + g), d::date, 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(901)
  from (values (8, '2026-10-17'), (8, '2026-11-02'), (9, '2026-10-17'), (9, '2026-11-02'), (10, '2026-10-17'), (10, '2026-11-02'), (11, '2026-11-02')) v(g, d);
insert into public.guard_soundoffs (guard_id, submitted_by, type, submitted_at) values (pg_temp.u(109), pg_temp.u(901), 'start', '2026-11-18 07:00+08');
set local session_replication_role = origin;
-- catches: a guard who never sounds off is paid from hours somebody types every half month
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(8, '2026-11-19', hw => 'filled'), pg_temp.d(8, '2026-11-20', hw => 'filled'))), 'ok +', 'two silent filled half months');
select is(pg_temp.row(1, 8, '2026-11-19') || ' ' || pg_temp.row(1, 8, '2026-11-20') || ' | ' || pg_temp.req('repeat_fill', null, 8),
          'worked/12.00/filled/repeat_fill worked/12.00/filled/repeat_fill | open/days', 'both days wait, on one request');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(11, '2026-11-19', hw => 'filled'), pg_temp.d(9, '2026-11-19', hw => 'filled'))), 'ok +', 'one silent half month, or a sound-off now');
select is(concat_ws(' ', pg_temp.row(1, 11, '2026-11-19'), pg_temp.row(1, 9, '2026-11-19')), 'worked/12.00/filled worked/12.00/filled', 'both count');
select is(pg_temp.sv(906, 1, jsonb_build_array(pg_temp.d(10, '2026-11-21', hw => 'filled'))), 'ok +', 'head office fills the silent guard');
select is(pg_temp.row(1, 10, '2026-11-21'), 'worked/12.00/filled', 'and it counts');
-- catches: the rule is walked around by filling a day off first and then changing it to 12 hours
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(10, '2026-11-22', 'day_off', hw => 'filled'))), 'ok +', 'a filled day off is no hour');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(10, '2026-11-22', hw => 'changed'))), 'ok +', 'changed into 12 hours with no record');
select is(pg_temp.row(1, 10, '2026-11-22'), 'worked/12.00/changed/repeat_fill', 'it waits like a fill');
update public.timesheet_requests set status = 'answered', answer = 'approve' where kind = 'repeat_fill' and guard_id = pg_temp.u(108);
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(8, '2026-11-21', hw => 'filled'))), 'ok +', 'after head office approved the guard');
select is(pg_temp.row(1, 8, '2026-11-21'), 'worked/12.00/filled', 'the next fill counts');
delete from public.timesheet_days where guard_id in (pg_temp.u(108)) and work_date >= '2026-11-16';
update public.timesheet_requests set status = 'answered', answer = 'refuse' where kind = 'repeat_fill' and guard_id = pg_temp.u(108);
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(8, '2026-11-23', h => 12.5, hw => 'filled', x => '{"over_order": true}')), pg_temp.over('2026-11-23', 1, 12.5)),
          'ok +', 'silent and above the order');
select is(pg_temp.row(1, 8, '2026-11-23'), 'worked/12.50/filled/over_order,repeat_fill', 'waits for both answers');

-- ===== 5. one guard, one store a day ===============================================================================================================================
select is(pg_temp.sv(902, 2, jsonb_build_array(pg_temp.d(41, '2026-11-17', hw => 'filled'))), 'ok +', 'B saves a day');
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(1), pg_temp.u(141), '2026-11-17', '2026-11-18', pg_temp.u(901));
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(41, '2026-11-17', hw => 'changed'))), 'two_stores', 'A cannot save the same guard and day as worked');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(41, '2026-11-17', 'other_store', hw => 'changed'))), 'changed', '"worked elsewhere" only as kept or new record');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(41, '2026-11-17', 'other_store', hw => 'kept'))), 'ok +', 'kept as worked elsewhere');

-- the SA's own line, where their record is at B: somebody else finishes it
select is(pg_temp.sv(905, 1, jsonb_build_array(pg_temp.d(101, '2026-11-19', 'other_store', hw => 'kept'))), 'ok +', 'the head SA settles the SA''s own day as worked elsewhere');
select is(pg_temp.sv(905, 1, jsonb_build_array(pg_temp.d(101, '2026-11-20', 'other_store', hw => 'kept'))), 'changed', 'not when nothing is elsewhere');
select is(pg_temp.sv(905, 1, jsonb_build_array(pg_temp.d(101, '2026-11-19', hw => 'changed'))), 'two_stores', 'and not as worked here');

-- "use the new record" takes the record's value and nothing else
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-18', h => 10, hw => 'new_record'))), 'changed', 'a value that is not the record''s');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-18', h => 9, hw => 'new_record'))), 'ok +', 'the record''s value');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(3, '2026-11-18', hw => 'new_record'))), 'changed', 'with no record there is none');

-- ===== 6. undo =====================================================================================================================================================
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(1, '2026-11-17', h => 11, hw => 'changed'), pg_temp.d(12, '2026-11-17', hw => 'filled')), batch => 503), 'ok +',
          'one press changes a day and adds one');
select is(pg_temp.undo(905, 503), '42501', 'only the person who pressed may undo');
select is(pg_temp.undo(901, 503), 'ok +', 'undo');
select is(concat_ws(' ', pg_temp.row(1, 1, '2026-11-17'), coalesce(pg_temp.row(1, 12, '2026-11-17'), 'gone')), 'worked/10.00/changed gone', 'the changed day is back, the new one gone');
select is((select t.batch_id = pg_temp.u(501) and t.version = 3 from public.timesheet_days t where t.guard_id = pg_temp.u(101) and t.work_date = '2026-11-17'), true,
          'as the earlier press wrote it, at a new version');
select is(pg_temp.undo(901, 503), 'refused:moved_on', 'a second undo does nothing');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(12, '2026-11-18', hw => 'filled')), batch => 504), 'ok +', 'a day');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(12, '2026-11-18', h => 10, hw => 'changed'))), 'ok +', 'saved again since');
select is(pg_temp.undo(901, 504), 'refused:moved_on', 'undo does not throw away the later save');
select is(pg_temp.undo(901, 599), 'refused:moved_on', 'a batch nobody saved');

select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(12, '2026-11-19', hw => 'filled')), batch => 505), 'ok +', 'a day');
insert into public.timesheet_requests (id, detachment_id, half_start, kind, guard_id, work_date, asked_by)
values (pg_temp.u(705), pg_temp.u(1), '2026-11-16', 'sent_up', pg_temp.u(112), '2026-11-19', pg_temp.u(901));
select is(pg_temp.undo(901, 505), 'refused:waiting', 'somebody asked about that day since');

-- the last waiting day undone closes its request
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(12, '2026-11-26', h => 12.5, hw => 'filled', x => '{"over_order": true}')), batch => 506), 'ok +', 'a waiting day');
select is(pg_temp.undo(901, 506), 'ok +', 'undone');
select is(pg_temp.req('over_order', '2026-11-26'), 'answered/gone/days', 'and nothing is left to answer');
-- an approval the press wrote goes with it
select is(pg_temp.undo(906, 502), 'ok +', 'head office undoes its 12.5');
select is(pg_temp.req('over_order', '2026-11-21'), 'answered/withdrawn/1/12.50', 'its approval no longer counts');

-- catches: undo puts hours back into a shift somebody asked about, because the day it takes back has no shift of its own
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(14, '2026-11-27', hw => 'filled'))), 'ok +', 'a worked day');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(14, '2026-11-27', 'day_off', hw => 'changed')), batch => 508), 'ok +', 'changed into a day off');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(2, '2026-11-17', 'day_off', hw => 'changed')), batch => 509), 'ok +', 'a day off over a day-shift record');
insert into public.timesheet_requests (id, detachment_id, half_start, kind, work_date, shift, asked_by)
values (pg_temp.u(706), pg_temp.u(1), '2026-11-16', 'sent_up', '2026-11-27', 'DS', pg_temp.u(901)),
       (pg_temp.u(707), pg_temp.u(1), '2026-11-16', 'sent_up', '2026-11-17', 'DS', pg_temp.u(901));
select is(pg_temp.undo(901, 508), 'refused:waiting', 'the hours that would come back are in the shift asked about');
select is(pg_temp.undo(901, 509), 'refused:waiting', 'so are the record''s, which return when the saved day goes');
update public.timesheet_requests set shift = 'NS' where id in (pg_temp.u(706), pg_temp.u(707));
select is(pg_temp.undo(901, 508) || ',' || pg_temp.undo(901, 509), 'ok +,ok +', 'a question about the night does not stop them');
delete from public.timesheet_requests where id in (pg_temp.u(706), pg_temp.u(707));

-- worked at A, turned into a day off, then worked at B: undo would pay the day twice
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(13, '2026-11-17', hw => 'filled'))), 'ok +', 'a worked day');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(13, '2026-11-17', 'day_off', hw => 'changed')), batch => 507), 'ok +', 'changed into a day off');
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(2), pg_temp.u(113), '2026-11-17', '2026-11-17', pg_temp.u(902));
select is(pg_temp.sv(902, 2, jsonb_build_array(pg_temp.d(13, '2026-11-17', hw => 'filled'))), 'changed', 'B cannot fill over A''s day off');
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
values (pg_temp.u(2), pg_temp.u(113), '2026-11-17', 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(902));
select is(pg_temp.undo(901, 507), 'two_stores', 'undo refuses and writes nothing');

-- ===== 7. guards added by hand =====================================================================================================================================
select is(pg_temp.add(901, 1, 51), 'refused:not_in_pool', 'a guard of another client');
select is(pg_temp.add(901, 1, 999), 'refused:not_in_pool', 'an id that does not exist gets the same answer');
select is(pg_temp.add(901, 1, 52), 'refused:not_in_pool', 'a slot-5 guard of another client who is on leave');
select is(pg_temp.add(901, 1, 53), 'refused:not_in_pool', 'a guard who left');
select ok(position('TW Guard' in public.timesheet_add_guard(pg_temp.u(901), pg_temp.u(1), pg_temp.u(151), '2026-11-18', '2026-11-18')::text) = 0, 'no name in the answer');
select is(pg_temp.add(902, 1, 41), '42501', 'another store''s SA adds nobody');
select is(pg_temp.add(901, 1, 101), 'refused:own_line', 'nobody adds themselves');
select is(pg_temp.add(901, 1, 50), 'ok +', 'the group''s reliever, though of another client');
select is(pg_temp.add(901, 1, 42), 'ok +', 'a guard of the client''s other store');
select is(pg_temp.add(901, 1, 42), 'ok', 'the same press again adds nothing');
select is(pg_temp.add(901, 1, 42, '2026-11-18', '2026-11-22'), 'ok +', 'a longer span from the same day lengthens the line');
select is(pg_temp.add(901, 1, 42, '2026-11-18', '2026-12-01'), '22023', 'one half month at a time');
select is(pg_temp.sv(901, 1, jsonb_build_array(pg_temp.d(42, '2026-11-18', hw => 'filled'))), 'ok +', 'the added guard can be filled');
create temp table g42 as select id from public.timesheet_guards where detachment_id = pg_temp.u(1) and guard_id = pg_temp.u(142);
create temp table g50 as select id from public.timesheet_guards where detachment_id = pg_temp.u(1) and guard_id = pg_temp.u(150);
select is(pg_temp.rem(902, (select id from g50)), '42501', 'another store''s SA removes nobody');
select is(pg_temp.rem(901, (select id from g42)), 'refused:has_days', 'a guard with a saved day stays');
select is(pg_temp.rem(901, (select id from g50)), 'ok +', 'one without goes');
select is(pg_temp.rem(901, (select id from g50)), 'changed', 'and is gone');
-- catches: an ordinary save is answered as a repeat, and its audit entry says so
select is(public.timesheet_save_days(pg_temp.u(901), pg_temp.u(1), '2026-11-16', pg_temp.stamp(1, '2026-11-16'),
            jsonb_build_array(pg_temp.d(42, '2026-11-19', hw => 'filled', x => '{"expect_version": null}')), '[]', pg_temp.u(510)),
          jsonb_build_object('status', 'ok', 'saved', 1, 'waiting', 0, 'batch', pg_temp.u(510)), 'a first save''s answer has no repeat key');

-- ===== 8. who may execute ==========================================================================================================================================
select is((select count(*)::int from unnest(array['public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid)', 'public.timesheet_undo_batch(uuid, uuid)',
              'public.timesheet_add_guard(uuid, uuid, uuid, date, date)', 'public.timesheet_remove_guard(uuid, uuid)']) f
            cross join unnest(array['anon', 'authenticated', 'public']) r where has_function_privilege(r, f, 'EXECUTE')), 0, 'no session or anon call reaches the writes');
select is((select count(*)::int from unnest(array['public.timesheet_save_days(uuid, uuid, date, text, jsonb, jsonb, uuid)', 'public.timesheet_undo_batch(uuid, uuid)',
              'public.timesheet_add_guard(uuid, uuid, uuid, date, date)', 'public.timesheet_remove_guard(uuid, uuid)']) f
            where has_function_privilege('service_role', f, 'EXECUTE')), 4, 'the app server can');

select * from finish();
rollback;
