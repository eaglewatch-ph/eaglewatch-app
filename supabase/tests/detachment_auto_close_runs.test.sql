-- detachment_auto_close_runs (auto-close PR 2b step 10): admin-tier read, service_role insert only, checks. Real roles; synthetic ids only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

insert into auth.users (id, email, aud, role) values
  ('b4b4b4b4-0000-4000-8000-0000000000a1', 'pgtap-run-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('b4b4b4b4-0000-4000-8000-0000000000a2', 'pgtap-run-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b4b4b4b4-0000-4000-8000-0000000000a3', 'pgtap-run-plain@pgtap.invalid',          'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'b4b4b4b4-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'b4b4b4b4-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active'   where id = 'b4b4b4b4-0000-4000-8000-0000000000a3';

select has_table('public', 'detachment_auto_close_runs', 'the runs table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.detachment_auto_close_runs'::regclass), 'RLS is on');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ insert into public.detachment_auto_close_runs (run_date, closed_count, held_count, held_by_reason, failures) values (current_date, 2, 3, '{"grace":2,"guards_posted":1}', 0) $$, 'service_role can INSERT a run');
select lives_ok($$ insert into public.detachment_auto_close_runs (run_date, skipped) values (current_date, 'disabled') $$, 'a switched-off run is recorded with skipped = disabled');
select throws_ok($$ insert into public.detachment_auto_close_runs (run_date, skipped) values (current_date, 'weird') $$, '23514', null, 'skipped only accepts disabled');
select throws_ok($$ insert into public.detachment_auto_close_runs (run_date, closed_count) values (current_date, -1) $$, '23514', null, 'counts cannot be negative');
select throws_ok($$ insert into public.detachment_auto_close_runs (run_date, held_by_reason) values (current_date, '[1]') $$, '23514', null, 'held_by_reason must be an object');
select throws_ok($$ update public.detachment_auto_close_runs set failures = 1 $$, '42501', null, 'service_role cannot UPDATE');
select throws_ok($$ delete from public.detachment_auto_close_runs $$, '42501', null, 'service_role cannot DELETE');
select is((select count(*) from public.detachment_auto_close_runs), 2::bigint, 'service_role reads both runs');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b4b4b4b4-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_close_runs), 2::bigint, 'an active admin reads every run');
select throws_ok($$ insert into public.detachment_auto_close_runs (run_date) values (current_date) $$, '42501', null, 'an admin session cannot INSERT');
select throws_ok($$ update public.detachment_auto_close_runs set failures = 9 $$, '42501', null, 'an admin session cannot UPDATE');
select throws_ok($$ delete from public.detachment_auto_close_runs $$, '42501', null, 'an admin session cannot DELETE');
select set_config('request.jwt.claims', '{"sub":"b4b4b4b4-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_close_runs), 0::bigint, 'an INACTIVE admin reads nothing');
select set_config('request.jwt.claims', '{"sub":"b4b4b4b4-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_close_runs), 0::bigint, 'an ordinary signed-in user reads nothing');
reset role;

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select count(*) from public.detachment_auto_close_runs $$, '42501', null, 'anon is denied');
select throws_ok($$ insert into public.detachment_auto_close_runs (run_date) values (current_date) $$, '42501', null, 'anon cannot INSERT');
reset role;

select * from finish();
rollback;
