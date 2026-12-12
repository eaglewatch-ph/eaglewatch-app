-- RLS + constraint proof for public.sa_payroll_day_flags (A2 day reviews, PR 2), executed as the real session roles
-- (`set local role` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--   select : the DMC's own SA (primary login OR a linked login), or the admin tier; an inactive account reads nothing
--   writes : none for sessions (no policy AND no grant), not even for an admin - the server action writes with the service role
--   anon   : holds no privilege at all
--   data   : note 1-500 chars with at least one non-whitespace char, one OPEN flag per (dmc, day), cleared_by/cleared_at move together, cascade on DMC delete
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

insert into auth.users (id, email, aud, role) values
  ('f2a00000-0000-4000-8000-0000000000a1', 'pgtap-df-sa@pgtap.invalid',       'authenticated', 'authenticated'),
  ('f2a00000-0000-4000-8000-0000000000a2', 'pgtap-df-linked@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f2a00000-0000-4000-8000-0000000000a3', 'pgtap-df-other@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f2a00000-0000-4000-8000-0000000000a4', 'pgtap-df-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f2a00000-0000-4000-8000-0000000000a5', 'pgtap-df-inactive@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'
 where id in ('f2a00000-0000-4000-8000-0000000000a1', 'f2a00000-0000-4000-8000-0000000000a2', 'f2a00000-0000-4000-8000-0000000000a3');
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f2a00000-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['super_admin', 'admin'], status = 'inactive' where id = 'f2a00000-0000-4000-8000-0000000000a5';

-- E1: SA with a primary login (a1).  E2: SA reachable only through a linked login (a2).  E3: another SA (a3).
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f2e00000-0000-4000-8000-0000000000e1', 'sa', 'f2a00000-0000-4000-8000-0000000000a1', '{}'),
  ('f2e00000-0000-4000-8000-0000000000e2', 'sa', null, array['f2a00000-0000-4000-8000-0000000000a2']::uuid[]),
  ('f2e00000-0000-4000-8000-0000000000e3', 'sa', 'f2a00000-0000-4000-8000-0000000000a3', '{}');

insert into public.payroll_batches (batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values (2, 2, 16, 17, 20, true) on conflict (batch_number) do nothing;
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status)
select 'f2c00000-0000-4000-8000-000000000001', 'PGTAP-DF-1101', date '2026-11-01', date '2026-11-15', id, 'open'
from public.payroll_batches where batch_number = 2;
insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id, submitted_at) values
  ('f2d00000-0000-4000-8000-000000000001', 'f2e00000-0000-4000-8000-0000000000e1', 'f2c00000-0000-4000-8000-000000000001', now()),
  ('f2d00000-0000-4000-8000-000000000002', 'f2e00000-0000-4000-8000-0000000000e2', 'f2c00000-0000-4000-8000-000000000001', now()),
  ('f2d00000-0000-4000-8000-000000000003', 'f2e00000-0000-4000-8000-0000000000e3', 'f2c00000-0000-4000-8000-000000000001', now());

-- F1 open (SA1, 3 Nov), F2 open (SA2 linked, 4 Nov), F3 open (SA3, 5 Nov), F4 CLEARED (SA1, 6 Nov)
insert into public.sa_payroll_day_flags (id, dmc_id, work_date, note, flagged_by) values
  ('f2f00000-0000-4000-8000-000000000001', 'f2d00000-0000-4000-8000-000000000001', '2026-11-03', 'check the missing End', 'f2a00000-0000-4000-8000-0000000000a4'),
  ('f2f00000-0000-4000-8000-000000000002', 'f2d00000-0000-4000-8000-000000000002', '2026-11-04', 'linked login day',      'f2a00000-0000-4000-8000-0000000000a4'),
  ('f2f00000-0000-4000-8000-000000000003', 'f2d00000-0000-4000-8000-000000000003', '2026-11-05', 'other SA day',          'f2a00000-0000-4000-8000-0000000000a4');
insert into public.sa_payroll_day_flags (id, dmc_id, work_date, note, flagged_by, cleared_by, cleared_at) values
  ('f2f00000-0000-4000-8000-000000000004', 'f2d00000-0000-4000-8000-000000000001', '2026-11-06', 'cleared one', 'f2a00000-0000-4000-8000-0000000000a4',
   'f2a00000-0000-4000-8000-0000000000a4', now());

-- structure and grants (1-16)
select is((select relrowsecurity from pg_class where oid = 'public.sa_payroll_day_flags'::regclass), true, 'row level security is enabled');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'sa_payroll_day_flags'), 1, 'exactly one policy (no write policy)');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'sa_payroll_day_flags' and qual like '%is_admin_tier%'), 1, 'the policy uses the admin tier helper');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'sa_payroll_day_flags' and qual like '%''admin''%'), 0, 'the policy never names the literal admin role');
select ok(not has_table_privilege('anon', 'public.sa_payroll_day_flags', 'SELECT'), 'anon cannot SELECT');
select ok(not has_table_privilege('anon', 'public.sa_payroll_day_flags', 'INSERT'), 'anon cannot INSERT');
select ok(has_table_privilege('authenticated', 'public.sa_payroll_day_flags', 'SELECT'), 'authenticated can SELECT (RLS narrows it)');
select ok(not has_table_privilege('authenticated', 'public.sa_payroll_day_flags', 'INSERT'), 'authenticated cannot INSERT');
select ok(not has_table_privilege('authenticated', 'public.sa_payroll_day_flags', 'UPDATE'), 'authenticated cannot UPDATE');
select ok(not has_table_privilege('authenticated', 'public.sa_payroll_day_flags', 'DELETE'), 'authenticated cannot DELETE');
select ok(has_table_privilege('service_role', 'public.sa_payroll_day_flags', 'INSERT'), 'service_role can INSERT (the server action writes through it)');
select ok(has_table_privilege('service_role', 'public.sa_payroll_day_flags', 'SELECT') and has_table_privilege('service_role', 'public.sa_payroll_day_flags', 'UPDATE')
          and has_table_privilege('service_role', 'public.sa_payroll_day_flags', 'DELETE'), 'service_role holds SELECT, UPDATE and DELETE');
select ok(not has_table_privilege('service_role', 'public.sa_payroll_day_flags', 'TRUNCATE'), 'service_role lacks TRUNCATE (four verbs only, not ALL)');
-- the optional-kinds replacement keeps the pinned search_path and the closed EXECUTE (hard rules h28 / h33)
select ok((select p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = 'public.optional_notification_kinds()'::regprocedure), 'optional_notification_kinds keeps its pinned search_path (public, pg_temp)');
select ok(not has_function_privilege('anon', 'public.optional_notification_kinds()', 'EXECUTE'), 'anon cannot execute optional_notification_kinds');
select ok(has_function_privilege('authenticated', 'public.optional_notification_kinds()', 'EXECUTE'), 'authenticated can execute optional_notification_kinds');

-- the DMC's own SA, primary login (17-21)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f2a00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_payroll_day_flags), 2, 'the SA reads their own open and cleared flags');
select is((select count(*)::int from public.sa_payroll_day_flags where id in ('f2f00000-0000-4000-8000-000000000002', 'f2f00000-0000-4000-8000-000000000003')), 0, 'the SA reads no other SA''s flag');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-07', 'x', 'f2a00000-0000-4000-8000-0000000000a1') $$, '42501', null, 'the SA cannot insert a flag');
select throws_ok($$ update public.sa_payroll_day_flags set note = 'edited' $$, '42501', null, 'the SA cannot update a flag');
select throws_ok($$ delete from public.sa_payroll_day_flags $$, '42501', null, 'the SA cannot delete a flag');

-- linked login and another SA (22-23)
select set_config('request.jwt.claims', '{"sub":"f2a00000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq($$ select id from public.sa_payroll_day_flags $$, $$ values ('f2f00000-0000-4000-8000-000000000002'::uuid) $$, 'a linked login reads exactly its SA''s flag');
select set_config('request.jwt.claims', '{"sub":"f2a00000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select results_eq($$ select id from public.sa_payroll_day_flags $$, $$ values ('f2f00000-0000-4000-8000-000000000003'::uuid) $$, 'another SA reads exactly their own flag');

-- admin tier and an inactive admin (24-26)
select set_config('request.jwt.claims', '{"sub":"f2a00000-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_payroll_day_flags), 4, 'the admin tier reads every flag');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-07', 'x', 'f2a00000-0000-4000-8000-0000000000a4') $$, '42501', null, 'even an admin cannot insert from a session');
select set_config('request.jwt.claims', '{"sub":"f2a00000-0000-4000-8000-0000000000a5","role":"authenticated"}', true);
select is_empty($$ select 1 from public.sa_payroll_day_flags $$, 'an inactive admin reads nothing');

-- anon (27)
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select 1 from public.sa_payroll_day_flags $$, '42501', null, 'anon is refused at the grant');

-- constraints, as the privileged connection (28-36)
reset role;
select set_config('request.jwt.claims', '', true);
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-08', '', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23514', null, 'an empty note is refused');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-08', repeat('x', 501), 'f2a00000-0000-4000-8000-0000000000a4') $$, '23514', null, 'a 501-character note is refused');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-08', '   ', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23514', null, 'a blank note is refused');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-08', E'\n\t', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23514', null, 'a note of only newline and tab is refused');
select lives_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-10', repeat('x', 500), 'f2a00000-0000-4000-8000-0000000000a4') $$, 'a 500-character note is accepted');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-03', 'again', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23505', null, 'a second OPEN flag on the same day is refused');
select lives_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-06', 'flag again after clearing', 'f2a00000-0000-4000-8000-0000000000a4') $$, 'a day whose flag was cleared can be flagged again');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by, cleared_by) values ('f2d00000-0000-4000-8000-000000000001', '2026-11-11', 'half cleared', 'f2a00000-0000-4000-8000-0000000000a4', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23514', null, 'cleared_by without cleared_at is refused');
select throws_ok($$ insert into public.sa_payroll_day_flags (dmc_id, work_date, note, flagged_by) values ('f2d00000-0000-4000-8000-0000000000ff', '2026-11-12', 'no such dmc', 'f2a00000-0000-4000-8000-0000000000a4') $$, '23503', null, 'a flag needs a real DMC');

-- cascade (37-38)
select is((select count(*)::int from public.sa_payroll_day_flags where dmc_id = 'f2d00000-0000-4000-8000-000000000003'), 1, 'DMC 3 has its flag before the delete');
delete from public.sa_payroll_dmcs where id = 'f2d00000-0000-4000-8000-000000000003';
select is((select count(*)::int from public.sa_payroll_day_flags where dmc_id = 'f2d00000-0000-4000-8000-000000000003'), 0, 'deleting the DMC removes its flags');

-- PR 1's sa_payroll_day_reviews: this migration narrows service_role to the four verbs (39-40)
select is((select string_agg(x.privilege_type, ',' order by x.privilege_type)
             from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
            where c.oid = 'public.sa_payroll_day_reviews'::regclass and x.grantee = 'service_role'::regrole::oid),
          'DELETE,INSERT,SELECT,UPDATE', 'service_role holds exactly SELECT/INSERT/UPDATE/DELETE on sa_payroll_day_reviews');
select ok(not has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'TRUNCATE')
          and not has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'TRIGGER')
          and not has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'REFERENCES'), 'service_role lacks TRUNCATE, TRIGGER and REFERENCES on sa_payroll_day_reviews');

select * from finish();
rollback;
