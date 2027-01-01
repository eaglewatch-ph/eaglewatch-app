-- EW #699 PR 1: check a store's half month, open it again, mark it copied, compare stores (supabase/migrations/20270402100200_timesheet_writes.sql).
-- Synthetic data only; everything rolls back. Each assertion names the production failure it catches.
-- One store per case (two for a transfer), all of one client. Logins: 901 SA of every store, 905 head SA, 906 head office, 907 head office that may only look.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69907000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.stamp(store int, half date default '2026-11-16') returns text language sql as $$ select md5(public.timesheet__facts(pg_temp.u(store), half)::text) $$;
create function pg_temp.world() returns text language sql as $$
  select md5(concat(
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_days t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.id) from public.timesheet_requests t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.detachment_id, t.half_start) from public.timesheet_periods t),
    (select string_agg(to_jsonb(t)::text, ',' order by t.detachment_id) from public.timesheet_compare_stores t),
    (select count(*) from public.timesheet_log)))
$$;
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
-- the record rows the app sends: every record of a day nobody saved
create function pg_temp.recs(store int, half date default '2026-11-16') returns jsonb language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', e ->> 'guard_id', 'work_date', e ->> 'work_date', 'how', 'record',
           'kind', case when e ->> 'status' = 'present' then 'worked' else e ->> 'status' end,
           'shift', case when e ->> 'status' = 'present' then e ->> 'shift' end,
           'hours', case when e ->> 'status' = 'present' then (e ->> 'hours_worked')::numeric end)), '[]')
    from jsonb_array_elements(public.timesheet__facts(pg_temp.u(store), half) -> 'records') e
   where not exists (select 1 from public.timesheet_days t where t.detachment_id = pg_temp.u(store) and t.guard_id = (e ->> 'guard_id')::uuid
                        and t.work_date = (e ->> 'work_date')::date)
$$;
-- the same ordered posts and hours for the day shift of every date
create function pg_temp.orders(n int, h numeric) returns jsonb language sql as $$
  select jsonb_object_agg(d::date, jsonb_build_object('ds', jsonb_build_object('n', n, 'h', h), 'ns', jsonb_build_object('n', 0, 'h', 0)))
    from generate_series('2026-11-16'::timestamp, '2026-11-30', interval '1 day') d
$$;
create function pg_temp.chk(actor int, store int, days jsonb default null, orders jsonb default null, stamp text default null) returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_check_store(%L, %L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), '2026-11-16',
                            coalesce(stamp, pg_temp.stamp(store)), coalesce(days, pg_temp.recs(store)), coalesce(orders, pg_temp.orders(5, 60))));
end
$$;
create function pg_temp.d(g int, d date, h numeric default 12, hw text default 'kept', k text default 'worked', x jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('guard_id', pg_temp.u(100 + g), 'work_date', d, 'kind', k, 'shift', case when k = 'worked' then 'DS' end,
    'hours', case when k = 'worked' then h end, 'how', hw, 'known_by', case when hw = 'filled' and k = 'worked' then 'visited' end) || x
$$;
create function pg_temp.sv(actor int, store int, day jsonb, over jsonb default '[]', batch int default null) returns text language plpgsql as $$
declare v_day jsonb;
begin
  v_day := day || jsonb_build_object('expect_version', (select t.version from public.timesheet_days t
             where t.detachment_id = pg_temp.u(store) and t.guard_id = (day ->> 'guard_id')::uuid and t.work_date = (day ->> 'work_date')::date));
  return pg_temp.run(format('select public.timesheet_save_days(%L, %L, %L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), '2026-11-16',
                            pg_temp.stamp(store), jsonb_build_array(v_day), over, coalesce(pg_temp.u(batch), gen_random_uuid())));
end
$$;
create function pg_temp.reopen(actor int, store int, reason text default 'a late sound-off', stamp text default null) returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_open_again(%L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), '2026-11-16',
                            coalesce(stamp, pg_temp.stamp(store)), reason));
end
$$;
create function pg_temp.copied(actor int, store int, stamp text default null) returns text language plpgsql as $$
begin
  return pg_temp.run(format('select public.timesheet_mark_copied(%L, %L, %L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), '2026-11-16',
                            coalesce(stamp, pg_temp.stamp(store)), 'print-1'));
end
$$;
create function pg_temp.compare(actor int, store int, turn_on boolean default true) returns text language sql as $$
  select pg_temp.run(format('select public.timesheet_set_compare_store(%L, %L, %L)', pg_temp.u(actor), pg_temp.u(store), turn_on))
$$;
create function pg_temp.status(store int) returns text language sql as $$
  select coalesce((select p.status from public.timesheet_periods p where p.detachment_id = pg_temp.u(store) and p.half_start = '2026-11-16'), 'none')
$$;

set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(801), 'pgTAP TK client');
insert into public.timesheet_clients (client_id) values (pg_temp.u(801));
insert into public.detachments (id, name, area, city, client_id) select pg_temp.u(s), 'pgTAP TK store ' || s, 'NCR', 'Pgtap City', pg_temp.u(801) from generate_series(1, 25) s;
insert into auth.users (id, email, aud, role) select pg_temp.u(900 + n), 'pgtap-tk-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array[1, 5, 6, 7]) n;
insert into public.profiles (id, email, roles, status)
select pg_temp.u(900 + n), 'pgtap-tk-' || n || '@pgtap.invalid', r, 'active'
  from (values (1, array['sa']), (5, array['sa']), (6, array['admin', 'super_admin']), (7, array['admin'])) v(n, r)
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
update public.profiles set admin_classifications = array['manhour'] where id = pg_temp.u(907);
delete from public.admin_section_restrictions where section_key = 'reports-sa';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('manhour', 'reports-sa', 'write');
insert into public.employees (id, employee_type, full_name, user_id, status)
select pg_temp.u(200 + n), 'sa', 'TK Person ' || n, pg_temp.u(900 + n), 'on_duty' from unnest(array[1, 5]) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) select pg_temp.u(s), pg_temp.u(201), 'Security Assistant' from generate_series(1, 25) s;
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.u(205), pg_temp.u(801));
-- guard 1 is assigned to store 1 (all 15 days), guard 7 to store 7; everybody else is on a list by a record only (one day each)
insert into public.employees (id, employee_type, full_name, detachment_id, status)
select pg_temp.u(100 + n), 'guard', 'TK Guard ' || n, case when n in (1, 7) then pg_temp.u(n) end, 'on_duty' from generate_series(1, 36) n;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
select pg_temp.u(101), pg_temp.u(1), d::date, case when d::date = '2026-11-22' then 'day_off' else 'present' end, 'DS', case when d::date = '2026-11-22' then 0 else 12 end, 'manual'
  from generate_series('2026-11-16'::timestamp, '2026-11-30', interval '1 day') d
union all
select pg_temp.u(g), pg_temp.u(s), '2026-11-17'::date, 'present', 'DS', h, 'manual'
  from (values (102, 3, 12), (103, 4, 12), (105, 5, 12), (106, 5, 12), (108, 6, 12), (109, 6, 12), (110, 8, 12), (112, 9, 12), (201, 9, 12),
               (113, 10, 9), (114, 12, 9), (115, 13, 12), (116, 14, 12), (117, 15, 12)) v(g, s, h);
set local session_replication_role = origin;

-- ===== 1. a clean store ===========================================================================================================================================
select is(pg_temp.chk(907, 1), '42501', 'head office that may only look does not check');
select is(pg_temp.chk(901, 1, stamp => 'old'), 'changed', 'an old page');
create temp table s0 as select pg_temp.stamp(1) as v;
select is(pg_temp.chk(901, 1, orders => pg_temp.orders(1, 12), stamp => (select v from s0)), 'ok +', 'the SA checks the store');
select is((select concat_ws(' ', count(*), count(*) filter (where t.how = 'record'), count(*) filter (where t.kind = 'day_off'))
             from public.timesheet_days t where t.detachment_id = pg_temp.u(1)), '15 15 1', 'every day on the list has a row');
select is((select concat_ws(' ', p.status, p.sa_employee_id = pg_temp.u(201), p.checked_by = pg_temp.u(901), p.checked_orders -> '2026-11-16' -> 'ds' ->> 'h',
                            jsonb_array_length(p.checked_roster)) from public.timesheet_periods p where p.detachment_id = pg_temp.u(1)), 'checked t t 12 1',
          'signed with the store''s SA, the orders and the list');
select is((select count(*)::int from public.timesheet_log l where l.detachment_id = pg_temp.u(1) and l.action = 'check'), 16, 'one line a day and one for the half month');
select is(pg_temp.chk(901, 1, stamp => (select v from s0)), 'changed', 'the same press again');
select is(pg_temp.chk(901, 1), 'refused:checked', 'a checked store is not checked again');

-- ===== 2. a checked store takes Keep and nothing else =============================================================================================================
update public.dtr_entries set hours_worked = 11 where guard_id = pg_temp.u(101) and work_date = '2026-11-17';
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-18', 8, 'changed')), 'refused:checked', 'no other change');
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-17', 8, 'changed')), 'refused:checked', 'not even on the day that moved');
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-17', 8, 'kept')), 'refused:checked', '"keep" keeps the value it holds');
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-18', 12, 'kept')), 'refused:checked', 'a day that did not move');
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-17', 12, 'kept'), batch => 601), 'ok +', 'Keep');
select is(pg_temp.status(1), 'checked', 'the store stays checked');
select is(pg_temp.run(format('select public.timesheet_undo_batch(%L, %L)', pg_temp.u(901), pg_temp.u(601))), 'refused:checked', 'and nothing is undone in it');

-- ===== 3. copied ===================================================================================================================================================
select is(pg_temp.copied(907, 1), '42501', 'head office that may only look copies nothing');
select is(pg_temp.copied(901, 1, 'old'), 'changed', 'an old page');
select is(pg_temp.copied(901, 1), 'ok +', 'copied');
select is((select concat_ws(' ', p.copied_by = pg_temp.u(901), p.copied_print, p.copied_at is not null) from public.timesheet_periods p where p.detachment_id = pg_temp.u(1)),
          't print-1 t', 'remembered with what was copied');
select is(pg_temp.copied(901, 2), 'refused:not_checked', 'only a checked store is copied');

-- ===== 4. compare stores ===========================================================================================================================================
select is(pg_temp.compare(901, 1), '42501', 'an SA does not set a compare store');
select is(pg_temp.compare(907, 1), '42501', 'nor head office that may only look');
select is(pg_temp.compare(905, 1), 'ok +', 'the head SA does');
select is(pg_temp.compare(905, 1), 'ok', 'twice is once');
select is(pg_temp.copied(901, 1), 'refused:compare_store', 'a store typed by hand to compare is never copied');
select is(pg_temp.compare(906, 1, false), 'ok +', 'head office takes it off');
select is((select count(*)::int from public.timesheet_compare_stores where detachment_id = pg_temp.u(1)), 0, 'gone');

-- ===== 5. open again ==============================================================================================================================================
select is(pg_temp.reopen(907, 1), '42501', 'head office that may only look opens nothing');
select is(pg_temp.reopen(901, 1, '  '), '22023', 'a reason is required');
create temp table r0 as select pg_temp.stamp(1) as v;
select is(pg_temp.reopen(901, 1), 'ok +', 'open again');
select is((select concat_ws(' ', p.status, num_nulls(p.sa_employee_id, p.checked_by, p.checked_at, p.checked_orders, p.checked_roster), p.copied_print,
                            (select count(*) from public.timesheet_days t where t.detachment_id = p.detachment_id))
             from public.timesheet_periods p where p.detachment_id = pg_temp.u(1)), 'open 5 print-1 15', 'the signature goes, the days and the copy mark stay');
select is((select concat_ws(' ', l.old ->> 'status', l.new ->> 'reason') from public.timesheet_log l where l.action = 'open_again'), 'checked a late sound-off',
          'the signature and the reason are in the history');
select is(pg_temp.reopen(901, 1), 'changed', 'an open store is not opened again');
select is(pg_temp.sv(901, 1, pg_temp.d(1, '2026-11-18', 8, 'changed')), 'ok +', 'and takes changes');
-- catches: the first press is sent again after somebody checked the store anew, and takes their signature away
select is(pg_temp.chk(901, 1, orders => pg_temp.orders(1, 12)), 'ok +', 'checked again');
select is(pg_temp.reopen(901, 1, stamp => (select v from r0)), 'changed', 'the late retry of the first press');
select is(pg_temp.status(1), 'checked', 'the newer check stands');

-- ===== 6. what stops a check =======================================================================================================================================
select is(pg_temp.run(format('select public.timesheet_check_store(%L, %L, %L, %L, %L, %L)', pg_temp.u(901), pg_temp.u(2),
            public.timesheet__half_start((now() at time zone 'Asia/Manila')::date),
            pg_temp.stamp(2, public.timesheet__half_start((now() at time zone 'Asia/Manila')::date)), '[]', '{}')), 'refused:not_over', 'the half month is still running');
select is(pg_temp.chk(901, 3, days => '[{"guard_id": "x", "work_date": "2026-11-17", "kind": "worked", "how": "kept"}]'), '22023', 'a check writes record rows only');

-- a question held by head office, a day that waits, and a question another store asks
select is(pg_temp.run(format('select public.timesheet_ask(%L, %L, %L, %L, %L, %L, %L, null, null, null, %L)', pg_temp.u(901), pg_temp.u(3), '2026-11-16',
            pg_temp.stamp(3), 'sent_up', pg_temp.u(102), '2026-11-17', '[]')), 'ok +', 'sent up');
select is(pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, null, %L, null, null, null)', pg_temp.u(906),
            (select id from public.timesheet_requests where detachment_id = pg_temp.u(3)), pg_temp.stamp(3), 'hold')), 'ok +', 'held');
select is(pg_temp.chk(901, 3), 'refused:waiting', 'a held question stops the check');
select is(pg_temp.sv(901, 4, pg_temp.d(3, '2026-11-18', 12.5, 'filled', 'worked', '{"over_order": true}')), 'refused:not_on_list', 'the guard''s list is that one day');
select is(pg_temp.sv(901, 4, pg_temp.d(3, '2026-11-17', 12.5, 'kept', 'worked', '{"over_order": true}')), 'ok +', 'a day that waits');
delete from public.timesheet_requests where detachment_id = pg_temp.u(4);
select is(pg_temp.chk(901, 4), 'refused:waiting', 'a waiting day stops the check');
insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, other_detachment_id, asked_by)
values (pg_temp.u(2), '2026-11-16', 'two_stores', pg_temp.u(110), '2026-11-17', pg_temp.u(8), pg_temp.u(901));
select is(pg_temp.chk(901, 8), 'refused:waiting', 'so does a question another store asks about this one');
delete from public.timesheet_requests where detachment_id = pg_temp.u(2);

-- 22 hours ordered: 11 and 12
select is(pg_temp.sv(901, 5, pg_temp.d(5, '2026-11-17', 11, 'changed', 'worked', '{"reason": "left_early"}')), 'ok +', 'one guard at 11 with a reason');
select is(pg_temp.chk(901, 5, orders => pg_temp.orders(2, 22)), 'refused:over_order', '23 hours on an order of 22');
select is(pg_temp.chk(901, 5, orders => pg_temp.orders(1, 24)), 'refused:over_order', 'two guards on an order of one');
select is(pg_temp.chk(901, 5, orders => '{}'), 'refused:over_order', 'no order for the day is an order of none');
select is(pg_temp.run(format('select public.timesheet_ask(%L, %L, %L, %L, %L, null, %L, %L, %L, null, %L)', pg_temp.u(906), pg_temp.u(5), '2026-11-16', pg_temp.stamp(5),
            'over_order', '2026-11-17', 'DS', 'store_request', '[{"work_date": "2026-11-17", "shift": "DS", "guards": 2, "hours": 23}]')), 'ok +', 'head office approves 23');
select is(pg_temp.chk(901, 5, orders => pg_temp.orders(2, 22)), 'ok +', 'now it checks');

-- an approval that was undone no longer counts
select is(pg_temp.sv(906, 6, pg_temp.d(8, '2026-11-17', 12.5, 'changed', 'worked', '{"over_order": true, "reason": "handover"}'),
                     '[{"work_date": "2026-11-17", "shift": "DS", "guards": 3, "hours": 36}]', batch => 602), 'ok +', 'head office saves above the order');
select is(pg_temp.run(format('select public.timesheet_undo_batch(%L, %L)', pg_temp.u(906), pg_temp.u(602))), 'ok +', 'and undoes it');
select is(pg_temp.chk(901, 6, orders => pg_temp.orders(1, 12)), 'refused:over_order', 'the undone approval raises no limit');

-- a day on the list with nothing
select is(pg_temp.chk(901, 7), 'refused:incomplete', 'a blank day stops the check');
select is((select concat_ws(' ', jsonb_array_length(r -> 'missing'), r -> 'missing' -> 0 ->> 'guard_id' = pg_temp.u(107)::text, r -> 'missing' -> 0 ->> 'work_date')
             from (select public.timesheet_check_store(pg_temp.u(901), pg_temp.u(7), '2026-11-16', pg_temp.stamp(7), '[]', '{}') as r) x), '15 t 2026-11-16', 'and says which');

-- catches: a record a saved day cannot hold (odd hours, no shift) errors out the whole check instead of being refused
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
values (pg_temp.u(107), pg_temp.u(7), '2026-11-16', 'present', 'DS', 11.75, 'manual'), (pg_temp.u(107), pg_temp.u(7), '2026-11-17', 'present', null, 12, 'manual');
set local session_replication_role = origin;
select is(pg_temp.chk(901, 7, days => jsonb_build_array(pg_temp.d(7, '2026-11-16', 11.75, 'record'))), 'refused:not_the_record', 'odd hours are rounded and saved first');
select is(pg_temp.chk(901, 7, days => jsonb_build_array(pg_temp.d(7, '2026-11-17', 12, 'record', x => '{"shift": null}'))), 'refused:not_the_record',
          'hours without a shift are saved first');

-- a record row has to say what the record says
select is(pg_temp.chk(901, 8, days => jsonb_build_array(pg_temp.d(10, '2026-11-17', 11, 'record'))), 'refused:not_the_record', 'other hours than the record');
select is(pg_temp.chk(901, 8, days => jsonb_build_array(pg_temp.d(10, '2026-11-17', 12, 'record', 'other_store'))), 'refused:not_the_record', '"worked elsewhere" with nothing elsewhere');
select is(pg_temp.chk(901, 8, days => jsonb_build_array(pg_temp.d(10, '2026-11-18', 12, 'record'))), 'refused:not_on_list', 'a day that is not on the list');
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
values (pg_temp.u(2), pg_temp.u(110), '2026-11-17', 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(901));
select is(pg_temp.chk(901, 8), 'two_stores', 'the guard is saved as worked at another store');
select is(pg_temp.chk(901, 8, days => jsonb_build_array(pg_temp.d(10, '2026-11-17', 12, 'record', 'other_store'))), 'refused:not_the_record',
          'and "worked elsewhere" would hide the record here');
delete from public.timesheet_days where detachment_id = pg_temp.u(2);
select is(pg_temp.sv(901, 8, pg_temp.d(10, '2026-11-17')), 'ok +', 'the day is saved');
select is(pg_temp.chk(901, 8, days => jsonb_build_array(pg_temp.d(10, '2026-11-17', 12, 'record'))), 'changed', 'a saved day is not written again');

-- nobody signs for their own day
select is(pg_temp.chk(901, 9), 'refused:own_line', 'the SA''s own record is not taken by their own check');
select is(pg_temp.sv(905, 9, pg_temp.d(101, '2026-11-17')), 'ok +', 'the head SA saves it');
select is(pg_temp.chk(901, 9), 'ok +', 'then the SA can check');
select is(pg_temp.reopen(901, 9), 'ok +', 'opened again');
update public.timesheet_days set saved_by = pg_temp.u(901) where detachment_id = pg_temp.u(9) and guard_id = pg_temp.u(201);
select is(pg_temp.chk(901, 9), 'refused:own_line', 'a day of their own that they saved themselves');

-- a blank day on their own line is theirs too, not merely "incomplete"
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (pg_temp.u(2), pg_temp.u(201), '2026-11-17', '2026-11-17', pg_temp.u(906));
select is(pg_temp.chk(901, 2, days => '[]'), 'refused:own_line', 'somebody else has to save it');

-- saved 10 on a record of 9
select is(pg_temp.sv(901, 10, pg_temp.d(13, '2026-11-17', 10, 'changed', 'worked', '{"reason": "wrong_entry"}')), 'ok +', '10 on a record of 9');
update public.dtr_entries set hours_worked = 11 where guard_id = pg_temp.u(113);
select is(pg_temp.chk(901, 10), 'refused:moved', 'the record now says something else than at the save, and than what was saved');
update public.dtr_entries set hours_worked = 10 where guard_id = pg_temp.u(113);
select is(pg_temp.chk(901, 10), 'ok +', 'a record that now agrees is no question');
select is((select e ->> 'moved' from jsonb_array_elements(public.timesheet__facts(pg_temp.u(10), '2026-11-16') -> 'days') e), 'false', 'and the check writes what it saw');

-- hours at another store changed since the save
select is(pg_temp.sv(901, 11, pg_temp.d(14, '2026-11-17', hw => 'filled')), 'refused:not_on_list', 'the guard is on the other store''s list only');
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (pg_temp.u(11), pg_temp.u(114), '2026-11-17', '2026-11-17', pg_temp.u(901));
select is(pg_temp.sv(901, 11, pg_temp.d(14, '2026-11-17', hw => 'kept', k => 'other_store')), 'ok +', 'saved as worked elsewhere');
update public.dtr_entries set hours_worked = 10 where guard_id = pg_temp.u(114);
select is(pg_temp.chk(901, 11), 'refused:moved', 'the hours there changed');

set local session_replication_role = replica;
update public.detachments set dar_owns_hours_from = '2026-11-20' where id = pg_temp.u(13);
set local session_replication_role = origin;
select is(pg_temp.chk(906, 13), 'refused:dar_owned', 'a store the DAR owns is not checked');

-- every write refuses a store the DAR owns, and a signed half month
set local session_replication_role = replica;
insert into public.timesheet_guards (id, detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(713), pg_temp.u(13), pg_temp.u(120), '2026-11-17', '2026-11-17', pg_temp.u(901)), (pg_temp.u(714), pg_temp.u(14), pg_temp.u(121), '2026-11-17', '2026-11-17', pg_temp.u(901));
insert into public.timesheet_periods (detachment_id, half_start, status, checked_by, checked_at) values (pg_temp.u(14), '2026-11-16', 'checked', pg_temp.u(901), now());
set local session_replication_role = origin;
create function pg_temp.writes(store int, guard_row int) returns text language sql as $$
  select string_agg(pg_temp.run(c.q), ',' order by c.n) from (values
    (1, format('select public.timesheet_set_empty_posts(%L, %L, %L, %L, %L, %L, 1, null, null)', pg_temp.u(906), pg_temp.u(store), '2026-11-16', pg_temp.stamp(store), '2026-11-17', 'DS')),
    (2, format('select public.timesheet_set_no_order(%L, %L, %L, %L, 12, null, null)', pg_temp.u(906), pg_temp.u(store), '2026-11-16', pg_temp.stamp(store))),
    (3, format('select public.timesheet_ask(%L, %L, %L, %L, %L, null, %L, %L, null, null, %L)', pg_temp.u(906), pg_temp.u(store), '2026-11-16', pg_temp.stamp(store),
               'sent_up', '2026-11-17', 'DS', '[]')),
    (4, format('select public.timesheet_add_guard(%L, %L, %L, %L, %L)', pg_temp.u(906), pg_temp.u(store), pg_temp.u(122), '2026-11-17', '2026-11-17')),
    (5, format('select public.timesheet_remove_guard(%L, %L)', pg_temp.u(906), pg_temp.u(guard_row)))) c(n, q)
$$;
select is(pg_temp.writes(13, 713), repeat('refused:dar_owned,', 4) || 'refused:dar_owned', 'nothing is written where the DAR owns the hours');
select is(pg_temp.reopen(906, 13) || ',' || pg_temp.copied(906, 13), 'refused:dar_owned,refused:dar_owned', 'nor opened or copied');
select is(pg_temp.writes(14, 714), repeat('refused:checked,', 4) || 'refused:checked', 'nor changed under a signature');
-- a line added by hand: its own, or one somebody asked about, stays
insert into public.timesheet_guards (id, detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(715), pg_temp.u(15), pg_temp.u(201), '2026-11-17', '2026-11-17', pg_temp.u(906)), (pg_temp.u(716), pg_temp.u(15), pg_temp.u(123), '2026-11-17', '2026-11-17', pg_temp.u(906));
insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, asked_by)
values (pg_temp.u(15), '2026-11-16', 'sent_up', pg_temp.u(123), '2026-11-17', pg_temp.u(906));
select is(pg_temp.run(format('select public.timesheet_remove_guard(%L, %L)', pg_temp.u(901), pg_temp.u(715))), 'refused:own_line', 'nobody removes their own line');
select is(pg_temp.run(format('select public.timesheet_remove_guard(%L, %L)', pg_temp.u(901), pg_temp.u(716))), 'refused:waiting', 'nor a line that was asked about');
select is(pg_temp.run(format('select public.timesheet_set_empty_posts(%L, %L, %L, %L, %L, %L, 1, null, null)', pg_temp.u(901), pg_temp.u(15),
            public.timesheet__half_start((now() at time zone 'Asia/Manila')::date + 1),
            pg_temp.stamp(15, public.timesheet__half_start((now() at time zone 'Asia/Manila')::date + 1)), (now() at time zone 'Asia/Manila')::date + 1, 'DS')),
          'refused:not_yet', 'no post was empty tomorrow');
select is(pg_temp.run(format('select public.timesheet_set_no_order(%L, %L, %L, %L, null, null, null)', pg_temp.u(901), pg_temp.u(15), '2026-11-16', pg_temp.stamp(15))), 'ok',
          'clearing nothing writes nothing');
delete from public.timesheet_requests where detachment_id = pg_temp.u(15);
select is(pg_temp.sv(901, 15, pg_temp.d(23, '2026-11-17', hw => 'filled', k => 'day_off', x => '{"over_order": true}')), '22023', 'only worked hours are above an order');

-- catches: the guard is saved as worked at another store after this call read the facts, and the call errors out or half of it stays
create function public.pgtap_other_store_wins() returns trigger language plpgsql as $$
begin
  if new.guard_id = pg_temp.u(124) and new.detachment_id = pg_temp.u(16) then
    insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, seen, batch_id, saved_by)
    values (pg_temp.u(2), new.guard_id, new.work_date, 'worked', 'DS', 8, 'kept', '{}', gen_random_uuid(), new.saved_by);
  end if;
  return new;
end
$$;
create trigger pgtap_other_store_wins before insert on public.timesheet_days for each row execute function public.pgtap_other_store_wins();
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
values (pg_temp.u(125), pg_temp.u(16), '2026-11-17', 'present', 'DS', 12, 'manual'), (pg_temp.u(124), pg_temp.u(16), '2026-11-18', 'present', 'DS', 12, 'manual');
set local session_replication_role = origin;
select is(pg_temp.chk(901, 16), 'two_stores', 'the check answers two_stores and writes nothing');
select is(pg_temp.sv(901, 16, pg_temp.d(24, '2026-11-18')), 'two_stores', 'so does a save');
drop trigger pgtap_other_store_wins on public.timesheet_days;

-- ===== a day settled between two stores ============================================================================================================================
-- guard 28 is on store 18's list by hand, the record is at store 19
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (pg_temp.u(18), pg_temp.u(128), '2026-11-17', '2026-11-17', pg_temp.u(901));
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
values (pg_temp.u(128), pg_temp.u(19), '2026-11-17', 'present', 'DS', 9, 'manual');
select is(pg_temp.run(format('select public.timesheet_ask(%L, %L, %L, %L, %L, %L, %L, null, null, null, %L)', pg_temp.u(901), pg_temp.u(18), '2026-11-16',
            pg_temp.stamp(18), 'two_stores', pg_temp.u(128), '2026-11-17', '[]')), 'ok +', '"this guard worked here"');
select is(pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, %L, %L, %L, %L, null)', pg_temp.u(905),
            (select id from public.timesheet_requests where detachment_id = pg_temp.u(18) and kind = 'two_stores'), pg_temp.stamp(18), pg_temp.stamp(19), 'here',
            pg_temp.d(28, '2026-11-17', 12.5, 'changed', 'worked', '{"over_order": true}'), '[]')), 'ok +', 'here, above the order: it waits');
-- catches: the other store is signed while its half of the answer can still be put back
select is(pg_temp.chk(901, 19), 'refused:waiting', 'the other store waits too');
select is(pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, null, %L, null, %L, null)', pg_temp.u(906),
            (select id from public.timesheet_requests where detachment_id = pg_temp.u(18) and kind = 'over_order'), pg_temp.stamp(18), 'approve',
            '[{"work_date": "2026-11-17", "shift": "DS", "guards": 1, "hours": 12.5}]')), 'ok +', 'head office approves');
-- catches: a settled transfer cannot be checked at either store, with nothing touched since the answer
select is(pg_temp.chk(901, 19) || ',' || pg_temp.chk(901, 18), 'ok +,ok +', 'both stores check');

-- ===== a signed half month and its order ===========================================================================================================================
-- store 17: two guards at 12 on an order of two and 24 hours, and a third with a day off
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
select pg_temp.u(g), pg_temp.u(17), '2026-11-17', s, 'DS', h, 'manual' from (values (126, 'present', 12), (127, 'present', 12), (129, 'day_off', 0)) v(g, s, h);
select is(pg_temp.chk(901, 17, orders => pg_temp.orders(2, 24)), 'ok +', 'checked at its order');
update public.dtr_entries set hours_worked = 12.5 where guard_id = pg_temp.u(126);
-- catches: hours above the order count under a signature because the save did not say they are above it
select is(pg_temp.sv(901, 17, pg_temp.d(26, '2026-11-17', 12.5, 'new_record')), 'refused:over_order', '24.5 on 24 without an approval');
-- catches: a day that waits for head office sits under a signature
select is(pg_temp.sv(901, 17, pg_temp.d(26, '2026-11-17', 12.5, 'new_record', 'worked', '{"over_order": true}')), 'refused:over_order', 'nor to wait for one');
select is(pg_temp.sv(906, 17, pg_temp.d(26, '2026-11-17', 12.5, 'new_record', 'worked', '{"over_order": true}'),
                     '[{"work_date": "2026-11-17", "shift": "DS", "guards": 2, "hours": 24.5}]'), 'ok +', 'who may approve does so in the same save');
update public.dtr_entries set hours_worked = 11 where guard_id = pg_temp.u(126);
select is(pg_temp.sv(901, 17, pg_temp.d(26, '2026-11-17', 11, 'new_record')), 'ok +', 'hours that go down are taken');
-- catches: a guard more than ordered joins a signed shift whose hours still fit
update public.dtr_entries set status = 'present', hours_worked = 0.5 where guard_id = pg_temp.u(129);
select is(pg_temp.sv(901, 17, pg_temp.d(29, '2026-11-17', 0.5, 'new_record')), 'refused:over_order', 'three guards on an order of two');
-- catches: an approval already given is not counted, and the record it covers cannot be taken
update public.dtr_entries set hours_worked = 12.5 where guard_id = pg_temp.u(126);
select is(pg_temp.sv(901, 17, pg_temp.d(26, '2026-11-17', 12.5, 'new_record')), 'ok +', 'within the approved 24.5');
-- catches: a correction downward is refused because the shift is above what was signed already
update public.timesheet_periods set checked_orders = pg_temp.orders(1, 12) where detachment_id = pg_temp.u(17);
update public.dtr_entries set hours_worked = 11 where guard_id = pg_temp.u(127);
select is(pg_temp.sv(901, 17, pg_temp.d(27, '2026-11-17', 11, 'new_record')), 'ok +', 'lower is taken on a shift that is over');
select is(pg_temp.status(17), 'checked', 'and the signature stands');

-- ===== a signed store whose day is part of a transfer that still waits =============================================================================================
-- store 20 is checked at two guards and 24 hours (guards 31 and 32, guard 33 has a day off); store 21 says guard 31 worked there, above its order
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
select pg_temp.u(g), pg_temp.u(20), '2026-11-17', s, 'DS', h, 'manual' from (values (131, 'present', 12), (132, 'present', 12), (133, 'day_off', 0)) v(g, s, h);
select is(pg_temp.chk(901, 20, orders => pg_temp.orders(2, 24)), 'ok +', 'checked at its order');
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (pg_temp.u(21), pg_temp.u(131), '2026-11-17', '2026-11-17', pg_temp.u(901));
create function pg_temp.there() returns text language plpgsql as $$
declare v_asked text;
begin
  v_asked := pg_temp.run(format('select public.timesheet_ask(%L, %L, %L, %L, %L, %L, %L, null, null, null, %L)', pg_temp.u(901), pg_temp.u(21), '2026-11-16',
                                pg_temp.stamp(21), 'two_stores', pg_temp.u(131), '2026-11-17', '[]'));
  return v_asked || pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, %L, %L, %L, %L, null)', pg_temp.u(905),
           (select id from public.timesheet_requests where detachment_id = pg_temp.u(21) and kind = 'two_stores' and status <> 'answered'),
           pg_temp.stamp(21), pg_temp.stamp(20), 'here', pg_temp.d(31, '2026-11-17', 12.5, 'changed', 'worked', '{"over_order": true}'), '[]'));
end
$$;
create function pg_temp.office(answer text) returns text language sql as $$
  select pg_temp.run(format('select public.timesheet_answer(%L, %L, %L, null, %L, null, %L, null)', pg_temp.u(906),
           (select id from public.timesheet_requests where detachment_id = pg_temp.u(21) and kind = 'over_order' and status <> 'answered'), pg_temp.stamp(21), answer,
           '[{"work_date": "2026-11-17", "shift": "DS", "guards": 1, "hours": 12.5}]'))
$$;
select is(pg_temp.there(), 'ok +ok +', 'here, above the order: it waits');
update public.dtr_entries set status = 'present', hours_worked = 12 where guard_id = pg_temp.u(133);
-- catches: the room the transferred day left is used, then the refusal brings it back and the signed store is above its order
select is(pg_temp.sv(901, 20, pg_temp.d(33, '2026-11-17', 12, 'new_record')), 'refused:waiting', 'no save while the other half waits');
select is(pg_temp.office('refuse'), 'ok +', 'head office refuses, and the day comes back under the signature');
select is(pg_temp.sv(901, 20, pg_temp.d(33, '2026-11-17', 12, 'new_record')), 'refused:over_order', 'the save is compared with the order again');
select is(pg_temp.there(), 'ok +ok +', 'asked and answered again');
select is(pg_temp.office('approve'), 'ok +', 'head office approves');
select is(pg_temp.sv(901, 20, pg_temp.d(33, '2026-11-17', 12, 'new_record')), 'ok +', 'the day is gone for good, its room is free');

-- ===== a day off recorded at another store only ===================================================================================================================
-- Stores 22 and 23 list guards by hand who have no record there. Guard 34 has a day off and guard 35 a leave at store 24. Guard 36 has a day off at store 24
-- and a saved worked day at store 25.
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
select pg_temp.u(s), pg_temp.u(g), '2026-11-17'::date, '2026-11-17'::date, pg_temp.u(901) from (values (22, 134), (22, 135), (23, 136)) v(s, g);
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
select pg_temp.u(g), pg_temp.u(24), '2026-11-17', s, 'DS', 0, 'manual' from (values (134, 'day_off'), (135, 'leave'), (136, 'day_off')) v(g, s);
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
values (pg_temp.u(25), pg_temp.u(136), '2026-11-17', 'worked', 'DS', 12, 'filled', 'visited', '{"record": null, "elsewhere": []}', gen_random_uuid(), pg_temp.u(901));
create function pg_temp.away(g int, k text) returns jsonb language sql as $$ select pg_temp.d(g, '2026-11-17', hw => 'record', k => k) $$;

-- catches: a day is checked as a kind the other store does not say for this guard (guard 35's leave taken for guard 34, who has a day off)
select is(pg_temp.chk(901, 22, days => jsonb_build_array(pg_temp.away(34, 'leave'), pg_temp.away(35, 'leave'))), 'refused:not_the_record',
          'only the kind the other store says');
-- catches: a day off at one store hides hours worked at a third, and the guard is checked as off
select is(pg_temp.chk(901, 23, days => jsonb_build_array(pg_temp.away(36, 'day_off'))), 'refused:not_the_record', 'a worked claim elsewhere still stops it');
-- catches: a store with a guard whose day off or leave is recorded at another store only can never be checked
select is(pg_temp.chk(901, 22, days => jsonb_build_array(pg_temp.away(34, 'day_off'), pg_temp.away(35, 'leave'))), 'ok +',
          'a day off and a leave recorded at another store only are checked');
select is((select string_agg(concat_ws(' ', t.kind, t.how), ',' order by t.guard_id) from public.timesheet_days t where t.detachment_id = pg_temp.u(22)),
          'day_off record,leave record', 'saved as the other store says');
-- catches: a check leaves its own days reading as moved, so the signed store asks to be looked at again or is not checked a second time
select is((select string_agg(concat_ws(' ', d ->> 'moved', d ->> 'elsewhere_changed'), ',')
             from jsonb_array_elements(public.timesheet__facts(pg_temp.u(22), '2026-11-16') -> 'days') d), 'false false,false false', 'nothing reads as moved');
select is(pg_temp.reopen(901, 22) || ',' || pg_temp.chk(901, 22), 'ok +,ok +', 'opened again and checked again, nothing having changed');

-- ===== 7. who may execute ==========================================================================================================================================
create temp table fns as select unnest(array['public.timesheet_check_store(uuid, uuid, date, text, jsonb, jsonb)', 'public.timesheet_open_again(uuid, uuid, date, text, text)',
  'public.timesheet_mark_copied(uuid, uuid, date, text, text)', 'public.timesheet_set_compare_store(uuid, uuid, boolean)']) as f;
select is((select count(*)::int from fns cross join unnest(array['anon', 'authenticated', 'public']) r where has_function_privilege(r, f, 'EXECUTE')), 0,
          'no session or anon call reaches them');
select is((select count(*)::int from fns where has_function_privilege('service_role', f, 'EXECUTE')), 4, 'the app server can');

select * from finish();
rollback;
