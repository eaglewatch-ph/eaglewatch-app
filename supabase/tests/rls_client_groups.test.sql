-- RLS + RPC proof for Client IDs and Client Groups (spec 2026-10-19-client-ids-groups-design.md §2, §7), executed as the
-- real session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--   client_groups select : every ACTIVE signed-in user (same as clients)
--   client_groups writes : active admin tier only; sessions may write only `name` (column grants)
--   clients.client_number: unique (deferrable), > 0; client_group_id ON DELETE SET NULL
--   import_client_identifiers: INVOKER, atomic, stale-checked, admin-tier-but-not-literal-admin is refused by the row count
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(104);

insert into auth.users (id, email, aud, role) values
  ('c1c1c1c1-0000-4000-8000-0000000000a1', 'pgtap-cg-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000a2', 'pgtap-cg-admin2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000d1', 'pgtap-cg-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000b1', 'pgtap-cg-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000e1', 'pgtap-cg-dm@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000f1', 'pgtap-cg-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c1c1c1c1-0000-4000-8000-0000000000c1', 'pgtap-cg-viewonly@pgtap.invalid', 'authenticated', 'authenticated');
-- a1 / a2 carry a classification with no Clients restriction: since #2798 the clients write policies need the Clients edit right, and an admin with no classification has none.
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'c1c1c1c1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'c1c1c1c1-0000-4000-8000-0000000000a2';
-- c1: an active admin whose classification may only VIEW Clients ('write' restriction): the groups' write policies must refuse it too (#2798)
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = 'c1c1c1c1-0000-4000-8000-0000000000c1';
delete from public.admin_section_restrictions where section_key = 'clients';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'clients', 'write');
update public.profiles set roles = array['guard'], status = 'active'   where id = 'c1c1c1c1-0000-4000-8000-0000000000d1';
update public.profiles set roles = array['guard', 'sa'], status = 'active' where id = 'c1c1c1c1-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'c1c1c1c1-0000-4000-8000-0000000000f1';
-- Same trick as rls_detachment_shift_audit_reviews.test.sql: drop the elevated-implies-admin constraint for this
-- transaction so the department manager really lacks the literal 'admin' (admin tier, but not the legacy literal).
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'c1c1c1c1-0000-4000-8000-0000000000e1';

-- Companies (superuser fixtures). If an insert fails on another NOT NULL column, add that column's default here.
insert into public.clients (id, name) values
  ('c2c2c2c2-0000-4000-8000-000000000001', 'pgTAP Alveo'),
  ('c2c2c2c2-0000-4000-8000-000000000002', 'pgTAP Omega'),
  ('c2c2c2c2-0000-4000-8000-000000000003', 'pgTAP Third');
-- A group with a fixed id, created "by" admin 1 (sessions cannot write id/created_by: column grants).
insert into public.client_groups (id, name, created_by) values
  ('c3c3c3c3-0000-4000-8000-000000000001', 'Ayala Properties', 'c1c1c1c1-0000-4000-8000-0000000000a1');
-- RPC payloads are captured here in one statement and queried in the NEXT one: rows the RPC inserts are not visible
-- to the snapshot of the statement that called it. Rolled back with everything else.
create table public._pgtap_cg_result (k text primary key, r jsonb not null);
grant select, insert on public._pgtap_cg_result to authenticated;

-- ---- structure and privileges
select is((select relrowsecurity from pg_class where oid = 'public.client_groups'::regclass), true, 'RLS is enabled on client_groups');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'client_groups'), 4, 'client_groups has exactly four policies');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'client_groups'
             and (coalesce(qual, '') || coalesce(with_check, '')) like '%ARRAY[''admin''%'), 0, 'no client_groups policy uses the literal admin array');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'client_groups' and cmd <> 'SELECT'
             and (coalesce(qual, '') || coalesce(with_check, '')) like '%is_admin_tier%'), 3, 'all three write policies gate on is_admin_tier()');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'client_groups' and cmd <> 'SELECT'
             and (coalesce(qual, '') || coalesce(with_check, '')) like '%master_sheet_can_edit%'), 3, 'all three write policies also need the Clients edit right (#2798)');
select ok(not has_table_privilege('anon', 'public.client_groups', 'SELECT'), 'anon cannot read client_groups');
select ok(not has_column_privilege('anon', 'public.clients', 'client_number', 'SELECT'), 'anon cannot read clients.client_number');
select ok(has_column_privilege('authenticated', 'public.clients', 'client_number', 'SELECT'), 'authenticated reads clients.client_number');
select ok(has_column_privilege('authenticated', 'public.clients', 'client_group_id', 'UPDATE'), 'authenticated may update clients.client_group_id (RLS decides who)');
select ok(not has_column_privilege('authenticated', 'public.client_groups', 'created_by', 'INSERT'), 'sessions cannot write client_groups.created_by');
select ok(not has_column_privilege('authenticated', 'public.client_groups', 'id', 'UPDATE'), 'sessions cannot update client_groups.id');
select ok(not has_column_privilege('authenticated', 'public.client_groups', 'created_by', 'UPDATE'), 'sessions cannot update client_groups.created_by');
select ok(not has_column_privilege('authenticated', 'public.client_groups', 'created_at', 'UPDATE'), 'sessions cannot update client_groups.created_at');
select ok(not has_function_privilege('anon', 'public.import_client_identifiers(jsonb)', 'EXECUTE'), 'anon cannot execute the import RPC');
select ok(has_function_privilege('authenticated', 'public.import_client_identifiers(jsonb)', 'EXECUTE'), 'authenticated may execute the import RPC');
select is((select prosecdef from pg_proc where oid = 'public.import_client_identifiers(jsonb)'::regprocedure), false, 'the import RPC is SECURITY INVOKER');
-- The remaining spec §2.3 / §7 column-privilege assertions (the anon/authenticated column grants on clients).
select ok(not has_column_privilege('anon', 'public.clients', 'client_group_id', 'SELECT'), 'anon cannot read clients.client_group_id');
select ok(has_column_privilege('authenticated', 'public.clients', 'client_number', 'UPDATE'), 'authenticated may update clients.client_number (RLS decides who)');
select ok(has_column_privilege('authenticated', 'public.clients', 'client_group_id', 'SELECT'), 'authenticated reads clients.client_group_id');

-- ---- admin: groups
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ insert into public.client_groups (name) values ('North Cluster') $$, 'an admin creates a group');
select is((select created_by from public.client_groups where name = 'North Cluster'), 'c1c1c1c1-0000-4000-8000-0000000000a1'::uuid, 'created_by is filled from the caller');
select throws_ok($$ insert into public.client_groups (name) values ('ayala properties') $$, '23505', null, 'group names are unique case-insensitively');
select throws_ok($$ insert into public.client_groups (name) values (' Padded') $$, '23514', null, 'a padded group name is refused');
select throws_ok($$ insert into public.client_groups (name) values ('') $$, '23514', null, 'an empty group name is refused (length bound is at least 1)');
select throws_ok($$ insert into public.client_groups (name) values ('   ') $$, '23514', null, 'a whitespace-only group name is refused');
-- Refused by the column grant (sessions hold INSERT on name only); the INSERT policy's created_by check is a second belt.
select throws_ok($$ insert into public.client_groups (name, created_by) values ('Forged', 'c1c1c1c1-0000-4000-8000-0000000000a2') $$, '42501', null, 'a session cannot name another creator');

-- ---- a second admin renames a group the first admin created  [deviation D2]
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select lives_ok($$ update public.client_groups set name = 'North Cluster PH' where name = 'North Cluster' $$, 'another admin can rename a group');
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- ---- admin: client_number constraints
select lives_ok($$ update public.clients set client_number = 53 where id = 'c2c2c2c2-0000-4000-8000-000000000001' $$, 'an admin sets a Client ID');
select throws_ok($$ update public.clients set client_number = 53 where id = 'c2c2c2c2-0000-4000-8000-000000000002' $$, '23505', null, 'a second company cannot take Client ID 53');
select throws_ok($$ update public.clients set client_number = 0 where id = 'c2c2c2c2-0000-4000-8000-000000000002' $$, '23514', null, 'Client ID 0 is refused');

-- State: Alveo 53, Omega -, Third -; no groups assigned.
-- ---- RPC success: Alveo 53 -> 131 and Omega takes 53 in ONE call; one new group for two case variants
select lives_ok($q$ insert into public._pgtap_cg_result (k, r) select 'move', public.import_client_identifiers($j$[
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":131,
     "group":{"kind":"new","name":"Ayala Land"}},
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000002","expect_number":null,"expect_group_id":null,"new_number":53,
     "group":{"kind":"existing","id":"c3c3c3c3-0000-4000-8000-000000000001","name":"Ayala Properties"}},
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":null,"expect_group_id":null,"new_number":null,
     "group":{"kind":"new","name":"ayala land"}}
  ]$j$::jsonb) $q$, 'a move + take + groups import succeeds');
select is((select r -> 'createdGroups' -> 0 ->> 'name' from public._pgtap_cg_result where k = 'move'), 'Ayala Land', 'the payload names the one created group');
select is((select client_number from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000001'), 131, 'Alveo moved to 131');
select is((select client_number from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000002'), 53, 'Omega took 53 in the same call');
select is((select count(*)::int from public.client_groups where lower(name) = 'ayala land'), 1, 'exactly one Ayala Land group exists');
select is((select count(*)::int from public.clients
             where id in ('c2c2c2c2-0000-4000-8000-000000000001', 'c2c2c2c2-0000-4000-8000-000000000003')
               and client_group_id = (select (r -> 'createdGroups' -> 0 ->> 'id')::uuid from public._pgtap_cg_result where k = 'move')),
  2, 'both case variants point at the created group id from the payload');
select ok(exists(select 1 from public._pgtap_cg_result, jsonb_array_elements(r -> 'companies') c
                  where k = 'move' and c ->> 'clientId' = 'c2c2c2c2-0000-4000-8000-000000000002'
                    and c ->> 'afterGroupId' = 'c3c3c3c3-0000-4000-8000-000000000001'
                    and c ->> 'afterNumber' = '53' and c -> 'beforeNumber' = 'null'::jsonb),
  'the payload carries before/after values for Omega');

-- Not a test: clear every group so the literals below can say expect_group_id null. State: Alveo 131, Omega 53, Third -.
update public.clients set client_group_id = null where id in ('c2c2c2c2-0000-4000-8000-000000000001', 'c2c2c2c2-0000-4000-8000-000000000002', 'c2c2c2c2-0000-4000-8000-000000000003');

-- ---- RPC payload maps several new groups to the right companies
select lives_ok($q$ insert into public._pgtap_cg_result (k, r) select 'multi', public.import_client_identifiers($j$[
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000002","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"new","name":"Group One"}},
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":null,"expect_group_id":null,"new_number":7,"group":{"kind":"new","name":"Group Two"}}
  ]$j$::jsonb) $q$, 'an import creating two groups succeeds');
select is((select count(*)::int from public._pgtap_cg_result, jsonb_array_elements(r -> 'companies') c
             join public.client_groups g on g.id = (c ->> 'afterGroupId')::uuid
            where k = 'multi'
              and ((c ->> 'clientId' = 'c2c2c2c2-0000-4000-8000-000000000002' and g.name = 'Group One')
                or (c ->> 'clientId' = 'c2c2c2c2-0000-4000-8000-000000000003' and g.name = 'Group Two'))),
  2, 'each company in the payload carries the id of its own new group');

-- Not a test. State: Alveo 131, Omega 53, Third 7; no groups assigned.
update public.clients set client_group_id = null where id in ('c2c2c2c2-0000-4000-8000-000000000002', 'c2c2c2c2-0000-4000-8000-000000000003');

-- ---- a true swap in one call
select lives_ok($j$ select public.import_client_identifiers('[
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":131,"expect_group_id":null,"new_number":53,"group":null},
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000002","expect_number":53,"expect_group_id":null,"new_number":131,"group":null}]'::jsonb) $j$,
  'two companies swap Client IDs in one call (deferred uniqueness)');
select is(array[(select client_number from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000001'),
                (select client_number from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000002')], array[53, 131], 'the swap landed');

-- State: Alveo 53, Omega 131, Third 7; no groups assigned. Each stale case below changes ONE thing only.
-- ---- stale expected value; multi-row rollback
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":999,"expect_group_id":null,"new_number":5,"group":null}]'::jsonb) $j$,
  'P0001', 'client_ids_import_stale', 'a stale expected Client ID is refused');
select throws_ok($j$ select public.import_client_identifiers('[
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":8,"group":{"kind":"new","name":"Ghost Group"}},
    {"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":999,"expect_group_id":null,"new_number":5,"group":null}]'::jsonb) $j$,
  'P0001', 'client_ids_import_stale', 'one stale row refuses the whole call');
select is((select client_number from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000003'), 7, 'the valid row of the refused call did not land');
select is((select count(*)::int from public.client_groups where name = 'Ghost Group'), 0, 'the refused call left no group behind');

-- ---- existing target renamed since the preview: the control call proves the NAME was the cause
update public.client_groups set name = 'Ayala Props' where id = 'c3c3c3c3-0000-4000-8000-000000000001';
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"existing","id":"c3c3c3c3-0000-4000-8000-000000000001","name":"Ayala Properties"}}]'::jsonb) $j$,
  'P0001', 'client_ids_import_stale', 'an existing target renamed since the preview is refused');
select lives_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"existing","id":"c3c3c3c3-0000-4000-8000-000000000001","name":"Ayala Props"}}]'::jsonb) $j$,
  'the same call with the current name succeeds');
update public.clients set client_group_id = null where id = 'c2c2c2c2-0000-4000-8000-000000000001';

-- ---- existing target deleted and recreated under the same name
delete from public.client_groups where id = 'c3c3c3c3-0000-4000-8000-000000000001';
insert into public.client_groups (name) values ('Ayala Props');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"existing","id":"c3c3c3c3-0000-4000-8000-000000000001","name":"Ayala Props"}}]'::jsonb) $j$,
  'P0001', 'client_ids_import_stale', 'a target deleted and recreated under its old name is refused (identity is the id)');

-- ---- proposed new group whose name now exists
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"new","name":"ayala props"}}]'::jsonb) $j$,
  'P0001', 'client_ids_import_stale', 'a proposed new group whose name now exists is refused');
select lives_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000001","expect_number":53,"expect_group_id":null,"new_number":null,"group":{"kind":"new","name":"Brand New Group"}}]'::jsonb) $j$,
  'a genuinely new name succeeds');

-- State: Alveo 53 (Brand New Group), Omega 131, Third 7.
-- ---- duplicate final state and invalid input
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":53,"group":{"kind":"new","name":"Dup Group"}}]'::jsonb) $j$,
  '23505', null, 'a final state with two companies on 53 is refused inside the call');
select is((select count(*)::int from public.client_groups where name = 'Dup Group'), 0, 'the group created by the refused duplicate call was rolled back');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":0,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'Client ID 0 in the input is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":null,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a row with nothing to change is refused');

-- Malformed input is always 22023 client_ids_import_invalid (shape is validated before any cast).
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":null,"group":{"name":"x"}}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a group with no kind and no number is refused (not a silent no-op)');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":9,"group":{"id":"c3c3c3c3-0000-4000-8000-000000000001","name":"Ayala Props"}}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a group with no kind next to a valid number is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"not-a-uuid","expect_number":7,"expect_group_id":null,"new_number":9,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a non-uuid client_id is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":2147483648,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a Client ID above 2147483647 is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":1.5,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a fractional Client ID is refused');
select throws_ok($j$ select public.import_client_identifiers('["c2c2c2c2-0000-4000-8000-000000000003"]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'an element that is not an object is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":null,"group":{"kind":"existing","id":"nope","name":"Ayala Props"}}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'an existing group with a non-uuid id is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":9,"group":null},{"client_id":"C2C2C2C2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":9,"group":null}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'the same company twice (different letter case) is refused');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":null,"group":{"kind":"new","name":"   "}}]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a whitespace-only new group name is refused');
select throws_ok($j$ select public.import_client_identifiers(jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000003', 'expect_number', 7, 'expect_group_id', null, 'new_number', null, 'group', jsonb_build_object('kind', 'new', 'name', repeat('x', 121))))) $j$,
  '22023', 'client_ids_import_invalid', 'a 121-character new group name is refused');
select throws_ok($j$ select public.import_client_identifiers('{"client_id":"c2c2c2c2-0000-4000-8000-000000000003"}'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'a payload that is not an array is refused');
select throws_ok($j$ select public.import_client_identifiers('[]'::jsonb) $j$,
  '22023', 'client_ids_import_invalid', 'an empty payload is refused');
select throws_ok($j$ select public.import_client_identifiers((select jsonb_agg(jsonb_build_object('client_id', gen_random_uuid(), 'expect_number', null, 'expect_group_id', null, 'new_number', g, 'group', null)) from generate_series(1, 1001) g)) $j$,
  '22023', 'client_ids_import_invalid', 'more than 1000 rows is refused');

-- ---- department manager: admin tier but not the literal admin
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select lives_ok($$ insert into public.client_groups (name) values ('DM Made') $$, 'an admin-tier non-literal user may create a group directly');
-- RLS batch B2 moved "clients: admin_update" onto (SELECT public.is_admin_tier()), so the import now passes for the whole
-- tier (before B2 the literal-admin policy filtered the update and the row count refused it). Omega is not read again
-- until its Client ID is cleared below. State after: Alveo 53 (Brand New Group), Omega 132 (DM Import Group), Third 7.
select lives_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000002","expect_number":131,"expect_group_id":null,"new_number":132,"group":{"kind":"new","name":"DM Import Group"}}]'::jsonb) $j$,
  'an admin-tier non-literal user may import Client IDs (the clients policy is tier-gated since B2)');
select is((select count(*)::int from public.client_groups where name = 'DM Import Group'), 1, 'the import created its group');
select ok((select c.client_number = 132 and g.name = 'DM Import Group' from public.clients c join public.client_groups g on g.id = c.client_group_id
            where c.id = 'c2c2c2c2-0000-4000-8000-000000000002'), 'and the company took the new Client ID and group');

-- ---- guard and inactive admin
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select ok((select count(*) from public.client_groups) > 0, 'a guard reads group names (same as company names)');
select throws_ok($$ insert into public.client_groups (name) values ('Guard Group') $$, '42501', null, 'a guard cannot create a group');
select throws_ok($j$ select public.import_client_identifiers('[{"client_id":"c2c2c2c2-0000-4000-8000-000000000003","expect_number":7,"expect_group_id":null,"new_number":9,"group":{"kind":"new","name":"Guard Import"}}]'::jsonb) $j$,
  '42501', null, 'a guard cannot import (group insert refused)');
-- A8: UPDATE / DELETE under RLS are silent 0-row results, so the row is checked unchanged afterwards.
with u as (update public.client_groups set name = 'Guard Renamed' where name = 'DM Made' returning 1)
select is(count(*)::int, 0, 'a guard updates no group') from u;
with d as (delete from public.client_groups where name = 'DM Made' returning 1)
select is(count(*)::int, 0, 'a guard deletes no group') from d;
select is((select count(*)::int from public.client_groups where name = 'DM Made'), 1, 'the group a guard tried to rename and delete is unchanged');
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select is_empty($$ select 1 from public.client_groups $$, 'an inactive admin reads no groups');

-- ---- #2798: an admin who may only VIEW Clients cannot create, rename or delete a group (a delete would also null client_group_id on every member company)
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select ok((select count(*) from public.client_groups) > 0, 'a Clients view-only admin still reads groups');
select throws_ok($$ insert into public.client_groups (name) values ('View Only Group') $$, '42501', null, 'a Clients view-only admin cannot create a group');
with u as (update public.client_groups set name = 'View Only Renamed' where name = 'DM Made' returning 1)
select is(count(*)::int, 0, 'a Clients view-only admin renames no group') from u;
with d as (delete from public.client_groups where name = 'Brand New Group' returning 1)
select is(count(*)::int, 0, 'a Clients view-only admin deletes no group') from d;
select ok((select client_group_id is not null from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000001'),
  'the member company keeps its group (the ON DELETE SET NULL path was not reachable)');

-- ---- delete a group: the member keeps its row, group id nulled
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ delete from public.client_groups where name = 'Brand New Group' $$, 'an admin deletes a group with a member');
select is((select client_group_id from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000001'), null::uuid, 'the member company stays with no group');


-- ---- the expect_group_id half of the optimistic check
-- Not a test: put Alveo (Client ID 53) into the group an earlier admin renamed to North Cluster PH. The number half of
-- every call below is correct, so a refusal can only come from the group half.
update public.clients set client_group_id = (select id from public.client_groups where name = 'North Cluster PH') where id = 'c2c2c2c2-0000-4000-8000-000000000001';
select throws_ok(format('select public.import_client_identifiers(%L::jsonb)', jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000001', 'expect_number', 53, 'expect_group_id', null, 'new_number', 54, 'group', null))), 'P0001', 'client_ids_import_stale', 'a company now in a group, previewed with no group, is refused');
select throws_ok(format('select public.import_client_identifiers(%L::jsonb)', jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000001', 'expect_number', 53, 'expect_group_id', (select id from public.client_groups where name = 'DM Made'), 'new_number', 54, 'group', null))), 'P0001', 'client_ids_import_stale', 'a company previewed in a different group is refused');
select ok((select client_number = 53 and client_group_id = (select id from public.client_groups where name = 'North Cluster PH') from public.clients where id = 'c2c2c2c2-0000-4000-8000-000000000001'), 'the refused calls changed nothing');
select lives_ok(format('insert into public._pgtap_cg_result (k, r) select ''ctl'', public.import_client_identifiers(%L::jsonb)',
  jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000001', 'expect_number', 53, 'expect_group_id', (select id from public.client_groups where name = 'North Cluster PH'), 'new_number', 54,
    'group', jsonb_build_object('kind', 'existing', 'id', (select id from public.client_groups where name = 'DM Made'), 'name', 'DM Made')))),
  'the control with the correct expected group succeeds');
select ok(exists(select 1 from public._pgtap_cg_result, jsonb_array_elements(r -> 'companies') c
                  where k = 'ctl' and c ->> 'clientId' = 'c2c2c2c2-0000-4000-8000-000000000001' and (c ->> 'beforeGroupId')::uuid = (select id from public.client_groups where name = 'North Cluster PH')
                    and (c ->> 'afterGroupId')::uuid = (select id from public.client_groups where name = 'DM Made') and c ->> 'afterNumber' = '54'),
  'the payload carries the previous and the new group');
select is((select (r ->> 'groupsAssigned')::int from public._pgtap_cg_result where k = 'ctl'), 1, 'groupsAssigned counts a company whose group changed');
-- A row that names the group the company is already in changes its number but assigns nothing.
select lives_ok(format('insert into public._pgtap_cg_result (k, r) select ''same'', public.import_client_identifiers(%L::jsonb)',
  jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000001', 'expect_number', 54, 'expect_group_id', (select id from public.client_groups where name = 'DM Made'), 'new_number', 55,
    'group', jsonb_build_object('kind', 'existing', 'id', (select id from public.client_groups where name = 'DM Made'), 'name', 'DM Made')))),
  'a row naming the group the company is already in succeeds');
select is((select (r ->> 'groupsAssigned')::int from public._pgtap_cg_result where k = 'same'), 0, 'groupsAssigned does not count a company whose group did not change');

-- ---- A7: a new group name from the RPC has its inner whitespace collapsed (as the app does)
select lives_ok(format('select public.import_client_identifiers(%L::jsonb)',
  jsonb_build_array(jsonb_build_object('client_id', 'c2c2c2c2-0000-4000-8000-000000000001', 'expect_number', 55, 'expect_group_id', (select id from public.client_groups where name = 'DM Made'), 'new_number', 56,
    'group', jsonb_build_object('kind', 'new', 'name', E'  Spaced   Out\tGroup ')))),
  'an import naming a new group with runs of inner whitespace succeeds');
select is((select count(*)::int from public.client_groups where name = 'Spaced Out Group'), 1, 'the new group is stored with single spaces');
select is((select g.name from public.clients c join public.client_groups g on g.id = c.client_group_id where c.id = 'c2c2c2c2-0000-4000-8000-000000000001'), 'Spaced Out Group', 'and the company is placed in it');

-- ---- spec §7 extras: 121-char name, many NULL Client IDs, an SA reads group names
select throws_ok($$ insert into public.client_groups (name) values (repeat('x', 121)) $$, '23514', null, 'a 121-character group name is refused');
select lives_ok($$ update public.clients set client_number = null where id in ('c2c2c2c2-0000-4000-8000-000000000002', 'c2c2c2c2-0000-4000-8000-000000000003') $$, 'many companies may have no Client ID (NULLs never collide)');
select set_config('request.jwt.claims', '{"sub":"c1c1c1c1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select ok((select count(*) from public.client_groups) > 0, 'an SA reads group names');
-- A8: an SA (not admin tier) cannot create, rename or delete a group.
select throws_ok($$ insert into public.client_groups (name) values ('SA Group') $$, '42501', null, 'an SA cannot create a group');
with u as (update public.client_groups set name = 'SA Renamed' where name = 'DM Made' returning 1)
select is(count(*)::int, 0, 'an SA updates no group') from u;
with d as (delete from public.client_groups where name = 'DM Made' returning 1)
select is(count(*)::int, 0, 'an SA deletes no group') from d;
select is((select count(*)::int from public.client_groups where name = 'DM Made'), 1, 'the group an SA tried to rename and delete is unchanged');

-- ---- anon
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select 1 from public.client_groups $$, '42501', null, 'anon cannot read client_groups');

select * from finish();
rollback;
