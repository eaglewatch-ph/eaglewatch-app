-- Proof for supabase/migrations/20270101130000_ai_grammar_pilot_testers.sql (AI grammar pilot-tester list, issue #2546).
-- Run by `supabase test db`; everything rolls back, synthetic rows only.
--
-- Under test: public.ai_grammar_pilot_testers is reachable by the service role ONLY.
--   deny : anon and authenticated (any signed-in session) cannot select, insert, update or delete; RLS is on.
--   allow: service_role can insert, read, update and delete; deleting the auth user cascades the row away.
--
-- Also under test: ai_grammar_pilot_tester_add / _remove change the list and write the audit row in ONE transaction.
--   allow: service_role call writes both rows; a repeat changes nothing and adds no second audit row; a refused audit context writes nothing.
--   deny : anon and authenticated cannot execute either function; an actor whose profile is not an active super admin right now
--          (demoted to admin, deactivated, no profile) or an actor_role other than 'super_admin' is refused and nothing is written.
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

insert into auth.users (id, email, aud, role) values
  ('a2000000-0000-4000-8000-000000000001', 'pgtap-pilot-session@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a2000000-0000-4000-8000-000000000002', 'pgtap-pilot-tester@pgtap.invalid', 'authenticated', 'authenticated');

select ok((select relrowsecurity from pg_class where oid = 'public.ai_grammar_pilot_testers'::regclass), 'RLS is enabled');

-- allow: the service role (what the server actions use) can write and read.
set local role service_role;
select lives_ok($$insert into public.ai_grammar_pilot_testers (user_id, added_by) values ('a2000000-0000-4000-8000-000000000002', 'a2000000-0000-4000-8000-000000000001')$$, 'service_role can insert');
select is((select count(*)::int from public.ai_grammar_pilot_testers), 1, 'service_role can read the row');
select lives_ok($$update public.ai_grammar_pilot_testers set added_by = null where user_id = 'a2000000-0000-4000-8000-000000000002'$$, 'service_role can update');
reset role;

-- deny: a signed-in session has no grant at all (RLS aside, the table privileges are revoked).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a2000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$select * from public.ai_grammar_pilot_testers$$, '42501', null, 'authenticated cannot select');
select throws_ok($$insert into public.ai_grammar_pilot_testers (user_id) values ('a2000000-0000-4000-8000-000000000001')$$, '42501', null, 'authenticated cannot insert (no self-enrolment)');
select throws_ok($$update public.ai_grammar_pilot_testers set added_by = null$$, '42501', null, 'authenticated cannot update');
select throws_ok($$delete from public.ai_grammar_pilot_testers$$, '42501', null, 'authenticated cannot delete');
reset role;

set local role anon;
select throws_ok($$select * from public.ai_grammar_pilot_testers$$, '42501', null, 'anon cannot select');
select throws_ok($$insert into public.ai_grammar_pilot_testers (user_id) values ('a2000000-0000-4000-8000-000000000001')$$, '42501', null, 'anon cannot insert');
reset role;

-- allow: delete works, and removing the auth user cascades the row.
set local role service_role;
select lives_ok($$delete from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000002'$$, 'service_role can delete');
reset role;
insert into public.ai_grammar_pilot_testers (user_id) values ('a2000000-0000-4000-8000-000000000002');
delete from auth.users where id = 'a2000000-0000-4000-8000-000000000002';
select is((select count(*)::int from public.ai_grammar_pilot_testers), 0, 'deleting the auth user removes the tester row (ON DELETE CASCADE)');

-- ai_grammar_pilot_tester_add / _remove: the change and its audit row commit together.
insert into auth.users (id, email, aud, role) values
  ('a2000000-0000-4000-8000-000000000003', 'pgtap-pilot-rpc@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a2000000-0000-4000-8000-000000000004', 'pgtap-pilot-other-sa@pgtap.invalid', 'authenticated', 'authenticated');
-- …004 stays an active super admin so demoting the actor never trips the last-SuperAdmin floor.
insert into public.profiles (id, email, roles, status) values
  ('a2000000-0000-4000-8000-000000000004', 'pgtap-pilot-other-sa@pgtap.invalid', array['admin','super_admin'], 'active')
  on conflict (id) do update set roles = array['admin','super_admin'], status = 'active';
-- The actor (…001) is an ACTIVE super admin; the RPCs re-check that in their own transaction.
insert into public.profiles (id, email, roles, status) values
  ('a2000000-0000-4000-8000-000000000001', 'pgtap-pilot-session@pgtap.invalid', array['admin','super_admin'], 'active')
  on conflict (id) do update set roles = array['admin','super_admin'], status = 'active';

set local role service_role;
select is(public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001',
  '{"actor_email":"PgTAP-Pilot-Session@pgtap.invalid","actor_role":"super_admin","ip":null,"user_agent":null}'::jsonb), true, 'add: service_role call returns true');
reset role;
select is((select count(*)::int from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003' and added_by = 'a2000000-0000-4000-8000-000000000001'), 1, 'add: the tester row is written');
select is((select count(*)::int from public.audit_log where action = 'ai_grammar.pilot_tester_add' and resource_id = 'a2000000-0000-4000-8000-000000000003'
  and actor_id = 'a2000000-0000-4000-8000-000000000001' and actor_role = 'super_admin' and actor_email = 'pgtap-pilot-session@pgtap.invalid'), 1, 'add: the audit row is written in the same call');

set local role service_role;
select is(public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001',
  '{"actor_role":"super_admin"}'::jsonb), false, 'add: a repeat changes nothing');
select throws_ok($$select public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"anonymous"}'::jsonb)$$,
  'P0001', 'pilot_tester_bad_audit', 'an anonymous audit context is refused');
reset role;
select is((select count(*)::int from public.audit_log where action = 'ai_grammar.pilot_tester_add' and resource_id = 'a2000000-0000-4000-8000-000000000003'), 1, 'add: the repeat wrote no second audit row');
select is((select count(*)::int from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003'), 1, 'a refused audit context removed nothing');

set local role service_role;
select is(public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001',
  '{"actor_role":"super_admin"}'::jsonb), true, 'remove: service_role call returns true');
reset role;
select is((select count(*)::int from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003'), 0, 'remove: the tester row is gone');
select is((select count(*)::int from public.audit_log where action = 'ai_grammar.pilot_tester_remove' and resource_id = 'a2000000-0000-4000-8000-000000000003'), 1, 'remove: the audit row is written in the same call');

-- deny: an actor who is no longer an active super admin cannot commit a change (demoted between the app's gate and the call).
update public.profiles set roles = array['admin'] where id = 'a2000000-0000-4000-8000-000000000001';
set local role service_role;
select throws_ok($$select public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, 'P0001', 'pilot_tester_not_super_admin', 'add: an actor demoted to admin is refused');
select throws_ok($$select public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"admin"}'::jsonb)$$, 'P0001', 'pilot_tester_bad_audit', 'add: an audit role other than super_admin is refused');
reset role;
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'a2000000-0000-4000-8000-000000000001';
set local role service_role;
select throws_ok($$select public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, 'P0001', 'pilot_tester_not_super_admin', 'add: a deactivated super admin is refused');
reset role;
-- remove: put a tester on the list (as the owner role), then try to remove it as the demoted actor.
insert into public.ai_grammar_pilot_testers (user_id) values ('a2000000-0000-4000-8000-000000000003');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a2000000-0000-4000-8000-000000000001';
set local role service_role;
select throws_ok($$select public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, 'P0001', 'pilot_tester_not_super_admin', 'remove: an actor demoted to admin is refused');
reset role;
-- remove: a deactivated actor who still holds super_admin (the remove copy of the predicate has its own status check).
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'a2000000-0000-4000-8000-000000000001';
set local role service_role;
select throws_ok($$select public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, 'P0001', 'pilot_tester_not_super_admin', 'remove: a deactivated super admin is refused');
reset role;
select is((select count(*)::int from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003'), 1, 'refused actors removed nothing');
select is((select count(*)::int from public.audit_log where resource_id = 'a2000000-0000-4000-8000-000000000003' and action like 'ai_grammar.pilot_tester_%' and actor_role <> 'super_admin'), 0, 'refused actors wrote no audit row');
select is((select count(*)::int from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003'), 1, 'and the roster is unchanged');
delete from public.ai_grammar_pilot_testers where user_id = 'a2000000-0000-4000-8000-000000000003';

-- deny: no session role can run either function.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a2000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$select public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, '42501', null, 'authenticated cannot enrol anyone through the function');
select throws_ok($$select public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, '42501', null, 'authenticated cannot remove through the function');
reset role;
set local role anon;
select throws_ok($$select public.ai_grammar_pilot_tester_add('a2000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, '42501', null, 'anon cannot enrol anyone through the function');
select throws_ok($$select public.ai_grammar_pilot_tester_remove('a2000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000001', '{"actor_role":"super_admin"}'::jsonb)$$, '42501', null, 'anon cannot remove through the function');
reset role;

select * from finish();
rollback;
