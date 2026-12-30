-- Proof for the checked RPCs of the Beyond-12 supervisor form (plan docs/superpowers/plans/2026-11-15-beyond-12-supervisor-form.md,
-- Task 2 + Revisions 1-3). Executed as the real session roles (`set local role` + request.jwt.claims). Synthetic fixtures only;
-- everything rolls back. Run by `supabase test db`. The two-session races (acks, edit vs ack, duplicate and same-id filing) are proved
-- in scripts/sql-arms/20261205100100-beyond12-concurrency.mjs.
--
-- Under test (supabase/migrations/20261205100100_beyond_12_supervisor_rpcs.sql; latest restatements in 20270321100000):
--   beyond12_file / beyond12_update / beyond12_acknowledge / beyond12_reopen / beyond12_search_guards  (EXECUTE: authenticated only)
--   private helpers beyond12__caller_employee_id / __actor / __covers / __active_statuses / __guard_eligible / __clean_report / __missing_final / __inconsistent (EXECUTE: nobody)
--
-- Cast: S1 (supervisor, covers D1), S2 (covers D2 only), SA (sa+supervisor, covers D1), DEP (admin, class deployment), MAN (admin, class
-- manhour), MGR (admin, manager class manhour), ADM (admin, no class), INSUP (inactive supervisor covering D1), GU (guard), AL (alias-only
-- link, covers D1), PR (primary on a D2-only employee + alias on a D1 one), TW (two alias employees), SC (supervisor with a leftover
-- deployment class), INADM (inactive admin), TMP (supervisor whose coverage is removed mid-test).
begin;
create extension if not exists pgtap with schema extensions;
select plan(192);

-- ---- fixtures (privileged connection) --------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select ('b1210000-0000-4000-8000-0000000000' || n)::uuid, 'pgtap-b12r-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
from unnest(array['01','02','03','04','05','06','07','08','09','0a','0b','0c','0d','0e','0f','10','11','12','13','14']) n;
update public.profiles set roles = array['supervisor'],      status = 'active'   where id = 'b1210000-0000-4000-8000-000000000001';
update public.profiles set roles = array['supervisor'],      status = 'active'   where id = 'b1210000-0000-4000-8000-000000000002';
update public.profiles set roles = array['sa','supervisor'], status = 'active'   where id = 'b1210000-0000-4000-8000-000000000003';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment']   where id = 'b1210000-0000-4000-8000-000000000004';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour']      where id = 'b1210000-0000-4000-8000-000000000005';
update public.profiles set roles = array['admin'], status = 'active', manager_classifications = array['manhour']    where id = 'b1210000-0000-4000-8000-000000000006';
update public.profiles set roles = array['admin'], status = 'active'                                                where id = 'b1210000-0000-4000-8000-000000000007';
update public.profiles set roles = array['supervisor'],      status = 'inactive' where id = 'b1210000-0000-4000-8000-000000000008';
update public.profiles set roles = array['guard'],           status = 'active'   where id = 'b1210000-0000-4000-8000-000000000009';
update public.profiles set roles = array['supervisor'],      status = 'active'   where id in ('b1210000-0000-4000-8000-00000000000a', 'b1210000-0000-4000-8000-00000000000b', 'b1210000-0000-4000-8000-00000000000c', 'b1210000-0000-4000-8000-00000000000f');
update public.profiles set roles = array['supervisor'],      status = 'active', admin_classifications = array['deployment'] where id = 'b1210000-0000-4000-8000-00000000000d';
update public.profiles set roles = array['admin'],           status = 'inactive', admin_classifications = array['deployment', 'manhour'] where id = 'b1210000-0000-4000-8000-00000000000e';
-- section write gate (R1-B1): 10 = admin whose only class (accounting) is write-restricted on reports-supervisor; 11 = accounting + deployment (one allowing class wins);
-- 12 = super admin; 13 = department manager (both bypass classification); 14 = admin whose only class (materials) is restricted 'all'.
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting']             where id = 'b1210000-0000-4000-8000-000000000010';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting', 'deployment'] where id = 'b1210000-0000-4000-8000-000000000011';
update public.profiles set roles = array['admin', 'super_admin'], status = 'active'                                                    where id = 'b1210000-0000-4000-8000-000000000012';
update public.profiles set roles = array['admin', 'department_manager'], status = 'active'                                             where id = 'b1210000-0000-4000-8000-000000000013';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials']              where id = 'b1210000-0000-4000-8000-000000000014';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'reports-supervisor', 'write'), ('materials', 'reports-supervisor', 'all')
on conflict do nothing;

insert into public.clients (id, name) values ('c1210000-0000-4000-8000-000000000001', 'pgTAP B12 client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1210000-0000-4000-8000-000000000001', 'pgTAP B12 D1', 'NCR', 'Pgtap City', 'c1210000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1210000-0000-4000-8000-000000000002', 'pgTAP B12 D2', 'NCR', 'Pgtap City', 'c1210000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('51210000-0000-4000-8000-000000000001', 'pgTAP B12 S1', 'NCR', 'c1210000-0000-4000-8000-000000000001', 'd1210000-0000-4000-8000-000000000001'),
  ('51210000-0000-4000-8000-000000000002', 'pgTAP B12 S2', 'NCR', 'c1210000-0000-4000-8000-000000000001', 'd1210000-0000-4000-8000-000000000001');

-- supervisors / SA (employees rows, the coverage source)
-- The rows below deliberately put one account on two employees (primary + alias, two aliases); trg_employees_one_holder_per_account
-- (20261230100000) would refuse that seed, so it is off for the seed statement only and back on before anything under test runs.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e1210000-0000-4000-8000-000000000001', 'supervisor', 'on_duty', 'Pgtap Sup One',    'b1210000-0000-4000-8000-000000000001', '{}'),
  ('e1210000-0000-4000-8000-000000000002', 'supervisor', 'on_duty', 'Pgtap Sup Two',    'b1210000-0000-4000-8000-000000000002', '{}'),
  ('e1210000-0000-4000-8000-000000000003', 'sa',         'on_duty', 'Pgtap SA',         'b1210000-0000-4000-8000-000000000003', '{}'),
  ('e1210000-0000-4000-8000-000000000008', 'supervisor', 'on_duty', 'Pgtap Sup Inact',  'b1210000-0000-4000-8000-000000000008', '{}'),
  ('e1210000-0000-4000-8000-00000000000a', 'supervisor', 'on_duty', 'Pgtap Sup Alias',  null, array['b1210000-0000-4000-8000-00000000000a']::uuid[]),
  ('e1210000-0000-4000-8000-0000000000b1', 'supervisor', 'on_duty', 'Pgtap Sup Prim',   'b1210000-0000-4000-8000-00000000000b', '{}'),
  ('e1210000-0000-4000-8000-0000000000b2', 'supervisor', 'on_duty', 'Pgtap Sup PrimAl', null, array['b1210000-0000-4000-8000-00000000000b']::uuid[]),
  ('e1210000-0000-4000-8000-0000000000c1', 'supervisor', 'on_duty', 'Pgtap Sup Two A',  null, array['b1210000-0000-4000-8000-00000000000c']::uuid[]),
  ('e1210000-0000-4000-8000-0000000000c2', 'supervisor', 'on_duty', 'Pgtap Sup Two B',  null, array['b1210000-0000-4000-8000-00000000000c']::uuid[]),
  ('e1210000-0000-4000-8000-00000000000f', 'supervisor', 'on_duty', 'Pgtap Sup Tmp',    'b1210000-0000-4000-8000-00000000000f', '{}');
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-000000000001'),   -- S1 -> D1
  ('d1210000-0000-4000-8000-000000000002', 'e1210000-0000-4000-8000-000000000002'),   -- S2 -> D2
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-000000000003'),   -- SA -> D1
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-000000000008'),   -- inactive supervisor -> D1
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-00000000000a'),   -- alias-only -> D1
  ('d1210000-0000-4000-8000-000000000002', 'e1210000-0000-4000-8000-0000000000b1'),   -- PR primary -> D2
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-0000000000b2'),   -- PR alias -> D1 (must NOT count: primary wins)
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-0000000000c1'),   -- TW alias A -> D1 (ambiguous: denied)
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-0000000000c2'),
  ('d1210000-0000-4000-8000-000000000001', 'e1210000-0000-4000-8000-00000000000f');   -- TMP -> D1

-- guards
insert into public.employees (id, employee_type, status, full_name, guard_code, detachment_id, store_id, user_id) values
  ('91210000-0000-4000-8000-000000000001', 'guard',  'on_duty',  'Pgtap Guard One',   'PG9901', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-000000000002', 'guard',  'on_duty',  'Pgtap Guard Two',   'PG9902', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-000000000003', 'guard',  'on_duty',  'Pgtap Guard Three', 'PG9903', 'd1210000-0000-4000-8000-000000000002', null, null),
  ('91210000-0000-4000-8000-000000000004', 'guard',  'on_duty',  'Pgtap Guard Four',  'PG9904', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000002', null),
  ('91210000-0000-4000-8000-000000000005', 'guard',  'on_duty',  'Pgtap Guard Five',  'PG9905', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-0000000000a0', 'office', 'office_staff', 'Pgtap Office Person', null, 'd1210000-0000-4000-8000-000000000001', null, null),
  ('91210000-0000-4000-8000-0000000000a1', 'guard',  'resigned', 'Pgtap Guard Resigned', 'PG9911', 'd1210000-0000-4000-8000-000000000001', null, null),
  ('91210000-0000-4000-8000-0000000000a2', 'guard',  'on_duty',  'Pgtap Guard Tmp',   'PG9912', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-0000000000a3', 'guard',  'on_duty',  'Pgtap Guard Move',  'PG9913', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-0000000000a4', 'guard',  'on_duty',  'Pct%Guard',         'PG9914', 'd1210000-0000-4000-8000-000000000002', null, null),
  ('91210000-0000-4000-8000-0000000000a5', 'guard',  'on_duty',  'Pgtap Guard User',  'PG9915', 'd1210000-0000-4000-8000-000000000001', null, 'b1210000-0000-4000-8000-000000000009'),
  ('91210000-0000-4000-8000-0000000000a6', 'guard',  'on_duty',  'Pgtap Guard Six',   'PG9916', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null),
  ('91210000-0000-4000-8000-0000000000a7', 'guard',  'on_duty',  'Pgtap Guard Seven', 'PG9917', 'd1210000-0000-4000-8000-000000000001', '51210000-0000-4000-8000-000000000001', null);

-- A legacy row: filed on the retired guard form (old columns only; the backfill makes legacy rows stage 'final').
insert into public.beyond_12_hours (id, guard_id, submitted_by, report_type, incident_date, reason, stage, filed_via)
values ('b1210000-0000-4000-8000-0000000000e1', '91210000-0000-4000-8000-000000000001', 'b1210000-0000-4000-8000-000000000009', 'beyond_12_hours', '2026-10-01', 'legacy', 'final', 'guard');

-- Report bodies (night-shift guide example: regular end 07:00 PHT on day 2, recalled 06:50, time in/out 07:34, duty end 19:00).
select set_config('b12.full', '{"report_type":"beyond_12_hours","guard_id":"91210000-0000-4000-8000-000000000001","incident_date":"2026-11-14","shift":"night","post_assigned":"Main Gate","reason":"Relief did not arrive","regular_end_at":"2026-11-14T23:00:00Z","time_out_at":"2026-11-14T23:34:00Z","recalled_guard_id":"91210000-0000-4000-8000-000000000003","recalled_at":"2026-11-14T22:50:00Z","recalled_time_in_at":"2026-11-14T23:34:00Z","recalled_duty_end_at":"2026-11-15T11:00:00Z","hazard_pay":true,"reported_by_name":"S One"}', true);
select set_config('b12.init', '{"report_type":"beyond_12_hours","guard_id":"91210000-0000-4000-8000-000000000001","incident_date":"2026-11-14","reason":"Relief did not arrive"}', true);
select set_config('b12.un',   '{"report_type":"unmanned_post","guard_id":"91210000-0000-4000-8000-000000000001","incident_date":"2026-11-14","post_assigned":"Gate 2","reason":"Guard left sick","unmanned_from_at":"2026-11-14T15:00:00Z"}', true);

-- ===== caller-employee helper (R1-2): primary wins, a lone alias counts, two aliases are ambiguous =====================
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(public.beyond12__caller_employee_id(), 'e1210000-0000-4000-8000-000000000001'::uuid, 'caller employee: the primary (user_id) match');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
select is(public.beyond12__caller_employee_id(), 'e1210000-0000-4000-8000-00000000000a'::uuid, 'caller employee: a lone linked_user_ids alias');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000b","role":"authenticated"}', true);
select is(public.beyond12__caller_employee_id(), 'e1210000-0000-4000-8000-0000000000b1'::uuid, 'caller employee: primary AND alias -> the primary wins');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000c","role":"authenticated"}', true);
select is(public.beyond12__caller_employee_id(), null::uuid, 'caller employee: two alias matches -> null (deny)');

set local role authenticated;

-- ===== filing: who may file, replay, eligibility ==========================================================================
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000001') r) x),
          'created', 'S1 files a Beyond 12 Initial for G1 on D1');
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000001') r) x),
          'replayed', 'the same client_submission_id again is replayed');
select is((select count(*)::int from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'), 1, 'a replay writes no second row');
select is((select r->>'id' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000001') r) x)::uuid,
          (select id from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'), 'the replay returns the first id');
select is((select stage || '/' || filed_via || '/' || detachment_id::text || '/' || submitted_by::text || '/' || store_id::text || '/' || duplicate_override::text || '/' || cardinality(applied_op_ids)::text
             from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'),
          'initial/supervisor/d1210000-0000-4000-8000-000000000001/b1210000-0000-4000-8000-000000000001/51210000-0000-4000-8000-000000000001/false/0',
          'the filed row: initial, supervisor, the picked detachment, the filer, the guard''s store');

select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000002') $$,
                 '42501', null, 'S2 (covers D2 only) cannot file on D1');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000003') $$,
                 '42501', null, 'an inactive supervisor cannot file');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000009","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000004') $$,
                 '42501', null, 'a guard cannot file');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000e","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000005') $$,
                 '42501', null, 'an inactive admin cannot file');

-- coverage resolution through the caller-employee rules
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000a","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-01"}', 'initial', 'c1210000-0000-4000-8000-000000000006') r) x),
          'created', 'an alias-only supervisor covers D1');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000b","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-02"}', 'initial', 'c1210000-0000-4000-8000-000000000007') $$,
                 '42501', null, 'primary + alias: the primary employee wins, so D1 (the alias employee''s detachment) is NOT covered');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000c","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-03"}', 'initial', 'c1210000-0000-4000-8000-000000000008') $$,
                 '42501', null, 'two alias employees: ambiguous, denied');

select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-000000000003"}', 'initial', 'c1210000-0000-4000-8000-000000000009') r) x),
          'guard_moved/["guard_id"]', 'S1 filing for G3 (a D2 guard) on D1 is answered guard_moved (not the 42501 "you do not cover")');
select is((select count(*)::int from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000009'), 0, '... and nothing is written');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-0000000000a0"}', 'initial', 'c1210000-0000-4000-8000-00000000000a') r) x),
          'invalid/["guard_id"]', 'an office employee is not an eligible guard');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-0000000000a1"}', 'initial', 'c1210000-0000-4000-8000-00000000000b') r) x),
          'invalid/["guard_id"]', 'a resigned guard is not eligible');
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', null) $$,
                 '22023', null, 'a NULL client_submission_id is refused');
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'draft', 'c1210000-0000-4000-8000-00000000000c') $$,
                 '22023', null, 'an unknown stage is refused');
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"report_type":"other"}', 'initial', 'c1210000-0000-4000-8000-00000000000d') $$,
                 '22023', null, 'an unknown report_type is refused');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', '{"report_type":"beyond_12_hours"}'::jsonb, 'initial', 'c1210000-0000-4000-8000-00000000000e') r) x),
          'invalid/["guard_id", "incident_date"]', 'guard and incident date are needed even for an Initial');

-- the admin tier files for any active guard; the report keeps the picked detachment
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-000000000003","incident_date":"2026-11-05"}', 'initial', 'c1210000-0000-4000-8000-00000000000f') r) x),
          'created', 'an admin files for any active guard (G3 on D2) on D1');
select is((select detachment_id from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-00000000000f'),
          'd1210000-0000-4000-8000-000000000001'::uuid, 'the report keeps the picked detachment');

-- adversarial payload: server-owned columns in p_report are ignored
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-06","stage":"final","filed_via":"guard","submitted_by":"b1210000-0000-4000-8000-000000000007","review_status":"acknowledged","deployment_ack_at":"2026-11-06T00:00:00Z","manhour_ack_at":"2026-11-06T00:00:00Z","finalized_at":"2026-11-06T00:00:00Z","detachment_id":"d1210000-0000-4000-8000-000000000002","applied_op_ids":["c1210000-0000-4000-8000-0000000000ff"]}',
             'initial', 'c1210000-0000-4000-8000-000000000010') r) x),
          'created', 'a payload carrying server-owned columns is accepted ...');
select is((select stage || '/' || filed_via || '/' || review_status || '/' || (deployment_ack_at is null)::text || '/' || (manhour_ack_at is null)::text || '/' || (finalized_at is null)::text
                  || '/' || submitted_by::text || '/' || detachment_id::text || '/' || cardinality(applied_op_ids)::text
             from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000010'),
          'initial/supervisor/pending/true/true/true/b1210000-0000-4000-8000-000000000001/d1210000-0000-4000-8000-000000000001/0',
          '... and ignores them (stage, filed_via, status, acks, finalized_at, submitted_by, detachment, receipts)');

-- duplicates
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000011') r) x),
          'duplicate', 'a second open report for the same guard, date and type is reported as a duplicate');
select is((select r->>'duplicate_id' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000011') r) x)::uuid,
          (select id from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'), 'the duplicate names the first report');
select is((select count(*)::int from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000011'), 0, 'a duplicate answer writes nothing');
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000011', true) r) x),
          'created', 'p_allow_duplicate files it anyway');
select is((select duplicate_override from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000011'), true, '... and records the override');

-- ===== finalize checks at filing ===========================================================================================
select is((select r->>'status' || '/' || (r->'missing' ? 'recalled_guard_id')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-07","reason":null}', 'final', 'c1210000-0000-4000-8000-000000000012') r) x),
          'invalid/true', 'Final with the Beyond-12 fields missing is invalid and names recalled_guard_id');
select is((select count(*)::int from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000012'), 0, '... and nothing is inserted');
select is((select r->>'status' || '/' || (r->>'stage') from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-08","regular_end_at":"2026-11-08T23:00:00Z","time_out_at":"2026-11-08T23:34:00Z","recalled_at":"2026-11-08T22:50:00Z","recalled_time_in_at":"2026-11-08T23:34:00Z","recalled_duty_end_at":"2026-11-09T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000013') r) x),
          'created/final', 'a complete night-shift example files as Final');
select is((select (finalized_at is not null)::text || '/' || finalized_by::text || '/' || hazard_pay::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000013'),
          'true/b1210000-0000-4000-8000-000000000001/true', 'Final stamps finalized_at / finalized_by');

-- consistency checks (each names its field), all on a fresh incident date so nothing is a duplicate
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","time_out_at":"2026-11-09T22:00:00Z","regular_end_at":"2026-11-09T23:00:00Z","recalled_at":"2026-11-09T22:50:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-10T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000014') r) x),
          '["time_out_at"]', 'time out before the regular end -> time_out_at');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-09T23:00:00Z","time_out_at":"2026-11-11T12:00:00Z","recalled_at":"2026-11-09T22:50:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-10T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000015') r) x),
          '["time_out_at"]', 'time out 37 h after the regular end -> time_out_at (span cap)');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-09T23:00:00Z","time_out_at":"2026-11-09T23:34:00Z","recalled_at":"2026-11-09T23:40:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-10T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000016') r) x),
          '["recalled_time_in_at"]', 'time in before the recall -> recalled_time_in_at');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-09T23:00:00Z","time_out_at":"2026-11-09T23:34:00Z","recalled_at":"2026-11-09T22:50:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-09T23:34:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000017') r) x),
          '["recalled_duty_end_at"]', 'duty end not after the time in -> recalled_duty_end_at');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","recalled_guard_id":"91210000-0000-4000-8000-000000000001","regular_end_at":"2026-11-09T23:00:00Z","time_out_at":"2026-11-09T23:34:00Z","recalled_at":"2026-11-09T22:50:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-10T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000018') r) x),
          '["recalled_guard_id"]', 'the recalled guard is the extending guard -> recalled_guard_id');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","recalled_guard_id":"91210000-0000-4000-8000-0000000000a0","regular_end_at":"2026-11-09T23:00:00Z","time_out_at":"2026-11-09T23:34:00Z","recalled_at":"2026-11-09T22:50:00Z","recalled_time_in_at":"2026-11-09T23:34:00Z","recalled_duty_end_at":"2026-11-10T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000019') r) x),
          '["recalled_guard_id"]', 'an office employee as the recalled guard -> recalled_guard_id');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-10T23:00:00Z","time_out_at":"2026-11-10T23:34:00Z","recalled_at":"2026-11-10T22:50:00Z","recalled_time_in_at":"2026-11-10T23:34:00Z","recalled_duty_end_at":"2026-11-11T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-00000000001a') r) x),
          '["regular_end_at"]', 'a regular end two days after the incident date -> regular_end_at (anchor rule)');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-07T23:00:00Z","time_out_at":"2026-11-07T23:34:00Z","recalled_at":"2026-11-07T22:50:00Z","recalled_time_in_at":"2026-11-07T23:34:00Z","recalled_duty_end_at":"2026-11-08T11:00:00Z"}', 'final', 'c1210000-0000-4000-8000-00000000001b') r) x),
          '["regular_end_at"]', 'a regular end a day BEFORE the incident date -> regular_end_at (a date shifted off the incident)');
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.full')::jsonb || '{"incident_date":"2026-11-09","regular_end_at":"2026-11-09T04:00:00Z","time_out_at":"2026-11-09T04:30:00Z","recalled_at":"2026-11-09T10:50:00Z","recalled_time_in_at":"2026-11-09T11:00:00Z","recalled_duty_end_at":"2026-11-09T23:00:00Z"}', 'final', 'c1210000-0000-4000-8000-00000000001c') r) x),
          'created', 'a recall AFTER the regular end (day shift) is fine: a plain same-day report');

-- No replacement guard called (20270317110000, issue #524): all four recalled fields blank + a reason
select set_config('b12.norecall', (current_setting('b12.full')::jsonb - 'recalled_guard_id' - 'recalled_at' - 'recalled_time_in_at' - 'recalled_duty_end_at'
  || '{"incident_date":"2026-11-20","regular_end_at":"2026-11-20T23:00:00Z","time_out_at":"2026-11-20T23:34:00Z","reason":"Client asked the guard to stay"}')::text, true);
-- FAILS IF extra time with no recalled guard still cannot be made Final (and so never approved)
select is((select r->>'status' || '/' || (r->>'stage') from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb, 'final', 'c1210000-0000-4000-8000-000000000040') r) x),
          'created/final', 'a Final with no recalled guard and a reason is accepted');
-- FAILS IF a Final with neither a recall nor a reason is accepted
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb || '{"incident_date":"2026-11-21","regular_end_at":"2026-11-21T23:00:00Z","time_out_at":"2026-11-21T23:34:00Z","reason":"  "}', 'final', 'c1210000-0000-4000-8000-000000000041') r) x),
          '["recalled_at", "recalled_duty_end_at", "recalled_guard_id", "recalled_time_in_at"]', 'no recall and a blank reason: the four recalled fields are missing');
-- FAILS IF a reason of only a newline (btrim leaves it) waives the four recalled fields
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb || '{"incident_date":"2026-11-21","regular_end_at":"2026-11-21T23:00:00Z","time_out_at":"2026-11-21T23:34:00Z","reason":"\n"}', 'final', 'c1210000-0000-4000-8000-000000000044') r) x),
          '["recalled_at", "recalled_duty_end_at", "recalled_guard_id", "recalled_time_in_at"]', 'no recall and a newline-only reason: Final refused');
-- FAILS IF a reason of only Unicode spaces that JavaScript trim() strips and Postgres \s does not waives the recalled fields
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb || '{"incident_date":"2026-11-21","regular_end_at":"2026-11-21T23:00:00Z","time_out_at":"2026-11-21T23:34:00Z","reason":" \t\n\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"}', 'final', 'c1210000-0000-4000-8000-000000000045') r) x),
          '["recalled_at", "recalled_duty_end_at", "recalled_guard_id", "recalled_time_in_at"]', 'no recall and a reason of Unicode spaces only: Final refused');
-- FAILS IF a half-filled recall is accepted because a reason is there
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb || '{"incident_date":"2026-11-21","regular_end_at":"2026-11-21T23:00:00Z","time_out_at":"2026-11-21T23:34:00Z","recalled_at":"2026-11-21T22:50:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000042') r) x),
          '["recalled_duty_end_at", "recalled_guard_id", "recalled_time_in_at"]', 'one recalled field filled: the other three are still required');
-- FAILS IF the exemption also waives what is not about the recalled guard
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.norecall')::jsonb - 'hazard_pay' - 'time_out_at' || '{"incident_date":"2026-11-21","regular_end_at":"2026-11-21T23:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000043') r) x),
          '["hazard_pay", "time_out_at"]', 'with no recall the rest is still required');

-- Unmanned
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-10"}' || '{"unmanned_from_at":"2026-11-10T15:00:00Z"}', 'final', 'c1210000-0000-4000-8000-00000000001d') r) x),
          'created', 'Unmanned Final with no covering guard is accepted');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-11","unmanned_from_at":"2026-11-11T15:00:00Z","recalled_guard_id":"91210000-0000-4000-8000-000000000002"}', 'final', 'c1210000-0000-4000-8000-00000000001e') r) x),
          '["recalled_time_in_at"]', 'Unmanned with a covering guard but no covered-at time is incomplete');
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-12","unmanned_from_at":"2026-11-12T15:00:00Z","recalled_guard_id":"91210000-0000-4000-8000-000000000002","recalled_time_in_at":"2026-11-13T17:00:00Z"}', 'final', 'c1210000-0000-4000-8000-00000000001f') r) x),
          'created', 'unmanned 26 h (23:00 day 1 to 01:00 day 3) is accepted');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-13","unmanned_from_at":"2026-11-13T15:00:00Z","recalled_guard_id":"91210000-0000-4000-8000-000000000002","recalled_time_in_at":"2026-11-21T15:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000020') r) x),
          '["recalled_time_in_at"]', 'unmanned 8 days -> recalled_time_in_at (7-day cap)');
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-14","unmanned_from_at":"2026-11-14T15:00:00Z","recalled_guard_id":"91210000-0000-4000-8000-000000000002","recalled_time_in_at":"2026-11-16T07:00:00Z"}', 'final', 'c1210000-0000-4000-8000-000000000021') r) x),
          'created', 'unmanned 40 h is accepted (the 36 h cap is for Beyond-12 pairs only)');
select is((select (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001',
             current_setting('b12.un')::jsonb || '{"incident_date":"2026-11-15","unmanned_from_at":"2026-11-15T15:00:00Z","post_assigned":"  ","reason":null}', 'final', 'c1210000-0000-4000-8000-000000000022') r) x),
          '["post_assigned", "reason"]', 'blank text counts as missing (post, reason)');

-- ===== updates: concurrency stamp, replay receipts, validation ==========================================================
reset role;
select set_config('b12.u1', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'), true);
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000001'), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);

select throws_ok($$ select public.beyond12_update(current_setting('b12.u1')::uuid, null, 'a1210000-0000-4000-8000-000000000001', '{}'::jsonb, false) $$,
                 '22023', null, 'a NULL expected version is refused');
select throws_ok($$ select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, null, '{}'::jsonb, false) $$,
                 '22023', null, 'a NULL op id is refused');
select throws_ok($$ select public.beyond12_update('a1210000-0000-4000-8000-0000000000ee', current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000002', '{}'::jsonb, false) $$,
                 'P0002', null, 'an unknown report id is P0002');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz - interval '1 second', 'a1210000-0000-4000-8000-000000000003', '{"post_assigned":"Gate 9"}'::jsonb, false) r) x),
          'stale', 'a stale version is answered stale');
select is((select post_assigned is null from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true, '... and nothing is written');

select is((select r->>'status' || '/' || (r->>'acks_cleared') || '/' || (r->>'finalized') from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000004',
             '{"post_assigned":"Gate 9","shift":"night","stage":"final","deployment_ack_at":"2026-11-14T00:00:00Z","filed_via":"guard","submitted_by":"b1210000-0000-4000-8000-000000000007","review_status":"acknowledged"}'::jsonb, false) r) x),
          'updated/false/false', 'a plain edit of an Initial is applied (not finalized)');
select is((select stage || '/' || filed_via || '/' || review_status || '/' || (deployment_ack_at is null)::text || '/' || submitted_by::text || '/' || post_assigned || '/' || shift
             from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'initial/supervisor/pending/true/b1210000-0000-4000-8000-000000000001/Gate 9/night', 'the edit applied the editable keys and ignored stage, acks, filed_via, submitted_by, review_status');
select is((select updated_at > current_setting('b12.u1ts')::timestamptz from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true, 'the edit bumped updated_at');
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);

select is((select r->>'status' || '/' || (r->'missing' ? 'recalled_guard_id')::text from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000005', '{"reason":null}'::jsonb, true) r) x),
          'invalid/true', 'finalizing with required fields missing is invalid');
select is((select stage from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'initial', '... and the row stays initial');

select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000006', '{"stage":"final"}'::jsonb, false) r) x),
          'updated', 'sending stage in the payload does not finalize (ignored)');
select is((select stage from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'initial', '... the stage is still initial');
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);

select is((select r->>'status' || '/' || (r->>'finalized') || '/' || (r->>'acks_cleared') from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000007',
             (current_setting('b12.full')::jsonb - 'guard_id'), true) r) x),
          'updated/true/false', 'finalizing with every required field succeeds');
select is((select stage || '/' || (finalized_at is not null)::text || '/' || finalized_by::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'final/true/b1210000-0000-4000-8000-000000000001', 'the row is final and stamped');
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Final edits are validated too (R1-3), and a final report never goes back to initial
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000008', '{"post_assigned":"  "}'::jsonb, false) r) x),
          'invalid/["post_assigned"]', 'blanking a required field on a Final report is invalid');
select is((select post_assigned from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'Main Gate', '... and the row is unchanged');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000009', '{"report_type":"unmanned_post"}'::jsonb, false) r) x),
          'invalid/["unmanned_from_at"]', 'changing the type of a Final report validates it against the new type');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-00000000000a', '{"reason":"New reason"}'::jsonb, false) r) x),
          'updated', 'a valid edit of a Final report is applied');
select is((select stage from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'final', '... and it stays final (finalize=false never demotes)');

-- replay receipts (R2-2): A commits, B commits, A replays -> replayed, the row is B's
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-00000000000b', '{"reason":"B reason"}'::jsonb, false) r) x),
          'updated', 'the SA (also covers D1) commits a second edit');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-00000000000a', '{"reason":"New reason"}'::jsonb, false) r) x),
          'replayed', 'the first editor''s lost-response replay is answered replayed (not stale)');
select is((select reason from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'B reason', '... and the row still holds the second edit');
select is((select cardinality(applied_op_ids) from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 5, 'the receipts of the applied edits are kept');

-- inactive accounts cannot edit (an inactive supervisor still covers D1; an inactive admin holds classes)
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000030', '{"post_assigned":"Gate X"}'::jsonb, false) $$,
                 '42501', null, 'an inactive supervisor cannot update');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000e","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000031', '{"post_assigned":"Gate X"}'::jsonb, false) $$,
                 '42501', null, 'an inactive admin cannot update');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- the receipt list is capped at the last 50 op ids (oldest dropped, newest last); a bad shift is reported, not a raw 23514
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-11-30"}', 'initial', 'c1210000-0000-4000-8000-000000000030') r) x),
          'created', 'a fresh Initial for the receipt-cap test');
reset role;
select set_config('b12.cap', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000030'), true);
update public.beyond_12_hours
   set applied_op_ids = (select array_agg(('a1210000-0000-4000-8000-' || lpad(to_hex(1000 + g), 12, '0'))::uuid order by g) from generate_series(1, 50) g)
 where id = current_setting('b12.cap')::uuid;
select set_config('b12.capts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.cap')::uuid, current_setting('b12.capts')::timestamptz, 'a1210000-0000-4000-8000-000000000032', '{"post_assigned":"Gate Cap"}'::jsonb, false) r) x),
          'updated', 'the 51st edit is applied');
select is((select cardinality(applied_op_ids) from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), 50, 'the receipt list stays at 50');
select is((select 'a1210000-0000-4000-8000-' || lpad(to_hex(1001), 12, '0') = any (applied_op_ids::text[]) from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), false,
          '... the oldest receipt is gone');
select is((select applied_op_ids[cardinality(applied_op_ids)] from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), 'a1210000-0000-4000-8000-000000000032'::uuid,
          '... and the new op id is last');

select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"shift":"evening"}', 'initial', 'c1210000-0000-4000-8000-000000000031') r) x),
          'invalid/["shift"]', 'file: a shift other than day/night is invalid and names shift (no raw check violation)');
select set_config('b12.capts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), true);
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_update(current_setting('b12.cap')::uuid, current_setting('b12.capts')::timestamptz, 'a1210000-0000-4000-8000-000000000033', '{"shift":"evening"}'::jsonb, false) r) x),
          'invalid/["shift"]', 'update: a shift other than day/night is invalid and names shift');
select is((select shift is null from public.beyond_12_hours where id = current_setting('b12.cap')::uuid), true, '... and nothing is written');

-- scope: S2 cannot edit a D1 report; legacy rows are read-only
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_update(current_setting('b12.u1')::uuid, now(), 'a1210000-0000-4000-8000-00000000000c', '{"reason":"x"}'::jsonb, false) $$,
                 '42501', null, 'S2 cannot edit a D1 report');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update('b1210000-0000-4000-8000-0000000000e1', now(), 'a1210000-0000-4000-8000-00000000000d', '{"reason":"x"}'::jsonb, false) r) x),
          'locked', 'an old guard-filed row is read-only (update -> locked)');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_acknowledge('b1210000-0000-4000-8000-0000000000e1', 'deployment', now()) r) x),
          'locked', 'an old guard-filed row cannot be acknowledged (locked)');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_reopen('b1210000-0000-4000-8000-0000000000e1', 'long enough reason') r) x),
          'locked', 'an old guard-filed row cannot be reopened (locked)');

-- eligibility on edit (R3-1): references that did not change are grandfathered
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.full')::jsonb || '{"guard_id":"91210000-0000-4000-8000-0000000000a2","recalled_guard_id":"91210000-0000-4000-8000-0000000000a3","incident_date":"2026-11-04","regular_end_at":"2026-11-04T23:00:00Z","time_out_at":"2026-11-04T23:34:00Z","recalled_at":"2026-11-04T22:50:00Z","recalled_time_in_at":"2026-11-04T23:34:00Z","recalled_duty_end_at":"2026-11-05T11:00:00Z"}', 'initial', 'c1210000-0000-4000-8000-000000000023') r) x),
          'created', 'an Initial with every Final field filed (to finalize after the guards change)');
reset role;
update public.employees set status = 'resigned' where id = '91210000-0000-4000-8000-0000000000a2';
update public.employees set detachment_id = 'd1210000-0000-4000-8000-000000000002' where id = '91210000-0000-4000-8000-0000000000a3';
select set_config('b12.u2', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000023'), true);
select set_config('b12.u2ts', (select updated_at::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000023'), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, current_setting('b12.u2ts')::timestamptz, 'a1210000-0000-4000-8000-00000000000e', '{}'::jsonb, true) r) x),
          'updated', 'a guard who resigned (and a recalled guard who transferred) after the Initial does not strand the Final');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_update(current_setting('b12.u2')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), 'a1210000-0000-4000-8000-00000000000f',
             '{"guard_id":"91210000-0000-4000-8000-0000000000a0"}'::jsonb, false) r) x),
          'invalid/["guard_id"]', 'swapping to an office employee is invalid');
select is((select r->>'status' || '/' || (r->'missing')::text from (select public.beyond12_update(current_setting('b12.u2')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), 'a1210000-0000-4000-8000-000000000010',
             '{"guard_id":"91210000-0000-4000-8000-000000000003"}'::jsonb, false) r) x),
          'guard_moved/["guard_id"]', 'a non-admin swapping the guard to one outside the detachment is answered guard_moved');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), 'a1210000-0000-4000-8000-000000000011',
             '{"guard_id":"91210000-0000-4000-8000-000000000004"}'::jsonb, false) r) x),
          'updated', 'swapping to another eligible D1 guard is applied');
select is((select store_id from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), '51210000-0000-4000-8000-000000000002'::uuid, '... and the store is re-derived from the new guard');

-- an update that moves the incident onto an existing open report asks first (R3-10c)
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), 'a1210000-0000-4000-8000-000000000012',
             current_setting('b12.full')::jsonb, false) r) x),
          'duplicate', 'an edit that makes the report a duplicate of G1''s open one is answered duplicate');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12.u2')::uuid), 'a1210000-0000-4000-8000-000000000013',
             current_setting('b12.full')::jsonb, false, true) r) x),
          'updated', 'with p_allow_duplicate the same edit is applied');
select is((select duplicate_override::text || '/' || guard_id::text from public.beyond_12_hours where id = current_setting('b12.u2')::uuid),
          'true/91210000-0000-4000-8000-000000000001', '... and the override is recorded');

-- coverage removed mid-way: the replay still answers (R3-2)
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000f","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-0000000000a6","incident_date":"2026-11-17"}', 'initial', 'c1210000-0000-4000-8000-000000000024') r) x),
          'created', 'TMP files while covering D1');
select set_config('b12.u3', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000024'), true);
select set_config('b12.u3ts', (select updated_at::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000024'), true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u3')::uuid, current_setting('b12.u3ts')::timestamptz, 'a1210000-0000-4000-8000-000000000014', '{"post_assigned":"Gate 3"}'::jsonb, false) r) x),
          'updated', 'TMP edits the report while covering D1');
reset role;
delete from public.detachment_supervisors where employee_id = 'e1210000-0000-4000-8000-00000000000f';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000f","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-0000000000a6","incident_date":"2026-11-17"}', 'initial', 'c1210000-0000-4000-8000-000000000024') r) x),
          'replayed', 'after coverage is removed, replaying the filing answers replayed');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u3')::uuid, current_setting('b12.u3ts')::timestamptz, 'a1210000-0000-4000-8000-000000000014', '{"post_assigned":"Gate 3"}'::jsonb, false) r) x),
          'replayed', 'after coverage is removed, replaying the edit answers replayed');
select throws_ok($$ select public.beyond12_update(current_setting('b12.u3')::uuid, current_setting('b12.u3ts')::timestamptz, 'a1210000-0000-4000-8000-000000000015', '{"post_assigned":"Gate 4"}'::jsonb, false) $$,
                 '42501', null, 'a NEW edit after coverage is removed is refused');

-- ===== acknowledgements ================================================================================================
-- b12.u1 is Final (filed by S1, edited by SA); its acks are empty.
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;

select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_acknowledge((select id from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000011'), 'deployment',
             (select updated_at from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000011')) r) x),
          'not_final', 'an Initial report cannot be acknowledged');
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', null) $$, '22023', null, 'a NULL expected version is refused on acknowledge');
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'billing', current_setting('b12.u1ts')::timestamptz) $$, '22023', null, 'an unknown department is refused');
select is((select r->>'status' from (select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz - interval '1 second') r) x),
          'stale', 'acknowledging a version the department did not review is answered stale');
select is((select (deployment_ack_at is null)::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), 'true', '... and nothing is acknowledged');

select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'manhour', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'the deployment admin cannot acknowledge for manhour');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'manhour', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'a plain admin (no class) cannot acknowledge for manhour');
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'a plain admin cannot acknowledge for deployment either');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000d","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'a supervisor-only profile with a leftover deployment class is refused (admin tier required)');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000e","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'an inactive admin holding the class is refused');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) $$,
                 '42501', null, 'a supervisor cannot acknowledge');

select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' || '/' || (r->>'closed') from (select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) r) x),
          'acknowledged/false', 'the deployment admin acknowledges: not closed yet');
select is((select r->>'status' from (select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) r) x),
          'already', 'acknowledging again is idempotent (already)');
select is((select (updated_at = current_setting('b12.u1ts')::timestamptz)::text || '/' || review_status || '/' || deployment_ack_by::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'true/pending/b1210000-0000-4000-8000-000000000004', 'an acknowledgement does not bump updated_at; the report stays pending until both');

-- an edit after one acknowledgement clears it
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' || '/' || (r->>'acks_cleared') from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000016', '{"post_assigned":"Gate 10"}'::jsonb, false) r) x),
          'updated/true', 'an edit after one acknowledgement clears it');
select is((select (deployment_ack_at is null)::text || '/' || (deployment_ack_by is null)::text || '/' || review_status from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'true/true/pending', '... both acknowledgement pairs are empty');

-- both departments acknowledge: closed, reviewer stamped, report locked
reset role;
select set_config('b12.u1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select r->>'status' || '/' || (r->>'closed') from (select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'deployment', current_setting('b12.u1ts')::timestamptz) r) x),
          'acknowledged/false', 'deployment acknowledges the new version');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select r->>'status' || '/' || (r->>'closed') from (select public.beyond12_acknowledge(current_setting('b12.u1')::uuid, 'manhour', current_setting('b12.u1ts')::timestamptz) r) x),
          'acknowledged/true', 'a manhour class manager acknowledges: closed');
select is((select review_status || '/' || (reviewer_id = 'b1210000-0000-4000-8000-000000000006')::text || '/' || (reviewed_at is not null)::text || '/' || manhour_ack_by::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'acknowledged/true/true/b1210000-0000-4000-8000-000000000006', 'the report is acknowledged with the closing reviewer stamped');

select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000017', '{"post_assigned":"Gate 11"}'::jsonb, false) r) x),
          'locked', 'once both acknowledged the report is locked for edits');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u1')::uuid, current_setting('b12.u1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000016', '{"post_assigned":"Gate 10"}'::jsonb, false) r) x),
          'replayed', 'an edit that committed earlier still replays after the lock (not locked)');

-- reopen
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') $$, '42501', null, 'a supervisor cannot reopen');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000e","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') $$, '42501', null, 'an inactive admin cannot reopen');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'x') $$, '22023', null, 'a reopen reason under 5 characters is refused');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12.u2')::uuid, 'a long enough reason') r) x), 'not_closed', 'reopening a report that is not closed is not_closed');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') r) x), 'reopened', 'an admin reopens a closed report');
select is((select (deployment_ack_at is null)::text || '/' || (manhour_ack_at is null)::text || '/' || review_status || '/' || (reviewer_id is null)::text || '/' || (reviewed_at is null)::text from public.beyond_12_hours where id = current_setting('b12.u1')::uuid),
          'true/true/pending/true/true', '... both acknowledgements and the reviewer stamp are cleared');
select is((select updated_at > current_setting('b12.u1ts')::timestamptz from public.beyond_12_hours where id = current_setting('b12.u1')::uuid), true, '... and updated_at is bumped');

-- ===== the reports-supervisor section write gate (R1-B1): the RPCs refuse a restricted / unclassified admin, like requireSectionEdit =====
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-10-20"}', 'initial', 'c1210000-0000-4000-8000-000000000101') $$, '42501', null, 'an unclassified admin cannot file');
select throws_ok($$ select public.beyond12_update(current_setting('b12.u2')::uuid, now(), 'a1210000-0000-4000-8000-000000000102', '{"reason":"x"}'::jsonb, false) $$, '42501', null, 'an unclassified admin cannot update');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') $$, '42501', null, 'an unclassified admin cannot reopen');
select throws_ok($$ select * from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') $$, '42501', null, 'an unclassified admin cannot search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000010","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-10-20"}', 'initial', 'c1210000-0000-4000-8000-000000000103') $$, '42501', null, 'an admin whose only class is write-restricted cannot file');
select throws_ok($$ select public.beyond12_update(current_setting('b12.u2')::uuid, now(), 'a1210000-0000-4000-8000-000000000104', '{"reason":"x"}'::jsonb, false) $$, '42501', null, 'an admin whose only class is write-restricted cannot update');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') $$, '42501', null, 'an admin whose only class is write-restricted cannot reopen');
select throws_ok($$ select * from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') $$, '42501', null, 'an admin whose only class is write-restricted cannot search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000014","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"incident_date":"2026-10-20"}', 'initial', 'c1210000-0000-4000-8000-000000000105') $$, '42501', null, 'an admin whose only class is restricted for all cannot file');
select throws_ok($$ select public.beyond12_update(current_setting('b12.u2')::uuid, now(), 'a1210000-0000-4000-8000-000000000106', '{"reason":"x"}'::jsonb, false) $$, '42501', null, 'an admin whose only class is restricted for all cannot update');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12.u1')::uuid, 'a long enough reason') $$, '42501', null, 'an admin whose only class is restricted for all cannot reopen');
select throws_ok($$ select * from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') $$, '42501', null, 'an admin whose only class is restricted for all cannot search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-000000000005","incident_date":"2026-10-21"}', 'initial', 'c1210000-0000-4000-8000-000000000107') r) x), 'created', 'an admin with one unrestricted class (accounting + deployment) can file');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, now() - interval '1 day', 'a1210000-0000-4000-8000-000000000108', '{"reason":"x"}'::jsonb, false) r) x), 'stale', 'an admin with one unrestricted class (accounting + deployment) passes the gate on update (stale version)');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12.u2')::uuid, 'a long enough reason') r) x), 'not_closed', 'an admin with one unrestricted class (accounting + deployment) passes the gate on reopen (not closed)');
select is((select count(*)::int from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001')), 1, 'an admin with one unrestricted class (accounting + deployment) can search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-000000000005","incident_date":"2026-10-22"}', 'initial', 'c1210000-0000-4000-8000-000000000109') r) x), 'created', 'a super admin can file');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, now() - interval '1 day', 'a1210000-0000-4000-8000-000000000110', '{"reason":"x"}'::jsonb, false) r) x), 'stale', 'a super admin passes the gate on update (stale version)');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12.u2')::uuid, 'a long enough reason') r) x), 'not_closed', 'a super admin passes the gate on reopen (not closed)');
select is((select count(*)::int from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001')), 1, 'a super admin can search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000013","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.init')::jsonb || '{"guard_id":"91210000-0000-4000-8000-000000000005","incident_date":"2026-10-23"}', 'initial', 'c1210000-0000-4000-8000-000000000111') r) x), 'created', 'a department manager can file');
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12.u2')::uuid, now() - interval '1 day', 'a1210000-0000-4000-8000-000000000112', '{"reason":"x"}'::jsonb, false) r) x), 'stale', 'a department manager passes the gate on update (stale version)');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12.u2')::uuid, 'a long enough reason') r) x), 'not_closed', 'a department manager passes the gate on reopen (not closed)');
select is((select count(*)::int from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001')), 1, 'a department manager can search');

-- ===== guard search ====================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select count(*)::int from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001')), 1, 'S1 finds a guard of ANOTHER detachment by name');
select is((select in_detachment::text || '/' || guard_code || '/' || detachment_name from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001')),
          'false/PG9903/pgTAP B12 D2', '... flagged as not in the detachment, with only code and detachment name');
select is((select (select string_agg(x, ',' order by x) from jsonb_object_keys(to_jsonb(g)) x) from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') g limit 1),
          'detachment_id,detachment_name,full_name,guard_code,id,in_detachment', 'the result carries only the six listed columns');
select is((select string_agg(guard_code, ',' order by ord) from (select guard_code, row_number() over () ord from public.beyond12_search_guards('Pgtap Guard', 'd1210000-0000-4000-8000-000000000001', 4)) s),
          (select string_agg(guard_code, ',' order by in_detachment desc, full_name, id) from (select * from public.beyond12_search_guards('Pgtap Guard', 'd1210000-0000-4000-8000-000000000001', 4)) s2),
          'results are ordered this-detachment first, then by name');
select is((select count(*)::int from public.beyond12_search_guards('Pgtap Guard', 'd1210000-0000-4000-8000-000000000001', 2)), 2, 'p_limit caps the rows');
select is((select count(*)::int from public.beyond12_search_guards('Resigned', 'd1210000-0000-4000-8000-000000000001')), 0, 'a resigned guard is not returned');
select is((select count(*)::int from public.beyond12_search_guards('Office Person', 'd1210000-0000-4000-8000-000000000001')), 0, 'an office employee is not returned');
select is((select count(*)::int from public.beyond12_search_guards('P', 'd1210000-0000-4000-8000-000000000001')), 0, 'a one-character query returns nothing');
select is((select count(*)::int from public.beyond12_search_guards('%%', 'd1210000-0000-4000-8000-000000000001')), 0, 'a "%%" query matches literally (nothing), not as a wildcard');
select is((select count(*)::int from public.beyond12_search_guards('ct%G', 'd1210000-0000-4000-8000-000000000001')), 1, 'a "%" in a name is matched literally');
select is((select count(*)::int from public.beyond12_search_guards('PG9903', 'd1210000-0000-4000-8000-000000000001')), 1, 'a guard code prefix matches');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000009","role":"authenticated"}', true);
select throws_ok($$ select * from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') $$, '42501', null, 'a guard cannot search');
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-00000000000e","role":"authenticated"}', true);
select throws_ok($$ select * from public.beyond12_search_guards('Guard Three', 'd1210000-0000-4000-8000-000000000001') $$, '42501', null, 'an inactive admin cannot search');

-- ===== "No guard was recalled" is kept (20270321100000, issue #564) =====================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select set_config('b12.said_no', (current_setting('b12.init')::jsonb || '{"incident_date":"2027-01-05","no_guard_recalled":true}')::text, true);
-- FAILS IF the answer on an Initial is stored nowhere (the report then says the recalled guard is to follow)
select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.said_no')::jsonb, 'initial', 'c1210000-0000-4000-8000-000000000050');
select is((select no_guard_recalled from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000050'), true,
          'an Initial filed as "no guard was recalled" keeps the answer');
-- FAILS IF the flag stands beside a recalled guard
select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.said_no')::jsonb || '{"incident_date":"2027-01-06","recalled_guard_id":"91210000-0000-4000-8000-000000000002"}', 'initial', 'c1210000-0000-4000-8000-000000000051');
select is((select no_guard_recalled from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000051'), false,
          '... but not when a recalled guard is filled in');
-- FAILS IF an Unmanned Post can carry it
select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.un')::jsonb || '{"incident_date":"2027-01-07","unmanned_from_at":"2027-01-07T15:00:00Z","no_guard_recalled":true}', 'initial', 'c1210000-0000-4000-8000-000000000052');
select is((select no_guard_recalled from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000052'), false,
          '... and never on an Unmanned Post');

reset role;
select set_config('b12.n1', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000050'), true);
select set_config('b12.n1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.n1')::uuid), true);
select set_config('b12.n2', (select id::text from public.beyond_12_hours where client_submission_id = 'c1210000-0000-4000-8000-000000000051'), true);
select set_config('b12.n2ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.n2')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
-- FAILS IF the update judges only the fields it was sent: the stored recalled guard must still clear the flag
select public.beyond12_update(current_setting('b12.n2')::uuid, current_setting('b12.n2ts')::timestamptz, 'a1210000-0000-4000-8000-000000000050', '{"no_guard_recalled":true}'::jsonb, false);
select is((select no_guard_recalled from public.beyond_12_hours where id = current_setting('b12.n2')::uuid), false,
          'an update cannot set it beside an already stored recalled guard');
-- FAILS IF an update without the answer (an app from before it) leaves a stale "No" behind
select public.beyond12_update(current_setting('b12.n1')::uuid, current_setting('b12.n1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000051', '{"post_assigned":"Gate 3"}'::jsonb, false);
select is((select no_guard_recalled::text || '/' || post_assigned from public.beyond_12_hours where id = current_setting('b12.n1')::uuid), 'false/Gate 3',
          'an update without the key clears it');
reset role;
select set_config('b12.n1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.n1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
-- FAILS IF saving the Initial again as "No" loses the answer
select public.beyond12_update(current_setting('b12.n1')::uuid, current_setting('b12.n1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000052', '{"no_guard_recalled":true}'::jsonb, false);
select is((select no_guard_recalled from public.beyond_12_hours where id = current_setting('b12.n1')::uuid), true, 'an update that says "No" again stores it');

-- FAILS IF "yes" or 1 is coerced into the answer "no guard was recalled" instead of being refused as a wrong format
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.said_no')::jsonb || '{"incident_date":"2027-01-08","no_guard_recalled":"yes"}', 'initial', 'c1210000-0000-4000-8000-000000000053') $$,
                 '22023', 'beyond12_file: a report value has the wrong format', 'a filing refuses "yes" as the answer');
select throws_ok($$ select public.beyond12_file('d1210000-0000-4000-8000-000000000001', current_setting('b12.said_no')::jsonb || '{"incident_date":"2027-01-09","no_guard_recalled":1}', 'initial', 'c1210000-0000-4000-8000-000000000054') $$,
                 '22023', 'beyond12_file: a report value has the wrong format', 'a filing refuses 1 as the answer');
reset role;
select set_config('b12.n1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12.n1')::uuid), true);
select set_config('b12.n1row', (select to_jsonb(b)::text from public.beyond_12_hours b where b.id = current_setting('b12.n1')::uuid), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1210000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_update(current_setting('b12.n1')::uuid, current_setting('b12.n1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000053', '{"post_assigned":"Gate 4","no_guard_recalled":"yes"}'::jsonb, false) $$,
                 '22023', 'beyond12_update: a report value has the wrong format', 'an update refuses "yes" as the answer');
select throws_ok($$ select public.beyond12_update(current_setting('b12.n1')::uuid, current_setting('b12.n1ts')::timestamptz, 'a1210000-0000-4000-8000-000000000054', '{"post_assigned":"Gate 4","no_guard_recalled":1}'::jsonb, false) $$,
                 '22023', 'beyond12_update: a report value has the wrong format', 'an update refuses 1 as the answer');
select is((select to_jsonb(b)::text from public.beyond_12_hours b where b.id = current_setting('b12.n1')::uuid), current_setting('b12.n1row'),
          '... and the stored report is unchanged');

-- ===== privileges ======================================================================================================
reset role;
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_file','beyond12_update','beyond12_acknowledge','beyond12_reopen','beyond12_search_guards')
      and not (p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))),
  null, 'every RPC is SECURITY DEFINER with a pinned search_path');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname like 'beyond12%'
      and (has_function_privilege('anon', p.oid, 'EXECUTE') or exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0))),
  null, 'no beyond12 function is executable by anon or PUBLIC');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_file','beyond12_update','beyond12_acknowledge','beyond12_reopen','beyond12_search_guards')
      and not has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  null, 'the five RPCs are executable by authenticated');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname like 'beyond12\_\_%' and has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  null, 'the private helpers (missing_final, inconsistent, caller_employee_id, actor, can_edit_section, writer, covers, active_statuses, guard_eligible, clean_report) are not executable by authenticated');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'beyond12\_\_%'), 10, 'the ten private helpers exist');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_file','beyond12_update','beyond12_acknowledge','beyond12_reopen','beyond12_search_guards')
      and has_function_privilege('service_role', p.oid, 'EXECUTE')),
  null, 'service_role cannot call the RPCs (they act as the signed-in user)');

select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname like 'beyond12\_\_%' and has_function_privilege('service_role', p.oid, 'EXECUTE')),
  null, 'the private helpers are not executable by service_role either');

select * from finish();
rollback;
