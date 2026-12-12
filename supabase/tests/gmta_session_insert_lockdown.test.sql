-- #3148 (migration 20270131100000_gmta_session_insert_lockdown): the movement status history (guard_movement_transition_audit) takes no session writes.
-- Real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
--   DENY  : an active supervisor, an admin-tier user and anon each get 42501 on a direct INSERT; the row count does not move
--   ALLOW : the DEFINER entry points (gm_review_movement approve, gm_revert_movement cancel) still write their audit row as a signed-in admin
--   CATALOG: no INSERT policy; authenticated / anon hold no INSERT / UPDATE / DELETE / TRUNCATE; authenticated keeps SELECT; service_role keeps INSERT
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into auth.users (id, email, aud, role) select ('b6b6b6b6-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-gmta' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(2, 4) n;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b6b6b6b6-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'b6b6b6b6-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'b6b6b6b6-0000-4000-8000-0000000000a4';
insert into public.clients (id, name) values ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP GMTA Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d6d6d6d6-0000-4000-8000-000000000001', 'pgTAP GMTA D1', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e6e6e6e6-0000-4000-8000-000000000001', 'guard', 'on_sick_leave', 'd6d6d6d6-0000-4000-8000-000000000001'),   -- applied sick leave (the revert)
  ('e6e6e6e6-0000-4000-8000-000000000002', 'guard', 'on_duty',       'd6d6d6d6-0000-4000-8000-000000000001');   -- pending sick leave (the approval)
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status) values
  ('b6b6b6b6-0000-4000-8000-000000000001', 'e6e6e6e6-0000-4000-8000-000000000001', 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01', 'acknowledged', 'b6b6b6b6-0000-4000-8000-0000000000a2', true, 'on_vacation_leave');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status) values
  ('b6b6b6b6-0000-4000-8000-000000000002', 'e6e6e6e6-0000-4000-8000-000000000002', 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01', 'pending', 'b6b6b6b6-0000-4000-8000-0000000000a2', false);

create temp table t_n(k text primary key, v int);
grant all on t_n to authenticated, anon;
create temp table t_r(k text primary key, v text);
grant all on t_r to authenticated, anon;
insert into t_n values ('before', (select count(*)::int from public.guard_movement_transition_audit));

-- ===== catalog ===================================================================================================================
-- catches: the INSERT policy left behind (or re-added) so a session grant restored by a later migration reopens the forgery
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'guard_movement_transition_audit' and cmd in ('INSERT', 'ALL')), 0, 'no INSERT policy on guard_movement_transition_audit');
-- catches: the grant revoked from authenticated but still standing for anon / PUBLIC, or UPDATE / DELETE / TRUNCATE left open
select ok(not has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'INSERT') and not has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'DELETE') and not has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'TRUNCATE'),
          'authenticated holds no INSERT / UPDATE / DELETE / TRUNCATE');
select ok(not has_table_privilege('anon', 'public.guard_movement_transition_audit', 'INSERT') and not has_table_privilege('anon', 'public.guard_movement_transition_audit', 'UPDATE')
          and not has_table_privilege('anon', 'public.guard_movement_transition_audit', 'DELETE') and not has_table_privilege('anon', 'public.guard_movement_transition_audit', 'TRUNCATE'),
          'anon holds no INSERT / UPDATE / DELETE / TRUNCATE');
-- catches: an over-broad revoke that takes SELECT too (the movement history panel would go dark) or the service role's write (crons and the e2e fixture)
select ok(has_table_privilege('authenticated', 'public.guard_movement_transition_audit', 'SELECT'), 'authenticated keeps SELECT (the history panel)');
select ok(has_table_privilege('service_role', 'public.guard_movement_transition_audit', 'SELECT') and has_table_privilege('service_role', 'public.guard_movement_transition_audit', 'INSERT'), 'service_role keeps SELECT and INSERT');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'guard_movement_transition_audit' and policyname in ('gmta_admin_supervisor_select', 'gmta_no_update', 'gmta_no_delete')), 3, 'the SELECT policy and the update / delete denials are kept');
-- catches: a column-level INSERT / UPDATE ACL surviving the table revoke
select is((select count(*)::int from pg_attribute a, aclexplode(a.attacl) x where a.attrelid = 'public.guard_movement_transition_audit'::regclass and a.attacl is not null and x.privilege_type in ('INSERT', 'UPDATE')
             and (x.grantee = 0 or pg_get_userbyid(x.grantee) in ('anon', 'authenticated'))), 0, 'no column-level INSERT / UPDATE grant for anon, authenticated or PUBLIC');

-- ===== DENY: a direct INSERT for any movement id =================================================================================
-- catches: an active supervisor / admin forging status history through the API for a movement they never touched (#3148)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$insert into public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
                   values ('b6b6b6b6-0000-4000-8000-000000000001', 'acknowledged', 'cancelled', 'b6b6b6b6-0000-4000-8000-0000000000a3', 'supervisor', 'forged')$$,
                 '42501', 'permission denied for table guard_movement_transition_audit', 'an active supervisor cannot INSERT a history row (own actor id)');
select throws_ok($$insert into public.guard_movement_transition_audit (movement_id, to_status, actor_role) values ('b6b6b6b6-0000-4000-8000-000000000001', 'cancelled', 'supervisor')$$,
                 '42501', 'permission denied for table guard_movement_transition_audit', 'an active supervisor cannot INSERT a history row (no actor id)');
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$insert into public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
                   values ('b6b6b6b6-0000-4000-8000-000000000002', 'pending', 'acknowledged', 'b6b6b6b6-0000-4000-8000-0000000000a2', 'admin', 'forged')$$,
                 '42501', 'permission denied for table guard_movement_transition_audit', 'an admin cannot INSERT a history row for a movement it never reviewed');
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select throws_ok($$insert into public.guard_movement_transition_audit (movement_id, to_status, actor_role) values ('b6b6b6b6-0000-4000-8000-000000000002', 'acknowledged', 'admin')$$,
                 '42501', 'permission denied for table guard_movement_transition_audit', 'a super-admin-tier user cannot INSERT a history row either');
-- the table still reads for them (a revoke that over-reached would 42501 here)
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = 'b6b6b6b6-0000-4000-8000-000000000001'), 0, 'an admin-tier session can still SELECT the history');
reset role;
set local role anon;
select set_config('request.jwt.claims', '', true);
select throws_ok($$insert into public.guard_movement_transition_audit (movement_id, to_status, actor_role) values ('b6b6b6b6-0000-4000-8000-000000000001', 'cancelled', 'admin')$$,
                 '42501', 'permission denied for table guard_movement_transition_audit', 'anon cannot INSERT a history row');
reset role;
select is((select count(*)::int from public.guard_movement_transition_audit), (select v from t_n where k = 'before'), 'no forged row was written (row count unchanged)');

-- ===== ALLOW: the DEFINER entry points still write their audit row ================================================================
-- catches: the revoke reaching the owner-run writers (a core that began to run as the caller) so every approval / cancel fails 42501 after the migration
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
insert into t_r values ('review', public.gm_review_movement(jsonb_build_object('id', 'b6b6b6b6-0000-4000-8000-000000000002', 'from', 'pending', 'to_status', 'acknowledged',
                          'expected_status', 'on_duty', 'expected_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000001'))::text);
insert into t_r values ('revert', public.gm_revert_movement(jsonb_build_object('id', 'b6b6b6b6-0000-4000-8000-000000000001', 'from', 'acknowledged', 'to_status', 'cancelled', 'reason', 'r',
                          'expected_movement', (select jsonb_build_object('movement_type', r.movement_type, 'detachment_id', r.detachment_id, 'borrowed_to_detachment_id', r.borrowed_to_detachment_id, 'guard_id', r.guard_id, 'applied_seq', r.applied_seq)
                                                  from public.guard_movement_reports r where r.id = 'b6b6b6b6-0000-4000-8000-000000000001')))::text);
reset role;
select ok((select v from t_r where k = 'review') like '%"status": "committed"%', 'gm_review_movement approves as an admin');
select is((select actor_id || '|' || actor_role || '|' || from_status || '|' || to_status from public.guard_movement_transition_audit where movement_id = 'b6b6b6b6-0000-4000-8000-000000000002'),
          'b6b6b6b6-0000-4000-8000-0000000000a2|admin|pending|acknowledged', 'the approval wrote its audit row with the real actor and the edge');
select ok((select v from t_r where k = 'revert') like '%"status": "committed"%', 'gm_revert_movement cancels as an admin');
select is((select actor_id || '|' || actor_role || '|' || from_status || '|' || to_status || '|' || reason from public.guard_movement_transition_audit where movement_id = 'b6b6b6b6-0000-4000-8000-000000000001'),
          'b6b6b6b6-0000-4000-8000-0000000000a2|admin|acknowledged|cancelled|r', 'the cancel wrote its audit row with the real actor and the edge');
select is((select count(*)::int from public.guard_movement_transition_audit), (select v from t_n where k = 'before') + 2, 'exactly the two legitimate rows were added');

select * from finish();
rollback;
