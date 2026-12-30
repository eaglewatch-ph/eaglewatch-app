-- EW #699 PR 1: pgTAP for supabase/migrations/20270402100050_timesheet_tables.sql.
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, made-up names); everything rolls back.
-- Stores and guards are written under session_replication_role = replica; the timesheet rows and every merge run with triggers and foreign keys on.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69901000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.err(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.merr(a int, b int) returns text language plpgsql as $$ begin perform public.merge_detachment(pg_temp.u(a), pg_temp.u(b)); return 'ok'; exception when others then return sqlerrm; end $$;

set local session_replication_role = replica;
insert into public.detachments (id, name, area, city)
select pg_temp.u(n), 'pgTAP TS store ' || n, 'NCR', 'Pgtap City' from generate_series(1, 40) n;
insert into public.employees (id, employee_type, full_name, detachment_id, status)
select pg_temp.u(100 + n), 'guard', 'TS Guard ' || n, pg_temp.u(1), 'on_duty' from generate_series(1, 20) n;
set local session_replication_role = origin;
insert into auth.users (id, email, aud, role) values (pg_temp.u(900), 'pgtap-ts-900@pgtap.invalid', 'authenticated', 'authenticated');

-- One saved day. Store and guard are the small numbers above; 900 is the login that saved it.
create function pg_temp.day(p_store int, p_guard int, p_date date, p_kind text, p_hours numeric default 12, p_needs text[] default '{}', p_by int default 900, p_batch int default null)
returns uuid language sql as $$
  insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, reason, needs, seen, batch_id, saved_by)
  values (pg_temp.u(p_store), pg_temp.u(100 + p_guard), p_date, p_kind, case when p_kind = 'worked' then 'DS' end, case when p_kind = 'worked' then p_hours end,
          'changed', 'wrong_entry', p_needs, '{"record": null, "elsewhere": []}'::jsonb, coalesce(pg_temp.u(p_batch), gen_random_uuid()), pg_temp.u(p_by))
  returning id
$$;
create function pg_temp.req(p_store int, p_kind text, p_guard int default null, p_date date default null, p_shift text default null,
                            p_with_days boolean default false, p_other int default null, p_by int default 900)
returns uuid language sql as $$
  insert into public.timesheet_requests (detachment_id, half_start, kind, guard_id, work_date, shift, with_days, other_detachment_id, asked_by)
  values (pg_temp.u(p_store), '2026-12-01', p_kind, pg_temp.u(100 + p_guard), p_date, p_shift, p_with_days, pg_temp.u(p_other), pg_temp.u(p_by))
  returning id
$$;
create function pg_temp.checked(p_store int) returns void language sql as $$
  insert into public.timesheet_periods (detachment_id, half_start, status, checked_by, checked_at, checked_orders, checked_roster)
  values (pg_temp.u(p_store), '2026-12-01', 'checked', pg_temp.u(900), now(), '{}'::jsonb, '[]'::jsonb)
$$;

-- ===== 1. closed to sessions =====================================================================================================================================
create temp table ts_tables as select unnest(array['timesheet_clients', 'timesheet_compare_stores', 'timesheet_periods', 'timesheet_days',
  'timesheet_empty_posts', 'timesheet_guards', 'timesheet_requests', 'timesheet_log']) as t;
-- catches: a signed-in user reading or writing hours straight through the API, past the SA / head office rules
select is((select count(*)::int from ts_tables x cross join unnest(array['anon', 'authenticated']) r
             cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p where has_table_privilege(r, 'public.' || x.t, p)), 0,
          'anon and authenticated hold nothing on the eight tables');
-- catches: the app server writing a row without its history line
select is((select count(*)::int from ts_tables x cross join unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
            where has_table_privilege('service_role', 'public.' || x.t, p)), 0, 'service_role cannot write them directly');
select is((select count(*)::int from ts_tables x where has_table_privilege('service_role', 'public.' || x.t, 'SELECT')), 8, 'service_role can read all eight');
select is((select count(*)::int from ts_tables x join pg_class c on c.oid = ('public.' || x.t)::regclass
            where c.relrowsecurity and not exists (select 1 from pg_policy p where p.polrelid = c.oid)), 8, 'row security is on and no policy opens any of them');
select ok(not has_sequence_privilege('authenticated', pg_get_serial_sequence('public.timesheet_log', 'id'), 'USAGE')
          and not has_sequence_privilege('anon', pg_get_serial_sequence('public.timesheet_log', 'id'), 'USAGE'), 'no session role can advance the history sequence');

-- ===== 2. rows the database must refuse ==========================================================================================================================
select is(pg_temp.err($$select pg_temp.day(1, 1, '2026-12-01', 'worked', null)$$), '23514', 'a worked day with no hours is refused (it would read as 0)');
select is(pg_temp.err($$select pg_temp.day(1, 1, '2026-12-01', 'worked', 12.25)$$), '23514', 'hours off the half-hour steps are refused');
select is(pg_temp.err($$insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, hours, how, seen, batch_id, saved_by)
                        values (pg_temp.u(1), pg_temp.u(101), '2026-12-01', 'day_off', 12, 'filled', '{}', gen_random_uuid(), pg_temp.u(900))$$), '23514',
          'a day off cannot carry hours (they would be paid)');
select lives_ok($$select pg_temp.day(1, 1, '2026-12-01', 'worked')$$, 'a worked day is saved');
select is(pg_temp.err($$select pg_temp.day(2, 1, '2026-12-01', 'worked')$$), '23505', 'one guard cannot be worked at two stores on one day');
select lives_ok($$select pg_temp.day(2, 1, '2026-12-01', 'other_store')$$, 'the same date at the second store can say "worked elsewhere"');
select lives_ok($$select pg_temp.req(1, 'over_order', null, '2026-12-03', 'DS', true)$$, 'an over-order request is asked');
select is(pg_temp.err($$select pg_temp.req(1, 'over_order', null, '2026-12-03', 'DS', true)$$), '23505', 'the same shift cannot wait twice (null guard counts as equal)');

select is(public.timesheet_half_end('2028-02-16'), '2028-02-29'::date, 'the second half of February ends on the month''s last day');
select is(public.timesheet_half_end('2026-12-01'), '2026-12-15'::date, 'the first half ends on the 15th');

-- ===== 3. store merges ===========================================================================================================================================
-- (a) catches: a store with saved hours can no longer be merged away
select pg_temp.day(3, 2, '2026-12-01', 'worked'), pg_temp.day(3, 2, '2026-12-02', 'day_off');
select is(pg_temp.merr(3, 4), 'ok', 'a store with saved days merges');
select is((select count(*)::int from public.timesheet_days where detachment_id = pg_temp.u(4) and guard_id = pg_temp.u(102)), 2, 'its days moved to the kept store');
select is((select count(*)::int from public.timesheet_log where action = 'merged' and old ->> 'src_id' = pg_temp.u(3)::text and new ->> 'dst_id' = pg_temp.u(4)::text), 1,
          'the history holds one merged line naming both stores');

-- (b) catches: a clash on one day stops the merge, or the worked hours lose to a day off
select pg_temp.day(5, 3, '2026-12-01', 'worked'), pg_temp.day(6, 3, '2026-12-01', 'day_off'),
       pg_temp.day(5, 4, '2026-12-02', 'day_off'), pg_temp.day(6, 4, '2026-12-02', 'absent');
select is(pg_temp.merr(5, 6), 'ok', 'two stores with days in one half month merge');
select is((select string_agg(kind, ',' order by work_date) from public.timesheet_days where detachment_id = pg_temp.u(6)), 'worked,absent',
          'the worked row wins; otherwise the kept store''s row stands');
select is((select string_agg(old ->> 'kind', ',' order by work_date) from public.timesheet_log where action = 'merge_dropped' and guard_id in (pg_temp.u(103), pg_temp.u(104))),
          'day_off,day_off', 'each losing row is in the history');

-- (c) catches: a plain store delete silently taking the hours with it
select pg_temp.day(7, 5, '2026-12-01', 'worked');
select is(pg_temp.err($$delete from public.detachments where id = pg_temp.u(7)$$), '23503', 'a store with saved days cannot be deleted without a merge');

-- (d) catches: the merge fails because the store is only the OTHER store of a request
select pg_temp.req(8, 'two_stores', 6, '2026-12-01', null, false, 9);
select is(pg_temp.merr(9, 10), 'ok', 'a store named only as the other store merges');
select is((select other_detachment_id from public.timesheet_requests where detachment_id = pg_temp.u(8)), pg_temp.u(10), 'the request now names the kept store');

-- (e) catches: a store stays "checked" after another store''s days arrive
select pg_temp.checked(11), pg_temp.checked(12);
update public.timesheet_periods set copied_by = pg_temp.u(900), copied_at = now(), copied_print = 'p' where detachment_id = pg_temp.u(12);
select is(pg_temp.merr(11, 12), 'ok', 'two checked stores merge');
select is((select count(*) || '|' || string_agg(status || '|' || coalesce(checked_by::text, '-') || '|' || coalesce(copied_print, '-'), ',')
             from public.timesheet_periods where detachment_id in (pg_temp.u(11), pg_temp.u(12))), '1|open|-|-', 'one period: open, no signature, no copied mark');
select is((select count(*)::int from public.timesheet_log where action = 'merge_period' and old ->> 'detachment_id' in (pg_temp.u(11)::text, pg_temp.u(12)::text)
              and old ->> 'checked_by' = pg_temp.u(900)::text), 2, 'both signed rows are in the history');
-- (e2) the source is checked, the target only has a day
select pg_temp.checked(13);
select pg_temp.day(13, 7, '2026-12-04', 'leave'), pg_temp.day(14, 7, '2026-12-04', 'absent');
select is(pg_temp.merr(13, 14), 'ok', 'a checked store merges into one with a saved day');
select is((select string_agg(detachment_id::text || '|' || status || '|' || coalesce(checked_by::text, '-'), ',') from public.timesheet_periods where detachment_id in (pg_temp.u(13), pg_temp.u(14))),
          pg_temp.u(14)::text || '|open|-', 'the kept half month is open');
select is((select count(*)::int from public.timesheet_log where action = 'merge_period' and old ->> 'detachment_id' = pg_temp.u(13)::text and old ->> 'checked_by' = pg_temp.u(900)::text), 1,
          'the old signature is in the history');
-- (e3) the target has nothing in that half month: the check still holds
select pg_temp.checked(15);
select is(pg_temp.merr(15, 16), 'ok', 'a checked store merges into an untouched one');
select is((select status || '|' || checked_by::text from public.timesheet_periods where detachment_id = pg_temp.u(16)), 'checked|' || pg_temp.u(900)::text, 'the period moves and stays checked');
-- (e4) the target is checked, the source has only an empty post there
select pg_temp.checked(18);
insert into public.timesheet_empty_posts (detachment_id, work_date, shift, posts, reason, saved_by) values (pg_temp.u(17), '2026-12-05', 'NS', 1, 'no_reliever', pg_temp.u(900));
select is(pg_temp.merr(17, 18), 'ok', 'a store with only an empty post merges into a checked one');
select is((select status from public.timesheet_periods where detachment_id = pg_temp.u(18)), 'open', 'the checked store is open again');

-- (f) catches: two requests about one shift break the unique index and stop the merge
select pg_temp.day(19, 8, '2026-12-06', 'worked', 12.5, '{over_order}'), pg_temp.day(20, 9, '2026-12-06', 'worked', 12.5, '{over_order}');
select pg_temp.req(19, 'over_order', null, '2026-12-06', 'DS', false), pg_temp.req(20, 'over_order', null, '2026-12-06', 'DS', true);
select is(pg_temp.merr(19, 20), 'ok', 'two waiting requests for one shift merge');
select is((select string_agg(status || ':' || coalesce(answer, '-') || ':' || with_days::text, ',' order by status) from public.timesheet_requests
            where detachment_id = pg_temp.u(20)), 'answered:merged:false,open:-:false', 'one is left, without days when either was "Extra duty"; the other closed as merged');
-- a request between the two stores themselves has nothing left to ask
select pg_temp.req(21, 'two_stores', 10, '2026-12-07', null, false, 22);
select is(pg_temp.merr(21, 22), 'ok', 'two stores with a request between them merge');
select is((select status || ':' || answer from public.timesheet_requests where detachment_id = pg_temp.u(22)), 'answered:merged', 'it is closed');

-- (g) catches: an empty post, an added guard or a compare row on both sides stops the merge
insert into public.timesheet_empty_posts (detachment_id, work_date, shift, posts, reason, saved_by)
values (pg_temp.u(23), '2026-12-05', 'DS', 1, 'no_reliever', pg_temp.u(900)), (pg_temp.u(24), '2026-12-05', 'DS', 2, 'store_closed', pg_temp.u(900));
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(23), pg_temp.u(111), '2026-12-01', '2026-12-04', pg_temp.u(900)), (pg_temp.u(24), pg_temp.u(111), '2026-12-01', '2026-12-02', pg_temp.u(900));
insert into public.timesheet_compare_stores (detachment_id, set_by) values (pg_temp.u(23), pg_temp.u(900)), (pg_temp.u(24), pg_temp.u(901));
select is(pg_temp.merr(23, 24), 'ok', 'clashing empty posts, added guards and compare rows do not stop a merge');
select is((select (select posts::text from public.timesheet_empty_posts where detachment_id = pg_temp.u(24)) || '|'
                  || (select to_date::text from public.timesheet_guards where detachment_id = pg_temp.u(24)) || '|'
                  || (select set_by::text from public.timesheet_compare_stores where detachment_id = pg_temp.u(24))),
          '2|2026-12-02|' || pg_temp.u(901)::text, 'the kept store''s rows stand');
select is((select count(*)::int from public.timesheet_log where action = 'merge_dropped' and old ->> 'detachment_id' = pg_temp.u(23)::text), 3, 'the three losing rows are in the history');

-- ===== 4. the two internal steps every write leans on ============================================================================================================
-- close_orphans. catches: a request no day waits for blocks the check forever; a request stays with somebody who has nothing in it
select pg_temp.day(25, 12, '2026-12-08', 'worked', 12.5, '{over_order}', 902);
select pg_temp.req(25, 'over_order', null, '2026-12-08', 'DS', true, null, 900);
select pg_temp.req(25, 'over_order', null, '2026-12-09', 'DS', true, null, 900);
select pg_temp.req(25, 'over_order', null, '2026-12-10', 'DS', false, null, 900);
select pg_temp.req(25, 'repeat_fill', 12, null, null, true, null, 900);
select lives_ok($$select public.timesheet__close_orphans(pg_temp.u(25), '2026-12-01')$$, 'close_orphans runs');
select is((select string_agg(coalesce(work_date::text, kind) || ' ' || status || ' ' || coalesce(answer, '-') || ' ' || right(asked_by::text, 3), ',' order by work_date nulls last)
             from public.timesheet_requests where detachment_id = pg_temp.u(25)),
          '2026-12-08 open - 902,2026-12-09 answered gone 900,2026-12-10 open - 900,repeat_fill answered gone 900',
          'waiting days keep it open and pass it on; none left closes it; "Extra duty" is left alone');

-- put_back. catches: taking a change back throws away the value that was saved or checked before
create temp table pb as select pg_temp.day(26, 13, '2026-12-08', 'worked', 11, '{}', 900, 950) as id;
insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, old, new)
select pg_temp.u(900), 'save', d.detachment_id, '2026-12-01', d.batch_id, d.guard_id, d.work_date, null, to_jsonb(d) from public.timesheet_days d join pb using (id);
create temp table pb_old as select to_jsonb(d) as j from public.timesheet_days d join pb using (id);
update public.timesheet_days set hours = 12.5, needs = '{over_order}', saved_by = pg_temp.u(902), batch_id = pg_temp.u(951), seen = '{"record": 1}', version = 2 where id = (select id from pb);
insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, old, new)
select pg_temp.u(902), 'save', d.detachment_id, '2026-12-01', d.batch_id, d.guard_id, d.work_date, (select j from pb_old), to_jsonb(d) from public.timesheet_days d join pb using (id);
select lives_ok($$select public.timesheet__put_back((select id from pb))$$, 'put_back runs on a changed day');
select is((select hours::text || '|' || cardinality(needs) || '|' || right(saved_by::text, 3) || '|' || right(batch_id::text, 3) || '|' || (seen -> 'record' = 'null'::jsonb)::text || '|' || version
             from public.timesheet_days where id = (select id from pb)), '11.00|0|900|950|true|3', 'the earlier row is back as it was; only the version moves up');
select lives_ok($$select public.timesheet__put_back((select id from pb))$$, 'put_back runs again on the restored day');
select is((select count(*)::int from public.timesheet_days where id = (select id from pb)), 0, 'a day with nothing before it is removed');

-- ===== 5. a placeholder with timesheet rows is a person =========================================================================================================
-- catches: a guard typed on the DMC by name is handed somebody else's saved hours (the inventory pairs must be real foreign keys)
set local session_replication_role = replica;
insert into public.employees (id, employee_type, full_name, detachment_id, status, is_placeholder, placeholder_open_key, placeholder_name_key)
values (pg_temp.u(130), 'guard', 'TS Typed Name', pg_temp.u(27), 'on_duty', true, 'ts typed name', 'ts typed name');
set local session_replication_role = origin;
select pg_temp.day(27, 30, '2026-12-01', 'worked');
select isnt((select guard_id from public.dmc_claim_free_text_placeholder(pg_temp.u(27), 'TS Typed Name', '2026-12-01', '2026-12-15', pg_temp.u(900),
               array['timesheet_days.guard_id', 'timesheet_guards.guard_id', 'timesheet_requests.guard_id'])), pg_temp.u(130),
            'a placeholder whose only row is a timesheet day is not reused');

select * from finish();
rollback;
