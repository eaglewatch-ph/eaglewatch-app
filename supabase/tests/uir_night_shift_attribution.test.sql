-- Proof for the night-shift UIR attribution (migration 20261122110200_uir_night_shift_attribution), run by `supabase test db`.
--
-- Rule (owner 2026-11-13), in ONE place, public.v_uir_duty_day: a UIR whose Manila incident time is before 08:00 counts for the PREVIOUS
-- Manila day when the same guard has an NS duty row (live start sound-off OR confirmed DTR attendance, v_uir_guard_attendance) on that
-- previous day; otherwise it counts for its own Manila date. The 2-a-day threshold is untouched.
--
-- Under test:
--   * v_uir_duty_day: NS + 02:00 => previous day; a DS guard at 02:00 => own day (a DS duty row the day before is not enough); NS at
--     09:00 => own day; the 08:00 boundary (07:59 moves back, 08:00 does not; 00:00 moves back); back-to-back NS shifts each take their
--     own early-morning UIRs; a DTR-arm NS row counts as the night duty; deleted_at is exposed and a deleted UIR is no UIR in the shortfall.
--   * v_uir_shortfall_daily: restated with the SAME 11 columns/order/types, still security_invoker, SELECT-only grants, no anon; its
--     uir_count reads the duty day.
--   * uir_stats: its guard_days (days, ge2) agrees with the view on the fixture (the ge2 count is the number of guard-days the view
--     shows with uir_count >= 2) and keeps its search_path / plan_cache_mode pins and grants.
--   * window edge: a night shift on the LAST day of the period (from = to = that day) with two UIRs at 02:00 and 03:00 the next morning still
--     counts as a guard-day at 2 in uir_stats (its input reaches one day past the period for the duty-date count), agreeing with the view.
--   * v_uir_deviations (reads the shortfall view) follows: its 'lacking' rows for a guard are the view's rows under 2.
-- Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

insert into auth.users (id, email, aud, role) values
  ('d7d70000-0000-4000-8000-0000000000a1', 'pgtap-ns-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'd7d70000-0000-4000-8000-0000000000a1';
-- UIRs-required switch (PR C): the fixture's detachments belong to a REQUIRED client with a NULL since (counts from the beginning, like McDonald's), so these
-- historical dates still count. Written with the since trigger off, inside the test transaction.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('d7d70000-0000-4000-8000-000000000c01', 'pgTAP NS fixture client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values ('d7d70000-0000-4000-8000-0000000000d1', 'PGTAP-NS det', 'NCR', 'Manila', 'd7d70000-0000-4000-8000-000000000c01');
insert into public.stores (id, name, area, detachment_id) values ('d7d70000-0000-4000-8000-0000000000e1', 'PGTAP-NS store', 'NCR', 'd7d70000-0000-4000-8000-0000000000d1');
-- n1..n5 = ...01 .. ...05
insert into public.employees (id, employee_type)
select ('d7d70000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard' from generate_series(1, 5) n;
-- ...07 is the window-edge guard (night shift on 04-20, two UIRs the next morning)
insert into public.employees (id, employee_type) values ('d7d70000-0000-4000-8000-000000000007', 'guard');
-- ...08 is the basis-leak guard (night shift on 05-10; two UIRs 05-11 02:00/03:00, submitted AND decided on 05-11)
insert into public.employees (id, employee_type) values ('d7d70000-0000-4000-8000-000000000008', 'guard');
-- ...06 is the Security Assistant in charge of the detachment (for the by_sa tally)
insert into public.employees (id, employee_type) values ('d7d70000-0000-4000-8000-000000000006', 'sa');
insert into public.detachment_supervisors (detachment_id, employee_id, position)
  values ('d7d70000-0000-4000-8000-0000000000d1', 'd7d70000-0000-4000-8000-000000000006', 'Security Assistant');

set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  -- n1: back-to-back night shifts 03-10 and 03-11
  ('d7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-03-10 20:00+08'),
  ('d7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-03-11 20:00+08'),
  -- n2: a DAY-shift guard (03-10 and 03-11 DS)
  ('d7d70000-0000-4000-8000-000000000002', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08'),
  ('d7d70000-0000-4000-8000-000000000002', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-11 09:00+08'),
  -- n4: one night shift 03-10 (the 08:00 boundary)
  ('d7d70000-0000-4000-8000-000000000004', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-03-10 20:00+08'),
  -- n5: one night shift 03-10, its only early-morning UIR is deleted
  ('d7d70000-0000-4000-8000-000000000005', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-03-10 20:00+08'),
  -- n7: one night shift on 04-20 (window edge)
  ('d7d70000-0000-4000-8000-000000000007', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-04-20 20:00+08'),
  -- n8: one night shift on 05-10 (basis leak)
  ('d7d70000-0000-4000-8000-000000000008', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-05-10 20:00+08');
-- n3: the night duty is a confirmed manual DTR row (no sound-off)
insert into public.dtr_entries (guard_id, store_id, detachment_id, work_date, shift, status, hours_worked, hours_rendered, manually_edited_by, manually_edited_at, confirmed_by, confirmed_at) values
  ('d7d70000-0000-4000-8000-000000000003', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-10', 'NS', 'present', 8, 8,
   'd7d70000-0000-4000-8000-0000000000a1', '2026-03-11 06:00+08', 'd7d70000-0000-4000-8000-0000000000a1', '2026-03-11 07:00+08');

insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, incident_date, deleted_at) values
  -- n1: A, B after midnight 03-11 -> 03-10; C 03-12 02:00 -> 03-11; D 03-11 09:00 stays 03-11
  ('d7d70000-0000-4000-8000-0000000001a1', 'd7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 02:00+08', null),
  ('d7d70000-0000-4000-8000-0000000001a2', 'd7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 03:00+08', null),
  ('d7d70000-0000-4000-8000-0000000001a3', 'd7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-12 02:00+08', null),
  ('d7d70000-0000-4000-8000-0000000001a4', 'd7d70000-0000-4000-8000-000000000001', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 09:00+08', null),
  -- n2 (day shift): 03-11 02:00 stays 03-11 (DS the day before is no night shift); 03-10 02:00 stays 03-10
  ('d7d70000-0000-4000-8000-0000000002a1', 'd7d70000-0000-4000-8000-000000000002', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 02:00+08', null),
  ('d7d70000-0000-4000-8000-0000000002a2', 'd7d70000-0000-4000-8000-000000000002', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-10 02:00+08', null),
  -- n3 (DTR-arm NS): 03-11 03:00 -> 03-10
  ('d7d70000-0000-4000-8000-0000000003a1', 'd7d70000-0000-4000-8000-000000000003', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 03:00+08', null),
  -- n4: 00:00 and 07:59 move back; 08:00 sharp stays on 03-11
  ('d7d70000-0000-4000-8000-0000000004a1', 'd7d70000-0000-4000-8000-000000000004', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 00:00+08', null),
  ('d7d70000-0000-4000-8000-0000000004a2', 'd7d70000-0000-4000-8000-000000000004', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 07:59+08', null),
  ('d7d70000-0000-4000-8000-0000000004a3', 'd7d70000-0000-4000-8000-000000000004', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 08:00+08', null),
  -- n5: the early-morning UIR is deleted
  ('d7d70000-0000-4000-8000-0000000005a1', 'd7d70000-0000-4000-8000-000000000005', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-03-11 02:00+08', '2026-03-13 00:00+08'),
  -- n7 (window edge): both UIRs are written the morning AFTER the night shift's date, 04-21 02:00 and 03:00 -> duty day 04-20
  ('d7d70000-0000-4000-8000-0000000007a1', 'd7d70000-0000-4000-8000-000000000007', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-04-21 02:00+08', null),
  ('d7d70000-0000-4000-8000-0000000007a2', 'd7d70000-0000-4000-8000-000000000007', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-04-21 03:00+08', null);
-- n8 (basis leak): incident 05-11 02:00/03:00 -> duty day 05-10, but submitted (created_at) and decided (approved_at) on 05-11, the day AFTER a from = to = 05-10 period
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, incident_date, created_at, approved_at, deleted_at) values
  ('d7d70000-0000-4000-8000-0000000008a1', 'd7d70000-0000-4000-8000-000000000008', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-05-11 02:00+08', '2026-05-11 09:00+08', '2026-05-11 10:00+08', null),
  ('d7d70000-0000-4000-8000-0000000008a2', 'd7d70000-0000-4000-8000-000000000008', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000e1', 'd7d70000-0000-4000-8000-0000000000d1', '2026-05-11 03:00+08', '2026-05-11 09:00+08', '2026-05-11 10:00+08', null);
set local session_replication_role = origin;

-- ---- v_uir_duty_day ----------------------------------------------------------------------------------------------------------------
select results_eq(
  $$select uir_id, duty_date from public.v_uir_duty_day where guard_id = 'd7d70000-0000-4000-8000-000000000001' order by uir_id$$,
  $$values ('d7d70000-0000-4000-8000-0000000001a1'::uuid, '2026-03-10'::date), ('d7d70000-0000-4000-8000-0000000001a2'::uuid, '2026-03-10'::date),
           ('d7d70000-0000-4000-8000-0000000001a3'::uuid, '2026-03-11'::date), ('d7d70000-0000-4000-8000-0000000001a4'::uuid, '2026-03-11'::date)$$,
  'NS guard: 02:00 and 03:00 count for the night before; 02:00 after the second night counts for the 11th; 09:00 stays on its own day');
select results_eq(
  $$select uir_id, duty_date from public.v_uir_duty_day where guard_id = 'd7d70000-0000-4000-8000-000000000002' order by uir_id$$,
  $$values ('d7d70000-0000-4000-8000-0000000002a1'::uuid, '2026-03-11'::date), ('d7d70000-0000-4000-8000-0000000002a2'::uuid, '2026-03-10'::date)$$,
  'DS guard: a 02:00 UIR stays on its own day (no NS duty the day before)');
select is((select duty_date from public.v_uir_duty_day where uir_id = 'd7d70000-0000-4000-8000-0000000003a1'), '2026-03-10'::date,
  'a DTR-arm NS row (no sound-off) is the night duty: 03:00 counts for the night before');
select results_eq(
  $$select uir_id, duty_date from public.v_uir_duty_day where guard_id = 'd7d70000-0000-4000-8000-000000000004' order by uir_id$$,
  $$values ('d7d70000-0000-4000-8000-0000000004a1'::uuid, '2026-03-10'::date), ('d7d70000-0000-4000-8000-0000000004a2'::uuid, '2026-03-10'::date),
           ('d7d70000-0000-4000-8000-0000000004a3'::uuid, '2026-03-11'::date)$$,
  'boundary: 00:00 and 07:59 move back, 08:00 sharp stays on its own day');
select ok((select deleted_at is not null from public.v_uir_duty_day where uir_id = 'd7d70000-0000-4000-8000-0000000005a1'), 'deleted_at is exposed for deleted UIRs');
select is((select count(*)::int from public.v_uir_duty_day where uir_id in (select id from public.guard_uirs where guard_id::text like 'd7d70000-0000-4000-8000-0000000000%')), 15,
  'one duty-day row per UIR (no fan-out)');

-- ---- v_uir_shortfall_daily: contract ---------------------------------------------------------------------------------------------------
select is((select array_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) order by a.attnum) from pg_attribute a
            where a.attrelid = 'public.v_uir_shortfall_daily'::regclass and a.attnum > 0 and not a.attisdropped),
  array['guard_id:uuid', 'full_name:text', 'guard_code:text', 'detachment_id:uuid', 'detachment_name:text', 'store_id:uuid', 'store_name:text',
        'report_date:date', 'uir_count:integer', 'shift:text', 'client_id:uuid'],
  'v_uir_shortfall_daily keeps its 11 columns, order and types');
select ok((select reloptions @> array['security_invoker=true'] from pg_class where oid = 'public.v_uir_shortfall_daily'::regclass), 'v_uir_shortfall_daily is security_invoker');
select ok((select reloptions @> array['security_invoker=true'] from pg_class where oid = 'public.v_uir_duty_day'::regclass), 'v_uir_duty_day is security_invoker');
select ok(has_table_privilege('authenticated', 'public.v_uir_duty_day', 'select') and has_table_privilege('service_role', 'public.v_uir_duty_day', 'select'), 'v_uir_duty_day: SELECT for authenticated and service_role');
select ok(not has_table_privilege('anon', 'public.v_uir_duty_day', 'select') and not has_table_privilege('anon', 'public.v_uir_shortfall_daily', 'select'), 'anon holds nothing on either view');
select ok(not has_table_privilege('authenticated', 'public.v_uir_duty_day', 'insert, update, delete')
      and not has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'insert, update, delete'), 'session roles hold SELECT and nothing else on either view');
select ok(has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'select') and has_table_privilege('service_role', 'public.v_uir_shortfall_daily', 'select'), 'v_uir_shortfall_daily: SELECT kept for authenticated and service_role');

-- ---- v_uir_shortfall_daily: counts by duty day ----------------------------------------------------------------------------------------
select results_eq(
  $$select report_date, uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000001' order by report_date$$,
  $$values ('2026-03-10'::date, 2), ('2026-03-11'::date, 2)$$,
  'back-to-back NS: the 10th has A and B (after midnight), the 11th has C (after midnight) and D (09:00)');
select results_eq(
  $$select report_date, uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000002' order by report_date$$,
  $$values ('2026-03-10'::date, 1), ('2026-03-11'::date, 1)$$,
  'DS guard: each UIR stays on its own day');
select results_eq(
  $$select report_date, uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000003'$$,
  $$values ('2026-03-10'::date, 1)$$, 'DTR-arm NS: the 03:00 UIR counts on the 10th');
select results_eq(
  $$select report_date, uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000004'$$,
  $$values ('2026-03-10'::date, 2)$$, 'boundary guard: 00:00 and 07:59 count on the night (08:00 belongs to the 11th, which has no duty row)');
select results_eq(
  $$select report_date, uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000005'$$,
  $$values ('2026-03-10'::date, 0)$$, 'a deleted UIR is ignored: the night shows 0');
select is((select count(*)::int from public.v_uir_shortfall_daily where guard_id::text like 'd7d70000-0000-4000-8000-0000000000%'), 2 + 2 + 1 + 1 + 1 + 1 + 1,
  'the view still has one row per duty row (back-to-back NS 2, DS 2, DTR 1, boundary 1, deleted 1, window-edge 1, basis-leak 1)');

-- the old behaviour would have scored n1's 10th as 0 and the 11th as 3; make that visible as the teeth of this proof
select isnt((select uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000001' and report_date = '2026-03-10'), 0,
  'n1 on the 10th is no longer 0 (it was 0 under the incident-date rule)');
select isnt((select uir_count from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000001' and report_date = '2026-03-11'), 3,
  'n1 on the 11th is no longer 3 (it was 3 under the incident-date rule)');

-- ---- v_uir_deviations follows ---------------------------------------------------------------------------------------------------------
select results_eq(
  $$select deviation_date, uir_count from public.v_uir_deviations where kind = 'lacking' and guard_id = 'd7d70000-0000-4000-8000-000000000002' order by deviation_date$$,
  $$values ('2026-03-10'::date, 1), ('2026-03-11'::date, 1)$$, 'v_uir_deviations lacking rows follow the shortfall view (DS guard: two days with 1 of 2)');
select is((select count(*)::int from public.v_uir_deviations where kind = 'lacking' and guard_id = 'd7d70000-0000-4000-8000-000000000001'), 0,
  'v_uir_deviations: back-to-back NS guard has two compliant days, so no lacking row');

-- ---- uir_stats: guard_days agrees with the view --------------------------------------------------------------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"d7d70000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-03-01', 'to', '2026-03-31', 'guard', 'd7d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-03-01', 'to', '2026-03-31', 'guard', 'd7d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('2', '2')$$,
  'uir_stats guard_days for the back-to-back NS guard: 2 guard-days, both at 2 or more (the old rule gave ge2 = 1)');
select results_eq(
  $$select ((public.uir_stats(jsonb_build_object('from', '2026-03-01', 'to', '2026-03-31', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2')::int$$,
  $$select count(*)::int from (select guard_id, report_date from public.v_uir_shortfall_daily
                                where report_date between '2026-03-01' and '2026-03-31' group by guard_id, report_date having max(uir_count) >= 2) t$$,
  'uir_stats guard_days.ge2 equals the number of guard-days the shortfall view shows at 2 or more');
select results_eq(
  $$select ((public.uir_stats(jsonb_build_object('from', '2026-03-01', 'to', '2026-03-31', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days')::int$$,
  $$select count(*)::int from (select guard_id, report_date from public.v_uir_shortfall_daily where report_date between '2026-03-01' and '2026-03-31' group by 1, 2) t$$,
  'uir_stats guard_days.days equals the number of guard-days in the view');
select results_eq(
  $$select (s->>'guard_days')::int, (s->>'guard_days_ge2')::int
      from jsonb_array_elements(public.uir_stats(jsonb_build_object('from', '2026-03-01', 'to', '2026-03-31', 'sa', 'd7d70000-0000-4000-8000-000000000006', 'keys', jsonb_build_array('by_sa')))->'by_sa') s$$,
  $$values (7, 3)$$,
  'uir_stats per-SA tally (gd_sa_counts): 7 guard-days at the SA''s detachment, 3 of them at 2 or more (n1 twice, n4 once; the old rule gave 1)');

-- window edge: from = to = the night shift's date; the UIRs sit on the NEXT calendar day, outside the period by incident date
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-04-20', 'to', '2026-04-20', 'guard', 'd7d70000-0000-4000-8000-000000000007', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-04-20', 'to', '2026-04-20', 'guard', 'd7d70000-0000-4000-8000-000000000007', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$,
  'window edge: NS on the last day, UIRs at 02:00 and 03:00 the next morning -> one guard-day at 2 or more (it was 0 before the duty-date bounds)');
select results_eq(
  $$select ((public.uir_stats(jsonb_build_object('from', '2026-04-20', 'to', '2026-04-20', 'guard', 'd7d70000-0000-4000-8000-000000000007', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2')::int$$,
  $$select count(*)::int from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000007' and report_date = '2026-04-20' and uir_count >= 2$$,
  'window edge: uir_stats guard_days.ge2 agrees with v_uir_shortfall_daily');

-- window edge on the other bases: the next-day arm is incident-basis only. UIRs submitted / decided the day AFTER the period are not
-- in that period's submitted / decided cohort, so they must not make the guard-day compliant.
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'submitted', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'submitted', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '0')$$,
  'basis submitted, from = to = D: UIRs submitted on D+1 are not counted (guard-day stays at 0 of 2)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'decided', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'decided', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '0')$$,
  'basis decided, from = to = D: UIRs decided on D+1 are not counted (guard-day stays at 0 of 2)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'incident', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-10', 'basis', 'incident', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$,
  'basis incident, from = to = D: the same UIRs still count through the next-day arm (window edge kept)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-05-10', 'to', '2026-05-11', 'basis', 'submitted', 'guard', 'd7d70000-0000-4000-8000-000000000008', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1')$$,
  'basis submitted over D..D+1: the same UIRs, now inside the period, count (the zero above is the basis cut, not missing data)');

reset role;
-- ---- uir_stats: pins and grants carried ------------------------------------------------------------------------------------------------
select ok((select proconfig @> array['search_path=public', 'plan_cache_mode=force_custom_plan'] and not prosecdef and provolatile = 's'
            from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure), 'uir_stats keeps search_path=public and plan_cache_mode=force_custom_plan, INVOKER, STABLE');
select ok(has_function_privilege('authenticated', 'public.uir_stats(jsonb)', 'execute') and has_function_privilege('service_role', 'public.uir_stats(jsonb)', 'execute')
      and not has_function_privilege('anon', 'public.uir_stats(jsonb)', 'execute'), 'uir_stats: EXECUTE for authenticated and service_role, not anon');
select ok(position('v_uir_duty_day' in (select prosrc from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure)) > 0, 'uir_stats reads v_uir_duty_day');
select is((select count(*)::int from regexp_matches((select prosrc from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure), 'v_uir_duty_day', 'g')), 4,
  'uir_stats mentions v_uir_duty_day only in the edited CTE (its comment and the three joins, one per inp_gd arm: no-dow, dow, next-morning edge)');

-- ---- UIRs-required switch (PR C): the duty-day rule is blind to the switch, the shortfall view is not ----------------------------------------
-- A failure here moves the night-shift attribution (and every stats guard-day) when a client is switched OFF, or keeps listing an OFF client's day.
reset role;
insert into public.clients (id, name, uirs_required) values ('d7d70000-0000-4000-8000-000000000c02', 'pgTAP NS off client', false);
insert into public.detachments (id, name, area, city, client_id) values ('d7d70000-0000-4000-8000-0000000000d9', 'PGTAP-NS det off', 'NCR', 'Manila', 'd7d70000-0000-4000-8000-000000000c02');
insert into public.employees (id, employee_type) values ('d7d70000-0000-4000-8000-000000000009', 'guard');
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('d7d70000-0000-4000-8000-000000000009', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000d9', 'NS', 'start', '2026-07-10 20:00+08');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date) values
  ('d7d70000-0000-4000-8000-0000000009a1', 'd7d70000-0000-4000-8000-000000000009', 'd7d70000-0000-4000-8000-0000000000a1', 'd7d70000-0000-4000-8000-0000000000d9', '2026-07-11 07:00+08');
set local session_replication_role = origin;
select is((select duty_date from public.v_uir_duty_day where uir_id = 'd7d70000-0000-4000-8000-0000000009a1'), '2026-07-10'::date,
  'a 07:00 UIR after an NS duty at an OFF client still attributes to the previous day in v_uir_duty_day');
select is((select count(*)::int from public.v_uir_shortfall_daily where guard_id = 'd7d70000-0000-4000-8000-000000000009'), 0,
  'the OFF client''s duty day is not in v_uir_shortfall_daily (the switch), whatever its UIRs');

select * from finish();
rollback;
