-- Proof for public.gm_file_movement_if_unassigned(jsonb) (#1778, R1-B1; migration 20261128100000_closed_store_batch_paths.sql, section 5): step (b) of
-- "Reassign to an open store". After step (a) restored the guard WITHOUT a store, the filing must go through only if, under the guard's row lock, the guard
-- still has the restored status AND still has no store. Executed as the REAL session roles on the replayed schema. Run by `supabase test db`.
--
--   1. shape and ACL: SECURITY INVOKER, both SETs, EXECUTE for authenticated only (service_role / anon / PUBLIC revoked)
--   2. allowed: expected status matches and the guard has no store -> committed, assignment order filed, guard on_duty at the picked store
--   3. conflict, status changed (suspended meanwhile): nothing written
--   4. conflict, a store was set meanwhile (reason store_set): nothing written, the other admin's store is kept
--   5. refusals: a non-admin (42501), a malformed payload (22023), a missing guard (P0002)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(23);

insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-gmu-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000c1', 'pgtap-gmu-super@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000c1';
insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP GMU Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP GMU Open A', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP GMU Open B', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');

create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.st(n int) returns text language sql as $f$ select coalesce(status, '-') || '|' || coalesce(detachment_id::text, 'null') from public.employees where id = pg_temp.g(n) $f$;
create function pg_temp.mvs(n int) returns int language sql as $f$ select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(n) $f$;
-- the payload step (b) sends: an assignment order to store B for guard n, expecting status p_expected
create function pg_temp.p(n int, p_expected text) returns jsonb language sql as $f$
  select jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', 'assignment_order',
                                   'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000002', 'effective_date', '2026-11-14'), 'expected_status', p_expected)
$f$;
create function pg_temp.call(p jsonb) returns jsonb language plpgsql as $f$
begin return public.gm_file_movement_if_unassigned(p); exception when others then return jsonb_build_object('sqlstate', sqlstate); end $f$;
create function pg_temp.as_user(u text) returns void language sql as $f$ select set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true) $f$;

-- guards: 1 = restored w/o store (on_duty, null store); 2 = suspended meanwhile; 3 = another admin set store A meanwhile; 4 = restored suspended w/o store;
-- 5 = non-admin attempt; 6 = malformed payload target
insert into public.employees (id, employee_type, status, detachment_id) values
  (pg_temp.g(1), 'guard', 'on_duty', null),
  (pg_temp.g(2), 'guard', 'suspended', null),
  (pg_temp.g(3), 'guard', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001'),
  (pg_temp.g(4), 'guard', 'reserve', null),
  (pg_temp.g(5), 'guard', 'on_duty', null);

-- shape
select is((select prosecdef from pg_proc where oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure), true, 'SECURITY DEFINER (the Deployment gate is _gm_require)');
select is((select proconfig from pg_proc where oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure), array['search_path=public, pg_temp', 'lock_timeout=5s'], 'same SETs as gm_file_movement');
select is((select proconfig from pg_proc where oid = 'public.gm_file_movement(jsonb)'::regprocedure), (select proconfig from pg_proc where oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure), 'identical proconfig to gm_file_movement');
select is(has_function_privilege('authenticated', 'public.gm_file_movement_if_unassigned(jsonb)', 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', 'public.gm_file_movement_if_unassigned(jsonb)', 'EXECUTE')
          or has_function_privilege('anon', 'public.gm_file_movement_if_unassigned(jsonb)', 'EXECUTE'), false, 'service_role and anon cannot');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
            where p.oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure and x.grantee = 0), 0, 'nothing for PUBLIC');

-- admin
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values
  ('ok',       pg_temp.call(pg_temp.p(1, 'on_duty'))),
  ('status',   pg_temp.call(pg_temp.p(2, 'on_duty'))),     -- restored on_duty, suspended meanwhile
  ('store',    pg_temp.call(pg_temp.p(3, 'on_duty'))),     -- another admin assigned store A meanwhile
  ('ok2',      pg_temp.call(pg_temp.p(4, 'reserve'))),     -- the expected status is whatever step (a) restored
  ('badshape', pg_temp.call('{"row":{"guard_id":"x"}}'::jsonb)),
  ('noguard',  pg_temp.call(jsonb_build_object('row', jsonb_build_object('guard_id', 'e8e8e8e8-0000-4000-8000-0000000000ff', 'movement_type', 'assignment_order',
                 'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000002', 'effective_date', '2026-11-14'), 'expected_status', 'on_duty')));
reset role;

select is((select reply->>'status' from t_r where k = 'ok'), 'committed', 'allowed: status matches and no store -> committed');
select is(pg_temp.st(1) || ' / ' || pg_temp.mvs(1), 'on_duty|d8d8d8d8-0000-4000-8000-000000000002 / 1', 'allowed: assignment order filed, guard on_duty at the picked store');
select is((select reply from t_r where k = 'status'), '{"status":"conflict","current_status":"suspended"}'::jsonb, 'status changed meanwhile: conflict with the current status');
select is(pg_temp.st(2) || ' / ' || pg_temp.mvs(2), 'suspended|null / 0', 'status changed: NOTHING written (still suspended, no store, no movement)');
select is((select reply from t_r where k = 'store'), '{"status":"conflict","reason":"store_set","current_status":"on_duty"}'::jsonb, 'a store was set meanwhile: conflict store_set');
select is(pg_temp.st(3) || ' / ' || pg_temp.mvs(3), 'on_duty|d8d8d8d8-0000-4000-8000-000000000001 / 0', 'store set: the other admin''s store is KEPT, no movement filed');
select is((select reply->>'status' from t_r where k = 'ok2'), 'committed', 'a non-on_duty restored status is compared as given');
select is((select reply from t_r where k = 'badshape'), '{"sqlstate":"22023"}'::jsonb, 'a payload without expected_status / full row: 22023');
select is((select reply from t_r where k = 'noguard'), '{"sqlstate":"P0002"}'::jsonb, 'a missing guard: P0002');

-- non-admin
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000c1');
insert into t_r values ('super', pg_temp.call(pg_temp.p(5, 'on_duty')));
reset role;
select is((select reply from t_r where k = 'super'), '{"sqlstate":"42501"}'::jsonb, 'a supervisor is refused (42501) before any lock');
select is(pg_temp.st(5) || ' / ' || pg_temp.mvs(5), 'on_duty|null / 0', 'and nothing is written');
select set_config('request.jwt.claims', '', true);   -- claims outlive `reset role`: clear the supervisor's so the call below really has no auth.uid()
select is(pg_temp.call(pg_temp.p(5, 'on_duty')), '{"sqlstate":"42501"}'::jsonb, 'no claims at all (no auth.uid): refused');

-- #2900 PR 5: the Deployment gate and the blocking-tag refusal (#3285) behind the "Reassign to an open store" wrapper
insert into auth.users (id, email, aud, role) values ('a8a8a8a8-0000-4000-8000-0000000000d2', 'pgtap-gmu-readonly@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000d2';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write');
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(7), 'guard', 'on_duty', null), (pg_temp.g(8), 'guard', 'on_duty', null);
insert into public.non_conforming_tags (id, employee_id, label_id, blocks_assignment_orders, tagged_by)
  values ('a8a8a8a8-0000-4000-8000-0000000000f9', pg_temp.g(8), (select id from public.non_conforming_tag_labels order by sort_order, id limit 1), true, 'a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000d2');
insert into t_r values ('ro', pg_temp.call(pg_temp.p(7, 'on_duty')));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values ('tag', pg_temp.call(pg_temp.p(8, 'on_duty')));
reset role;
select is((select reply from t_r where k = 'ro'), '{"sqlstate":"42501"}'::jsonb, 'PR 5: a Deployment-read-only admin is refused (42501) (catches a wrapper that checks only the admin tier)');
select is(pg_temp.st(7) || ' / ' || pg_temp.mvs(7), 'on_duty|null / 0', 'PR 5: the refused filing wrote nothing');
select is((select reply from t_r where k = 'tag'), '{"sqlstate":"22023"}'::jsonb, '#3285: an assignment order for a guard with an unresolved blocking tag is refused (22023)');
select is(pg_temp.st(8) || ' / ' || pg_temp.mvs(8), 'on_duty|null / 0', '#3285: the refused order wrote no row and gave no store');
update public.non_conforming_tags set resolved_at = now(), resolved_by = 'a8a8a8a8-0000-4000-8000-0000000000a1' where id = 'a8a8a8a8-0000-4000-8000-0000000000f9';
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values ('tag_resolved', pg_temp.call(pg_temp.p(8, 'on_duty')));
reset role;
select is((select reply->>'status' from t_r where k = 'tag_resolved'), 'committed', '#3285: the same guard files once the tag is resolved');

select * from finish();
rollback;
