-- Proof for migration 20261219100200 (PR B Task 11, item 21): the gd_rows read of uir_stats carries an evidence_at range next to the report_date test, so the
-- sound-off arm of v_uir_guard_attendance can use its submitted_at indexes under a session role (the measurement is in the PR). A PURE NARROWING: the same guard-day set
-- (report_date is the PHT date of evidence_at), so every figure below is identical before and after the migration; only (a) is red before it.
--
-- Window 2026-06-08 .. 2026-06-14. Fixture (synthetic):
--   g1 night shift on the FIRST day (06-08 20:00) + 2 UIRs the next morning (06-09 02:00/03:00)        -> guard-day 06-08, two UIRs (ge2)
--   g2 start at 06-14 23:59 (the last minute of the LAST day)                                          -> guard-day 06-14, no UIR
--   g3 start at 06-07 23:59 (one minute BEFORE the window) and g4 start at 06-15 00:00 (the first minute AFTER it): outside, never counted
--   g5 a DTR-only attendance day (confirmed manual edit, no sound-off) on 06-10                        -> guard-day 06-10, no UIR
-- Hand-computed: days = 3 (g1, g2, g5), ge2 = 1 (g1).
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into auth.users (id, email, aud, role) values ('e9e90000-0000-4000-8000-0000000000a1', 'pgtap-gdr-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'e9e90000-0000-4000-8000-0000000000a1';
insert into public.detachments (id, name, area, city) values ('e9e90000-0000-4000-8000-0000000000d1', 'PGTAP-GDR det', 'NCR', 'Manila');
insert into public.stores (id, name, area, detachment_id) values ('e9e90000-0000-4000-8000-0000000000e1', 'PGTAP-GDR store', 'NCR', 'e9e90000-0000-4000-8000-0000000000d1');
insert into public.employees (id, employee_type)
select ('e9e90000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard' from generate_series(1, 5) n;

set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  ('e9e90000-0000-4000-8000-000000000001', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000e1', 'e9e90000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-06-08 20:00+08'),
  ('e9e90000-0000-4000-8000-000000000002', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000e1', 'e9e90000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-14 23:59+08'),
  ('e9e90000-0000-4000-8000-000000000003', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000e1', 'e9e90000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-07 23:59+08'),
  ('e9e90000-0000-4000-8000-000000000004', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000e1', 'e9e90000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-15 00:00+08');
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date)
select 'e9e90000-0000-4000-8000-000000000001', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000e1', 'e9e90000-0000-4000-8000-0000000000d1', t
from unnest(array['2026-06-09 02:00+08', '2026-06-09 03:00+08']::timestamptz[]) t;
insert into public.dtr_entries (guard_id, store_id, work_date, detachment_id, status, hours_worked, hours_rendered, source, shift, manually_edited_at, manually_edited_by, confirmed_by, confirmed_at) values
  ('e9e90000-0000-4000-8000-000000000005', 'e9e90000-0000-4000-8000-0000000000e1', '2026-06-10', 'e9e90000-0000-4000-8000-0000000000d1', 'present', 8, 8, 'manual', 'DS',
   '2026-06-11 09:00+08', 'e9e90000-0000-4000-8000-0000000000a1', 'e9e90000-0000-4000-8000-0000000000a1', '2026-06-11 10:00+08');
set local session_replication_role = origin;

-- (a) the text: the evidence_at range sits next to report_date inside the guard-day read (RED before migration C)
select ok((select prosrc from pg_proc where proname = 'uir_stats' and pronamespace = 'public'::regnamespace) like '%gs.evidence_at >= (v_from_d::timestamp at time zone ''Asia/Manila'')%'
      and (select prosrc from pg_proc where proname = 'uir_stats' and pronamespace = 'public'::regnamespace) like '%gs.evidence_at <  ((v_to_d + 1)::timestamp at time zone ''Asia/Manila'')%',
  'uir_stats gd_rows carries the evidence_at range');
select ok((select prosrc from pg_proc where proname = 'uir_stats' and pronamespace = 'public'::regnamespace) like '%where gs.report_date between v_from_d and v_to_d%',
  'gd_rows still carries the report_date test (the range is an addition, not a replacement)');

select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e9e90000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;

-- (b) hand-computed guard-days: inside-window edges counted, the minute before / after not, a DTR-only day counted
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('3', '1')$$, 'guard_days over the window: 3 guard-days (g1 first day, g2 last minute, g5 DTR-only), 1 with two or more UIRs (g1)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'e9e90000-0000-4000-8000-000000000003', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days'$$,
  $$values ('0')$$, 'g3 (one minute before the window) has no guard-day in it');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'e9e90000-0000-4000-8000-000000000004', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days'$$,
  $$values ('0')$$, 'g4 (the first minute after the window) has no guard-day in it');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-14', 'to', '2026-06-14', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days'$$,
  $$values ('1')$$, 'a one-day window on the last day still counts g2 (23:59 PHT)');

-- (c) the same figures with and without `dow` (06-08 is a Monday: isodow 1) for g1
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 1, 'guard', 'e9e90000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 1, 'guard', 'e9e90000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'e9e90000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'e9e90000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  'g1: the Monday guard-day reads the same with dow = 1 as without dow');

-- (d) the header and grants carried forward
reset role;
select ok((select proconfig from pg_proc where proname = 'uir_stats' and pronamespace = 'public'::regnamespace) @> array['plan_cache_mode=force_custom_plan', 'search_path=public']::text[]
      and not (select prosecdef from pg_proc where proname = 'uir_stats' and pronamespace = 'public'::regnamespace),
  'uir_stats keeps force_custom_plan, search_path=public and SECURITY INVOKER');
select ok(not has_function_privilege('anon', 'public.uir_stats(jsonb)', 'execute') and has_function_privilege('authenticated', 'public.uir_stats(jsonb)', 'execute')
      and has_function_privilege('service_role', 'public.uir_stats(jsonb)', 'execute'), 'grants unchanged: anon none, authenticated and service_role execute');

select * from finish();
rollback;
