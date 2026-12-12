-- Proof for the HR posting RPCs and the reseed list of the expired-licence duty block (migration 20261227100100_licence_posting_wired_paths.sql,
-- plan docs/superpowers/plans/2026-11-17-licence-duty-block.md Task 3, steps 4-6), executed as the REAL session roles. Run by `supabase test db`.
--
--   1. hr_apply_employee_posting: allow (Deployment editor + reason) and deny (restricted admin, supervisor, empty reason, stale expected values);
--      an off-duty move never needs a reason; a status-only patch never writes the store; report mode labels the path
--   2. hr_create_employee_v2 (the app's create since #2900 PR 7; 20270128100100 revokes the old hr_create_employee): allowed with a reason (expired and NULL date), refused without, unchanged in report, 23505 propagates
--   3. _reseed_employees_run: 201 NULL-date guards put on duty in enforce do not raise and are ALL returned; the bulk grant does not outlive the call;
--      two sheet rows that resolve to ONE expired-licence guard are listed and counted once (#2533)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(36);

-- an open synthetic import run for the apply calls below: an apply is tracked and dated (export day = the run's day)
create temp table t_apply_run (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((now() at time zone 'Asia/Manila')::date, now()) returning run_id, run_day)
  insert into t_apply_run select run_id, run_day from r;

insert into auth.users (id, email, aud, role) values
  ('a9a9a9a9-0000-4000-8000-0000000000a1', 'pgtap-lhp-editor@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a9a9a9a9-0000-4000-8000-0000000000a2', 'pgtap-lhp-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a9a9a9a9-0000-4000-8000-0000000000a3', 'pgtap-lhp-supervisor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-0000000000a3';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP LHP Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000001', 'pgTAP LHP D1', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000002', 'pgTAP LHP D2', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns date language sql stable as $f$ select public.licence_posting_today() + n $f$;
create function pg_temp.mk(n int, p_status text, p_det uuid, p_exp date) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) values (pg_temp.g(n), 'guard', p_status, p_det, case when p_status = 'on_duty' then pg_temp.d(100) else p_exp end);
  update public.employees set license_expiry_date = p_exp where id = pg_temp.g(n);
end $f$;
create function pg_temp.ev(p_emp uuid, p_outcome text) returns int language sql as $f$ select count(*)::int from public.licence_posting_events where employee_id = p_emp and outcome = p_outcome $f$;
create function pg_temp.as_user(p_uid text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true); end $f$;
-- the HR call; a raise becomes {"sqlstate": ...}
create function pg_temp.hr(p_n int, p_patch jsonb, p_cs text, p_cd uuid, p_reason text default null) returns jsonb language plpgsql as $f$
begin
  return public.hr_apply_employee_posting(pg_temp.g(p_n), p_patch, jsonb_build_object('status', p_cs, 'detachment_id', p_cd), p_reason);
exception when others then return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.cr(p_row jsonb, p_reason text default null) returns jsonb language plpgsql as $f$
begin
  return public.hr_create_employee_v3(p_row, p_reason, gen_random_uuid());   -- v2 is owner-only since #3383 file B
exception when others then return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role;

update public.licence_posting_settings set mode = 'enforce' where id;

-- ======================================================================================================================
-- 1. hr_apply_employee_posting
-- ======================================================================================================================
select pg_temp.mk(1, 'reserve', null, pg_temp.d(-5));      -- expired
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_r values ('a', pg_temp.hr(1, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null));
insert into t_r values ('b', pg_temp.hr(1, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null, 'a reason from a restricted admin'));
reset role;
select is((select reply->>'status' from t_r where k = 'a'), 'licence_blocked', 'HR deny: reserve -> on_duty without a reason returns licence_blocked');
select is((select reply->>'status' from t_r where k = 'b'), 'licence_blocked', 'HR deny: a Deployment-restricted admin''s reason changes nothing');
select is((select status from public.employees where id = pg_temp.g(1)), 'reserve', 'HR deny: nothing was written');
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a3');
set local role authenticated;
insert into t_r values ('c', pg_temp.hr(1, '{"status":"on_duty"}', 'reserve', null, 'supervisor reason'));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'c'), '42501', 'HR deny: a supervisor is not authorized at all (42501)');
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('d', pg_temp.hr(1, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null, '   '));
insert into t_r values ('e', pg_temp.hr(1, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null, repeat('x', 501)));
reset role;
select is((select count(*)::int from t_r where k in ('d', 'e') and reply->>'status' = 'licence_blocked' and (reply->>'can_override')::boolean), 2, 'HR deny: an empty and a 501-character reason from the editor are refused (can_override true)');
set local role authenticated;
insert into t_r values ('f', pg_temp.hr(1, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null, 'urgent cover, verified'));
reset role;
select is((select reply->>'status' from t_r where k = 'f'), 'committed', 'HR allow: the Deployment editor with a reason posts the expired person');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'HR allow: they are on duty');
select is(pg_temp.ev(pg_temp.g(1), 'overridden'), 1, 'HR allow: one overridden event');
-- off-duty moves never need a reason
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_r values ('g', pg_temp.hr(1, '{"status":"reserve"}', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'));
reset role;
select is((select reply->>'status' from t_r where k = 'g'), 'committed', 'HR: on_duty -> reserve for an expired person needs no reason (an off-duty move is never blocked)');
select pg_temp.mk(2, 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001', pg_temp.d(-5));
set local role authenticated;
insert into t_r values ('h', pg_temp.hr(2, '{"detachment_id":null}', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'));
insert into t_r values ('i', pg_temp.hr(2, '{"status":"on_duty"}', 'on_duty', null));
reset role;
select is((select reply->>'status' from t_r where k = 'h'), 'committed', 'HR: store -> NULL passes without a reason (D2)');
select is((select reply->>'status' from t_r where k = 'i'), 'committed', 'HR: a save whose status equals the stored one passes');
-- stale expected values and the status-only patch
select pg_temp.mk(3, 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001', pg_temp.d(100));
update public.employees set detachment_id = 'd9d9d9d9-0000-4000-8000-000000000002' where id = pg_temp.g(3);   -- a concurrent transfer A -> B committed in between
set local role authenticated;
insert into t_r values ('j', pg_temp.hr(3, '{"status":"on_duty"}', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'));
reset role;
select is((select reply->>'status' from t_r where k = 'j'), 'conflict', 'HR: stale expected values return conflict');
select is((select detachment_id::text from public.employees where id = pg_temp.g(3)), 'd9d9d9d9-0000-4000-8000-000000000002', 'HR: the concurrent transfer is not overwritten (a status-only patch never writes the store)');
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a2');
set local role authenticated;
select throws_ok($$select public.hr_apply_employee_posting(pg_temp.g(3), '{"status":"on_duty","licence":"x"}', '{"status":"on_duty","detachment_id":null}', null)$$, '22023', null, 'HR: a patch key outside status / detachment_id is refused');
select throws_ok($$select public.hr_apply_employee_posting(pg_temp.g(3), '{"status":"on_duty"}', '{"status":"on_duty"}', null)$$, '22023', null, 'HR: expected MUST carry both stored values');
reset role;
-- report mode: the label names the path, not 'trigger'
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.mk(4, 'reserve', null, pg_temp.d(-5));
set local role authenticated;
insert into t_r values ('k', pg_temp.hr(4, '{"status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'reserve', null));
reset role;
select is((select reply->>'status' from t_r where k = 'k'), 'committed', 'HR report: the posting is committed');
select is((select path from public.licence_posting_events where employee_id = pg_temp.g(4) and outcome = 'would_block'), 'hr_apply_employee_posting', 'HR report: would_block carries path = hr_apply_employee_posting (an HR path is not read as unwired)');
update public.licence_posting_settings set mode = 'enforce' where id;

-- ======================================================================================================================
-- 2. hr_create_employee_v2
-- ======================================================================================================================
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_r values ('m', pg_temp.cr('{"employee_type":"guard","guard_code":"LHP-9001","full_name":"Lhp, Nine","status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}'));
reset role;
select is((select reply->>'status' from t_r where k = 'm'), 'licence_blocked', 'create deny: an on-duty create with no licence date is refused without a reason');
select is((select count(*)::int from public.employees where guard_code = 'LHP-9001'), 0, 'create deny: nothing inserted');
select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('n', pg_temp.cr('{"employee_type":"guard","guard_code":"LHP-9001","full_name":"Lhp, Nine","status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}', 'verified paper licence'));
insert into t_r values ('o', pg_temp.cr('{"employee_type":"guard","guard_code":"LHP-9002","full_name":"Lhp, Ten","status":"reserve"}'));
insert into t_r values ('p', pg_temp.cr('{"employee_type":"guard","guard_code":"LHP-9001","full_name":"Dup, Code","status":"reserve"}'));
insert into t_r values ('q', pg_temp.cr('{"employee_type":"guard","bogus_column":"x"}'));
reset role;
select is((select reply->>'status' from t_r where k = 'n'), 'committed', 'create allow: the editor with a reason creates an on-duty guard with no licence date');
select is(pg_temp.ev((select (reply->>'id')::uuid from t_r where k = 'n'), 'overridden'), 1, 'create allow: one overridden event for the new person');
select is((select reply->>'status' from t_r where k = 'o'), 'committed', 'create: a non-posted create needs no reason');
select is((select reply->>'sqlstate' from t_r where k = 'p'), '23505', 'create: a duplicate guard code still raises 23505 (friendlyEmployeeError unchanged)');
select is((select reply->>'sqlstate' from t_r where k = 'q'), '22023', 'create: an unknown column is refused');
update public.licence_posting_settings set mode = 'report' where id;
set local role authenticated;
insert into t_r values ('r', pg_temp.cr('{"employee_type":"guard","guard_code":"LHP-9003","full_name":"Lhp, Eleven","status":"on_duty","detachment_id":"d9d9d9d9-0000-4000-8000-000000000001"}'));
reset role;
select is((select reply->>'status' from t_r where k = 'r'), 'committed', 'create report: allowed unchanged');
select is((select path from public.licence_posting_events where employee_id = (select (reply->>'id')::uuid from t_r where k = 'r') and outcome = 'would_block'), 'hr_create_employee', 'create report: would_block carries path = hr_create_employee');
update public.licence_posting_settings set mode = 'enforce' where id;
select is(has_function_privilege('anon', 'public.hr_create_employee(jsonb,text)', 'EXECUTE') or has_function_privilege('anon', 'public.hr_create_employee_v2(jsonb,text)', 'EXECUTE') or has_function_privilege('anon', 'public.hr_apply_employee_posting(uuid,jsonb,jsonb,text)', 'EXECUTE'), false, 'ACL: anon cannot call the HR RPCs');

-- ======================================================================================================================
-- 3. the reseed: 201 NULL-date guards put on duty in enforce do not raise and are ALL listed
-- ======================================================================================================================
create temp table t_res as
select public._reseed_employees_run(
  (select jsonb_agg(jsonb_build_object('guard_code', 'LHR-' || lpad(i::text, 4, '0'), 'name', 'lhr' || i || ', pgtap', 'status', 'on_duty', 'detachment_id', 'd9d9d9d9-0000-4000-8000-000000000001')) from generate_series(1, 201) i),
  true, (select d from t_apply_run), (select id from t_apply_run)) as r;
select is((select (r->>'licence_blocked_total')::int from t_res), 201, 'reseed: the run does not raise and counts all 201 NULL-date guards put on duty');
select is((select jsonb_array_length(r->'licence_blocked_on_duty') from t_res), 201, 'reseed: the list is COMPLETE (no silent truncation)');
select is((select count(distinct e.id)::int from jsonb_array_elements((select r->'licence_blocked_on_duty' from t_res)) x
             join public.employees e on e.id = (x->>'employee_id')::uuid and e.guard_code = x->>'guard_code' and e.guard_code like 'LHR-%'), 201,
  'reseed (#3166): the entry of each guard the run inserted carries that new guard''s own employee id (201 distinct ids)');
select is((select count(*)::int from public.employees where guard_code like 'LHR-%' and status = 'on_duty'), 201, 'reseed: the 201 are on duty');
select is((select count(*)::int from public.licence_posting_grants where kind = 'bulk'), 0, 'reseed: the bulk grant is gone after the call');
select pg_temp.mk(5, 'reserve', null, pg_temp.d(-5));
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(5)$$, 'EWL01', null, 'reseed: an UPDATE of an expired guard right after the call raises (the bulk grant was not left behind)');

-- two sheet rows resolving to ONE matched employee (same guard code twice) with an expired licence: one person, one list entry, total 1 (#2533)
-- the first call left its ON COMMIT DROP temp tables behind (one transaction)
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select pg_temp.mk(6, 'reserve', null, pg_temp.d(-5));
update public.employees set guard_code = 'LHD-0001', first_name = 'Dup', last_name = 'Twice' where id = pg_temp.g(6);
create temp table t_dup as
select public._reseed_employees_run(
  jsonb_build_array(
    jsonb_build_object('guard_code', 'LHD-0001', 'status', 'on_duty', 'detachment_id', 'd9d9d9d9-0000-4000-8000-000000000001'),
    jsonb_build_object('guard_code', 'LHD-0001', 'status', 'on_duty', 'detachment_id', 'd9d9d9d9-0000-4000-8000-000000000001')),
  true, (select d from t_apply_run), (select id from t_apply_run)) as r;
select is((select (r->>'licence_blocked_total')::int from t_dup), 1, 'reseed: two sheet rows resolving to one expired-licence guard count once (licence_blocked_total = 1)');
select is((select jsonb_array_length(r->'licence_blocked_on_duty') from t_dup), 1, 'reseed: the same guard is listed once, not once per sheet row');
select is((select (r->'licence_blocked_on_duty'->0->>'employee_id')::uuid from t_dup), pg_temp.g(6), 'reseed (#3166): the entry of a matched guard carries its employee id, so the runner tells namesakes apart exactly');

select * from finish();
rollback;
