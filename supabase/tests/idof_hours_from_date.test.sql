-- idof_hours_from_date (#782, migration 20270415100300): an IDOF hours change counts from a date. change_idof_hours_from ends the line the day
-- before and continues it as a copy; undo_idof_hours_change reverses it; save_idof_entry_if_unchanged refuses an edit form's save over such a
-- split. All service_role only. Synthetic fixtures only (.invalid addresses, fixed UUIDs, fixed dates in 2030: nothing here depends on today).
begin;
create extension if not exists pgtap with schema extensions;
select plan(57);

insert into auth.users (id, email, aud, role) values
  ('d8d8d8d8-0000-4000-8000-0000000000a1', 'pgtap-ih-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d8d8d8d8-0000-4000-8000-0000000000a3', 'pgtap-ih-plain@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'd8d8d8d8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'd8d8d8d8-0000-4000-8000-0000000000a3';
insert into public.clients (id, name) values ('d8d8d8d8-0000-4000-8000-0000000000c1', 'pgTAP IdofHours Client');
insert into public.detachments (id, name, area, city, client_id, start_date, status)
  select ('d8d8d8d8-0000-4000-8000-00000000000' || n)::uuid, 'pgTAP IH ' || n, 'NCR', 'Pgtap City', 'd8d8d8d8-0000-4000-8000-0000000000c1', '2025-01-01', 'operational'
    from generate_series(1, 4) n;
insert into public.idof_import_runs (id) values ('d8d8d8d8-0000-4000-8000-0000000000e1');

-- Store 1: one open line with its whole paper trail, written as the admin so accounting_informed_by is stamped.
select set_config('request.jwt.claims', '{"sub":"d8d8d8d8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into public.idof_entries (id, detachment_id, post_assignment, request_type, shift, post_type, request_date, start_date, hours_per_day,
    idof_number, idof_type, remarks, attachment_url, photo_urls, flag_missing_data_reason, created_at, created_by,
    reported_by, reported_date, received_by, received_date, accounting_informed_at, accounting_confirmed_at, accounting_confirmed_by_name,
    import_source, import_row_ref, import_run_id,
    mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count,
    mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count, sun_ns_count)
  values ('d8d8d8d8-0000-4000-8000-000000000101', 'd8d8d8d8-0000-4000-8000-000000000001', 'Gate', 'increase', 'day', 'permanent', '2029-12-10', '2030-01-01', 12,
    'IH-1', 'email', 'pgTAP paper trail', 'pgtap/attachment', array['pgtap/photo-1', 'pgtap/photo-2'], 'pgTAP flag', '2029-12-15 08:00:00.123456+00', 'd8d8d8d8-0000-4000-8000-0000000000a1',
    'pgTAP Reporter', '2029-12-11', 'pgTAP Receiver', '2029-12-12', '2029-12-13', '2029-12-14', 'pgTAP Accountant',
    'idof_sheet', 'pgtap-ih-row-1', 'd8d8d8d8-0000-4000-8000-0000000000e1',
    2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1);
select set_config('request.jwt.claims', '', true);

-- Stores 2 to 4: day-shift lines (plus one night-shift decrease), one guard every weekday.
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, end_date,
    mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count)
  select ('d8d8d8d8-0000-4000-8000-000000000' || v.n)::uuid, ('d8d8d8d8-0000-4000-8000-00000000000' || v.store)::uuid, v.rt, 'day', v.pt, v.s::date, v.e::date, 1, 1, 1, 1, 1, 1, 1
    from (values (201, 2, 'increase', 'permanent', '2030-02-01', '2030-04-30'),
                 (202, 2, 'increase', 'permanent', '2030-02-01', null),
                 (203, 2, 'increase', 'temporary', '2030-02-01', '2030-04-30'),
                 (204, 2, 'increase', 'permanent', '2030-04-01', null),
                 (301, 3, 'increase', 'permanent', '2030-01-01', null),
                 (302, 3, 'decrease', 'temporary', '2030-01-10', '2030-01-31'),
                 (401, 4, 'increase', 'temporary', '2030-01-01', '2030-06-30')) as v (n, store, rt, pt, s, e);
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date,
    mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count, sun_ns_count)
  values ('d8d8d8d8-0000-4000-8000-000000000303', 'd8d8d8d8-0000-4000-8000-000000000003', 'decrease', 'night', 'permanent', '2030-01-01', 1, 1, 1, 1, 1, 1, 1);
update public.idof_entries set synthetic_end_date = true, auto_close_when_ended = false,
    auto_close_answered_by = 'd8d8d8d8-0000-4000-8000-0000000000a1', auto_close_answered_at = '2029-12-20 01:02:03.456789+00'
  where id = 'd8d8d8d8-0000-4000-8000-000000000401';
insert into public.augmentation_reports (id, submitted_by, detachment_id, report_date, shift, reason, report_kind, guards_count, end_date) values
  ('d8d8d8d8-0000-4000-8000-0000000000d1', 'd8d8d8d8-0000-4000-8000-0000000000a1', 'd8d8d8d8-0000-4000-8000-000000000002', '2030-02-01', 'day',
   'pgTAP augmentation', 'augmentation', 1, '2030-04-30');
update public.idof_entries set augmentation_report_id = 'd8d8d8d8-0000-4000-8000-0000000000d1' where id = 'd8d8d8d8-0000-4000-8000-000000000203';
update public.idof_entries set post_assignment = 'Lobby' where id = 'd8d8d8d8-0000-4000-8000-000000000202';

create temp table ih_res (k text primary key, j jsonb);
create temp table ih_orig as select e.id, to_jsonb(e) - 'updated_at' as j from public.idof_entries e where e.detachment_id::text like 'd8d8d8d8-%';
-- the lines as the screen shows them
create function pg_temp.shown(variadic p_ids int[]) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object('id', e.id, 'hours', e.hours_per_day, 'start_date', e.start_date, 'end_date', e.end_date))
    from public.idof_entries e where e.id in (select ('d8d8d8d8-0000-4000-8000-000000000' || n)::uuid from unnest(p_ids) n) $$;
-- the changed lines of a result, as the app hands them back to undo
create function pg_temp.changed(p_k text) returns jsonb language sql as $$
  select jsonb_agg(l - 'changed') from ih_res r, jsonb_array_elements(r.j -> 'lines') l where r.k = p_k and (l ->> 'changed')::boolean $$;
create function pg_temp.undo(p_store int, p_k text) returns text language sql as $$
  select public.undo_idof_hours_change(('d8d8d8d8-0000-4000-8000-00000000000' || p_store)::uuid, pg_temp.changed(p_k),
    (select (j ->> 'changed_at')::timestamptz from ih_res where k = p_k)) ->> 'outcome' $$;
-- the store's guards and man-hours on every date
create function pg_temp.ledger(p_store uuid) returns table (d date, guards bigint, hours numeric) language sql as $$
  select g::date, coalesce(sum(x.n), 0)::bigint, coalesce(sum(x.n * x.hours_per_day), 0)
    from generate_series(timestamp '2029-12-01', timestamp '2030-05-31', interval '1 day') g
    left join lateral (
      select e.hours_per_day, case e.request_type when 'increase' then 1 else -1 end
               * ((to_jsonb(e) ->> (lower(to_char(g, 'Dy')) || '_ds_count'))::int + (to_jsonb(e) ->> (lower(to_char(g, 'Dy')) || '_ns_count'))::int) as n
        from public.idof_entries e
       where e.detachment_id = p_store and g::date >= e.start_date and (e.end_date is null or g::date <= e.end_date)) x on true
   group by 1 $$;
create temp table ih_ledger as select * from pg_temp.ledger('d8d8d8d8-0000-4000-8000-000000000001');
grant all on ih_res, ih_orig, ih_ledger to service_role;
grant execute on function pg_temp.shown(int[]), pg_temp.changed(text), pg_temp.undo(int, text), pg_temp.ledger(uuid) to service_role;

-- ===== EXECUTE: service_role only =====
select ok(has_function_privilege('service_role', 'public.change_idof_hours_from(uuid,jsonb,date,numeric,numeric,uuid)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.undo_idof_hours_change(uuid,jsonb,timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.change_idof_hours_from(uuid,jsonb,date,numeric,numeric,uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.undo_idof_hours_change(uuid,jsonb,timestamptz)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.change_idof_hours_from(uuid,jsonb,date,numeric,numeric,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.undo_idof_hours_change(uuid,jsonb,timestamptz)', 'EXECUTE'), 'EXECUTE: service_role yes, authenticated/anon no, on both');
select ok(has_function_privilege('service_role', to_regprocedure('public.idof_hours_hit_decrease(public.idof_entries,date,date)'), 'EXECUTE')
  and not has_function_privilege('authenticated', to_regprocedure('public.idof_hours_hit_decrease(public.idof_entries,date,date)'), 'EXECUTE')
  and not has_function_privilege('anon', to_regprocedure('public.idof_hours_hit_decrease(public.idof_entries,date,date)'), 'EXECUTE'),
  'EXECUTE on the shared decrease check: service_role yes, authenticated/anon no');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d8d8d8d8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.change_idof_hours_from(gen_random_uuid(), '[]'::jsonb, '2030-01-01', null, 10, gen_random_uuid()) $$, '42501', null, 'an ACTIVE ADMIN session cannot call change_idof_hours_from');
select throws_ok($$ select public.undo_idof_hours_change(gen_random_uuid(), '[]'::jsonb, now()) $$, '42501', null, 'an ACTIVE ADMIN session cannot call undo_idof_hours_change');
select set_config('request.jwt.claims', '{"sub":"d8d8d8d8-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$ select public.change_idof_hours_from(gen_random_uuid(), '[]'::jsonb, '2030-01-01', null, 10, gen_random_uuid()) $$, '42501', null, 'an ordinary user cannot call change_idof_hours_from');
select throws_ok($$ select public.undo_idof_hours_change(gen_random_uuid(), '[]'::jsonb, now()) $$, '42501', null, 'an ordinary user cannot call undo_idof_hours_change');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select public.change_idof_hours_from(gen_random_uuid(), '[]'::jsonb, '2030-01-01', null, 10, gen_random_uuid()) $$, '42501', null, 'anon cannot call change_idof_hours_from');
select throws_ok($$ select public.undo_idof_hours_change(gen_random_uuid(), '[]'::jsonb, now()) $$, '42501', null, 'anon cannot call undo_idof_hours_change');
reset role;

-- ===== a later date: the line is split =====
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into ih_res select 'split', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000001', pg_temp.shown(101), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
select results_eq($$ select r.j ->> 'outcome', l ->> 'id', (l ->> 'old_hours')::numeric, (l ->> 'changed')::boolean, l ->> 'new_id' is not null from ih_res r, jsonb_array_elements(r.j -> 'lines') l where r.k = 'split' $$,
  $$ values ('changed'::text, 'd8d8d8d8-0000-4000-8000-000000000101'::text, 12::numeric, true, true) $$, 'service_role splits the line and reports it');
select results_eq($$ select start_date, end_date, hours_per_day from public.idof_entries where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' order by start_date $$,
  $$ values ('2030-01-01'::date, '2030-02-28'::date, 12::numeric), ('2030-03-01'::date, null::date, 10::numeric) $$, 'the old line ends the day before the date with its old hours; the copy starts on it with the new hours');
select is((select count(*) from public.idof_entries where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' and updated_at = (select (j ->> 'changed_at')::timestamptz from ih_res where k = 'split')), 2::bigint,
  'changed_at, as text, is exactly the updated_at of both rows');
select is_empty($$ select d, guards from ih_ledger except select d, guards from pg_temp.ledger('d8d8d8d8-0000-4000-8000-000000000001') $$, 'the store has the same guard count on every date as before');
select is_empty($$ select * from pg_temp.ledger('d8d8d8d8-0000-4000-8000-000000000001') where hours <> case when d < '2030-01-01' then 0 when d < '2030-03-01' then 36 else 30 end $$,
  'man-hours: unchanged before the date, the new hours from it');
select is((select to_jsonb(e) - array['id','start_date','hours_per_day','updated_at','import_row_ref','import_run_id'] from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' and e.start_date = '2030-03-01'),
  (select j - array['id','start_date','hours_per_day','import_row_ref','import_run_id'] from ih_orig where id = 'd8d8d8d8-0000-4000-8000-000000000101'), 'the copy carries every other column of the line');
select results_eq($$ select import_row_ref, import_run_id, created_at, accounting_informed_by from public.idof_entries where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' and start_date = '2030-03-01' $$,
  $$ values (null::text, null::uuid, '2029-12-15 08:00:00.123456+00'::timestamptz, 'd8d8d8d8-0000-4000-8000-0000000000a1'::uuid) $$, 'the copy keeps created_at and who informed Accounting, and drops the import row reference');
select is((select to_jsonb(e) - array['end_date','updated_at'] from public.idof_entries e where e.id = 'd8d8d8d8-0000-4000-8000-000000000101'),
  (select j - 'end_date' from ih_orig where id = 'd8d8d8d8-0000-4000-8000-000000000101'), 'the old line differs only in its end date');

-- ===== undo is refused after a later edit of either line =====
create temp table ih_mid as select e.id, to_jsonb(e) as j from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001';
grant all on ih_mid to service_role;
reset role;
-- now() is fixed inside this transaction, so a "later" edit is written with the touch trigger off.
alter table public.idof_entries disable trigger idof_entries_touch_updated_at_trg;
update public.idof_entries set updated_at = updated_at + interval '1 second' where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' and start_date = '2030-03-01';
select is(pg_temp.undo(1, 'split'), 'stale', 'undo after a later edit of the copy -> stale');
update public.idof_entries set updated_at = updated_at - interval '1 second' where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' and start_date = '2030-03-01';
update public.idof_entries set updated_at = updated_at + interval '1 second' where id = 'd8d8d8d8-0000-4000-8000-000000000101';
select is(pg_temp.undo(1, 'split'), 'stale', 'undo after a later edit of the old line -> stale');
update public.idof_entries set updated_at = updated_at - interval '1 second' where id = 'd8d8d8d8-0000-4000-8000-000000000101';
alter table public.idof_entries enable trigger idof_entries_touch_updated_at_trg;
select results_eq($$ select id, to_jsonb(e) from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' order by id $$,
  $$ select id, j from ih_mid order by id $$, 'the refused undos wrote nothing');
set local role service_role;
select is(pg_temp.undo(1, 'split'), 'undone', 'undo of the untouched split');
select results_eq($$ select id, to_jsonb(e) - 'updated_at' from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001' $$,
  $$ select id, j from ih_orig where id = 'd8d8d8d8-0000-4000-8000-000000000101' $$, 'undo leaves the one original line, equal in every column but updated_at');

-- ===== the auto-close answer and the synthetic end mark belong to the end of the line =====
insert into ih_res select 'answer', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000004', pg_temp.shown(401), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
select results_eq($$ select end_date, synthetic_end_date, auto_close_when_ended, auto_close_answered_by, auto_close_answered_at from public.idof_entries where detachment_id = 'd8d8d8d8-0000-4000-8000-000000000004' order by start_date $$,
  $$ values ('2030-02-28'::date, false, null::boolean, null::uuid, null::timestamptz),
            ('2030-06-30'::date, true, false, 'd8d8d8d8-0000-4000-8000-0000000000a1'::uuid, '2029-12-20 01:02:03.456789+00'::timestamptz) $$, 'answer and synthetic mark move to the copy');
select is(pg_temp.undo(4, 'answer'), 'undone', 'undo of that split');
select results_eq($$ select id, to_jsonb(e) - 'updated_at' from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000004' $$,
  $$ select id, j from ih_orig where id = 'd8d8d8d8-0000-4000-8000-000000000401' $$, 'undo gives the answer and the mark back');

-- ===== where the date falls (line 201: 2030-02-01 to 2030-04-30, 12 h) =====
insert into ih_res select 'early', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-01-15', null, 11, 'd8d8d8d8-0000-4000-8000-0000000000a1');
select results_eq($$ select l ->> 'new_id', (l ->> 'changed')::boolean, e.start_date, e.end_date, e.hours_per_day from ih_res r, jsonb_array_elements(r.j -> 'lines') l, public.idof_entries e where r.k = 'early' and e.id = (l ->> 'id')::uuid $$,
  $$ values (null::text, true, '2030-02-01'::date, '2030-04-30'::date, 11::numeric) $$, 'a date before the start changes the whole line');
select is(pg_temp.undo(2, 'early'), 'undone', 'undo of a whole-line change');
select is((select to_jsonb(e) - 'updated_at' from public.idof_entries e where e.id = 'd8d8d8d8-0000-4000-8000-000000000201'),
  (select j from ih_orig where id = 'd8d8d8d8-0000-4000-8000-000000000201'), 'it gets only its hours back');
insert into ih_res select 'onstart', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-02-01', 9, 11, 'd8d8d8d8-0000-4000-8000-0000000000a1');
select results_eq($$ select l ->> 'new_id', e.start_date, e.hours_per_day from ih_res r, jsonb_array_elements(r.j -> 'lines') l, public.idof_entries e where r.k = 'onstart' and e.id = (l ->> 'id')::uuid $$,
  $$ values (null::text, '2030-02-01'::date, 11::numeric) $$, 'a date on the start changes the whole line; "hours before" does not apply');
do $$ begin perform pg_temp.undo(2, 'onstart'); end $$;
insert into ih_res select 'onend', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-04-30', 10, 11, 'd8d8d8d8-0000-4000-8000-0000000000a1');
select results_eq($$ select start_date, end_date, hours_per_day from public.idof_entries where id = 'd8d8d8d8-0000-4000-8000-000000000201'
    or id = (select (j -> 'lines' -> 0 ->> 'new_id')::uuid from ih_res where k = 'onend') order by start_date $$,
  $$ values ('2030-02-01'::date, '2030-04-29'::date, 10::numeric), ('2030-04-30'::date, '2030-04-30'::date, 11::numeric) $$, 'a date on the end date splits off one day; "hours before" goes on the old line');
do $$ begin perform pg_temp.undo(2, 'onend'); end $$;

-- ===== refusals write nothing (ctid: not even an unchanged rewrite) =====
create temp table ih_s2 as select e.id, e.ctid::text as c, to_jsonb(e) as j from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002';
grant all on ih_s2 to service_role;
select results_eq($$ select l ->> 'new_id', (l ->> 'changed')::boolean from jsonb_array_elements(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-03-01', null, 12, 'd8d8d8d8-0000-4000-8000-0000000000a1') -> 'lines') l $$,
  $$ values (null::text, false) $$, 'nothing to change: reported unchanged');
select results_eq($$ select r ->> 'outcome', r ->> 'line_id' from public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002',
    pg_temp.shown(201) || '[{"id":"d8d8d8d8-0000-4000-8000-000000000202","hours":11,"start_date":"2030-02-01","end_date":null}]'::jsonb, '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') r $$,
  $$ values ('stale'::text, 'd8d8d8d8-0000-4000-8000-000000000202'::text) $$, 'the second line is stale, so the good first line is not written either');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000001', pg_temp.shown(201), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'not_found', 'a line of another store -> not_found');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(203), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'report_owned', 'a line owned by an augmentation report -> report_owned');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-05-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'after_end', 'a date after the end date -> after_end');
select results_eq($$ select public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201), '2030-03-01', v.before, v.after, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome'
    from (values (null::numeric, 0::numeric), (null, 24.5), (null, null), (25, 10)) as v (before, after) $$,
  $$ values ('invalid_hours'::text), ('invalid_hours'), ('invalid_hours'), ('invalid_hours') $$, 'hours outside 0 < h <= 24, or no new hours -> invalid_hours');
select results_eq($$ select id, ctid::text, to_jsonb(e) from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' order by id $$,
  $$ select id, c, j from ih_s2 order by id $$, 'none of those calls wrote a row');

-- ===== the undo data comes back from the browser: only a line's own copy is ever deleted =====
-- 201 and 202 are split; 204 starts after the date, so it changes as a whole. All of them get the same updated_at.
insert into ih_res select 'pair', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000002', pg_temp.shown(201, 202, 204), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
create temp table ih_pair as select l ->> 'id' as id, l ->> 'new_id' as new_id, (r.j ->> 'changed_at')::timestamptz as at from ih_res r, jsonb_array_elements(r.j -> 'lines') l where r.k = 'pair';
create temp table ih_pair_s2 as select e.id, e.ctid::text as c, to_jsonb(e) as j from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002';
select results_eq($$ select u ->> 'outcome', u ->> 'line_id' from public.undo_idof_hours_change('d8d8d8d8-0000-4000-8000-000000000002',
    (select jsonb_agg(jsonb_build_object('id', a.id, 'new_id', b.new_id, 'old_hours', 12)) from ih_pair a join ih_pair b on b.id <> a.id where a.new_id is not null and b.new_id is not null),
    (select at from ih_pair limit 1)) u $$,
  $$ values ('stale'::text, 'd8d8d8d8-0000-4000-8000-000000000201'::text) $$, 'the two copies named crosswise -> stale');
select is(public.undo_idof_hours_change('d8d8d8d8-0000-4000-8000-000000000002',
    '[{"id":"d8d8d8d8-0000-4000-8000-000000000201","new_id":"d8d8d8d8-0000-4000-8000-000000000204","old_hours":12}]'::jsonb, (select at from ih_pair limit 1)) ->> 'outcome', 'stale',
  'a line that does not start the day after is not a copy -> stale');
select results_eq($$ select public.undo_idof_hours_change('d8d8d8d8-0000-4000-8000-000000000002',
      jsonb_build_array(jsonb_build_object('id', p.id, 'new_id', p.new_id, 'old_hours', v.h)), p.at) ->> 'outcome'
    from ih_pair p cross join (values (null::numeric), (0), (24.5)) as v (h) where p.id = 'd8d8d8d8-0000-4000-8000-000000000201' $$,
  $$ values ('stale'::text), ('stale'), ('stale') $$, 'old hours missing or outside 0 < h <= 24 -> stale');
select results_eq($$ select id, ctid::text, to_jsonb(e) from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' order by id $$,
  $$ select id, c, j from ih_pair_s2 order by id $$, 'none of those undos deleted or wrote a row');
select is(pg_temp.undo(2, 'pair'), 'undone', 'the true pairs are accepted');

-- ===== a decrease line cancels an increase only at the same hours (store 3) =====
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000003', pg_temp.shown(301), '2030-01-15', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'decrease_line',
  'a decrease on the same shift inside the dates that change -> decrease_line');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000003', pg_temp.shown(301), '2030-03-01', 10, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'decrease_line',
  'also when it is only inside the "before" part and that part changes');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000003', pg_temp.shown(302), '2030-01-15', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'decrease_line',
  'a decrease line itself -> decrease_line');
select is(public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000003', pg_temp.shown(301), '2030-03-01', 12, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1') ->> 'outcome', 'changed',
  'allowed: the decrease before the date (hours before stay as today) and the night-shift decrease do not block');
reset role;

-- ===== undo never rewrites a line the change itself refuses: hand-made whole-line undos of a report-owned and a decrease line =====
create temp table ih_hand as select e.id, e.ctid::text as c, to_jsonb(e) as j from public.idof_entries e
  where e.id in ('d8d8d8d8-0000-4000-8000-000000000203', 'd8d8d8d8-0000-4000-8000-000000000302');
grant all on ih_hand to service_role;
set local role service_role;
select results_eq($$ select public.undo_idof_hours_change(e.detachment_id, jsonb_build_array(jsonb_build_object('id', e.id, 'new_id', null, 'old_hours', 9)), e.updated_at) ->> 'outcome'
    from public.idof_entries e where e.id in (select id from ih_hand) $$,
  $$ values ('stale'::text), ('stale') $$, 'a hand-made undo naming a report-owned or a decrease line -> stale');
select results_eq($$ select id, ctid::text, to_jsonb(e) from public.idof_entries e where e.id in (select id from ih_hand) order by id $$,
  $$ select id, c, j from ih_hand order by id $$, 'neither line was written');
reset role;

-- ===== a decrease added after the change: undo refuses (store 5 split, store 6 changed as a whole line) =====
insert into public.detachments (id, name, area, city, client_id, start_date, status)
  select ('d8d8d8d8-0000-4000-8000-00000000000' || n)::uuid, 'pgTAP IH ' || n, 'NCR', 'Pgtap City', 'd8d8d8d8-0000-4000-8000-0000000000c1', '2025-01-01', 'operational'
    from generate_series(5, 7) n;
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, hours_per_day,
    mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count)
  select ('d8d8d8d8-0000-4000-8000-000000000' || n || '01')::uuid, ('d8d8d8d8-0000-4000-8000-00000000000' || n)::uuid, 'increase', 'day', 'permanent', '2030-01-01', 12,
         1, 1, 1, 1, 1, 1, 1
    from generate_series(5, 7) n;
set local role service_role;
insert into ih_res select 'b3split', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000005', pg_temp.shown(501), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
insert into ih_res select 'b3whole', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000006', pg_temp.shown(601), '2030-01-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
reset role;
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, hours_per_day,
    mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count)
  values ('d8d8d8d8-0000-4000-8000-000000000005', 'decrease', 'day', 'permanent', '2030-03-01', 10, 1, 1, 1, 1, 1, 1, 1),
         ('d8d8d8d8-0000-4000-8000-000000000006', 'decrease', 'day', 'permanent', '2030-01-01', 10, 1, 1, 1, 1, 1, 1, 1);
create temp table ih_b3 as select e.id, e.ctid::text as c, to_jsonb(e) as j from public.idof_entries e
  where e.detachment_id in ('d8d8d8d8-0000-4000-8000-000000000005', 'd8d8d8d8-0000-4000-8000-000000000006');
grant all on ih_b3 to service_role;
set local role service_role;
select results_eq($$ values (pg_temp.undo(5, 'b3split')), (pg_temp.undo(6, 'b3whole')) $$,
  $$ values ('decrease_line'::text), ('decrease_line') $$, 'undo over a decrease added since -> decrease_line, for a split and a whole-line change');
select results_eq($$ select id, ctid::text, to_jsonb(e) from public.idof_entries e
    where e.detachment_id in ('d8d8d8d8-0000-4000-8000-000000000005', 'd8d8d8d8-0000-4000-8000-000000000006') order by id $$,
  $$ select id, c, j from ih_b3 order by id $$, 'those undos wrote nothing');
reset role;

-- ===== the copy joins every import run that holds its line, so reverting the import removes both (store 7) =====
update public.idof_import_runs set created_entry_ids = array['d8d8d8d8-0000-4000-8000-000000000701'::uuid],
    enriched = '{"d8d8d8d8-0000-4000-8000-000000000701": ["remarks"]}'::jsonb
  where id = 'd8d8d8d8-0000-4000-8000-0000000000e1';
create temp table ih_b4 (k text, ids uuid[], enriched jsonb);
grant all on ih_b4 to service_role;
set local role service_role;
insert into ih_res select 'b4', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000007', pg_temp.shown(701), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
insert into ih_b4 select 'split', created_entry_ids, enriched from public.idof_import_runs where id = 'd8d8d8d8-0000-4000-8000-0000000000e1';
do $$ begin perform pg_temp.undo(7, 'b4'); end $$;
insert into ih_b4 select 'undo', created_entry_ids, enriched from public.idof_import_runs where id = 'd8d8d8d8-0000-4000-8000-0000000000e1';
select results_eq($$ select k, ids, enriched from ih_b4 order by k $$,
  $$ select v.k, v.ids, v.enriched from (select (j -> 'lines' -> 0 ->> 'new_id')::uuid as id from ih_res where k = 'b4') n,
       lateral (values
         ('split'::text, array['d8d8d8d8-0000-4000-8000-000000000701'::uuid, n.id],
           jsonb_build_object('d8d8d8d8-0000-4000-8000-000000000701', '["remarks"]'::jsonb, n.id::text, '["remarks"]'::jsonb)),
         ('undo', array['d8d8d8d8-0000-4000-8000-000000000701'::uuid], '{"d8d8d8d8-0000-4000-8000-000000000701": ["remarks"]}'::jsonb)) as v (k, ids, enriched)
     order by v.k $$,
  'after the split the copy is in the run beside its line; after undo only the line is');
reset role;

-- ===== an edit form's save after a split (store 8): compared again under the save's own locks =====
select ok(has_function_privilege('service_role', 'public.save_idof_entry_if_unchanged(uuid,uuid,jsonb,text,uuid,boolean,jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.save_idof_entry_if_unchanged(uuid,uuid,jsonb,text,uuid,boolean,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.save_idof_entry_if_unchanged(uuid,uuid,jsonb,text,uuid,boolean,jsonb)', 'EXECUTE'),
  'EXECUTE on the checked save: service_role yes, authenticated/anon no');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d8d8d8d8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select * from public.save_idof_entry_if_unchanged(gen_random_uuid(), gen_random_uuid(), '{}'::jsonb, null, null, null, '{}'::jsonb) $$, '42501', null, 'an ACTIVE ADMIN session cannot call save_idof_entry_if_unchanged');
reset role;
insert into public.detachments (id, name, area, city, client_id, start_date, status)
  values ('d8d8d8d8-0000-4000-8000-000000000008', 'pgTAP IH 8', 'NCR', 'Pgtap City', 'd8d8d8d8-0000-4000-8000-0000000000c1', '2025-01-01', 'operational');
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, hours_per_day,
    mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count)
  values ('d8d8d8d8-0000-4000-8000-000000000801', 'd8d8d8d8-0000-4000-8000-000000000008', 'increase', 'day', 'permanent', '2030-01-01', 12, 1, 1, 1, 1, 1, 1, 1);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into ih_res select 'b5', public.change_idof_hours_from('d8d8d8d8-0000-4000-8000-000000000008', pg_temp.shown(801), '2030-03-01', null, 10, 'd8d8d8d8-0000-4000-8000-0000000000a1');
create temp table ih_s8 as select e.id, e.ctid::text as c, to_jsonb(e) as j from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000008';
-- the form was opened before the split: open-ended at 12 h
select is((select outcome from public.save_idof_entry_if_unchanged('d8d8d8d8-0000-4000-8000-000000000008', 'd8d8d8d8-0000-4000-8000-000000000801',
    '{"end_date": null, "remarks": "old form"}'::jsonb, null, 'd8d8d8d8-0000-4000-8000-0000000000a1', false,
    '{"hours_per_day": 12, "start_date": "2030-01-01", "end_date": null}'::jsonb)), 'stale', 'after a split the old form is stale');
select results_eq($$ select id, ctid::text, to_jsonb(e) from public.idof_entries e where e.detachment_id = 'd8d8d8d8-0000-4000-8000-000000000008' order by id $$,
  $$ select id, c, j from ih_s8 order by id $$, 'that save wrote nothing');
select is((select outcome from public.save_idof_entry_if_unchanged('d8d8d8d8-0000-4000-8000-000000000008', 'd8d8d8d8-0000-4000-8000-000000000801',
    '{"remarks": "current form"}'::jsonb, null, 'd8d8d8d8-0000-4000-8000-0000000000a1', false,
    '{"hours_per_day": 12, "start_date": "2030-01-01", "end_date": "2030-02-28"}'::jsonb)), 'saved', 'a line unchanged since it was read saves');
select is((select remarks from public.idof_entries where id = 'd8d8d8d8-0000-4000-8000-000000000801'), 'current form', 'and the row is written');
-- a line that is gone and a report-owned line keep save_idof_entry's own answers, whatever was expected
select results_eq($$ select (public.save_idof_entry_if_unchanged('d8d8d8d8-0000-4000-8000-000000000002', v.id, '{}'::jsonb, null, null, null, '{}'::jsonb)).outcome
    from (values (1, 'd8d8d8d8-0000-4000-8000-000000000999'::uuid), (2, 'd8d8d8d8-0000-4000-8000-000000000203'::uuid)) as v (n, id) order by v.n $$,
  $$ values ('not_found'::text), ('report_owned') $$, 'missing line -> not_found, report-owned line -> report_owned');
reset role;

select * from finish();
rollback;
