-- Proof for the SA territory map's read side (PR A of docs/superpowers/plans/2026-11-11-sa-territory-map.md), executed as the
-- real session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261111200000_sa_territory_read.sql):
--   * public.sa_territory_eligible_stores(client)  INVOKER. The one definition of "an active store of this client".
--   * public.sa_territory_current(client)          INVOKER. One row per (eligible store, relevant supervisor row); an unassigned
--                                                  store is one row with a NULL employee.
--   * public.sa_territory_homes(actor, client)     DEFINER, service_role only. Home coordinates (personal data) with the privacy
--                                                  rule in SQL: an admin-tier actor gets the SA holders of that client's eligible
--                                                  stores plus the free active SAs; an SA gets exactly their own; anyone else gets
--                                                  nothing.
--
-- Fixtures respect the SA-uniqueness trigger (at most one employee_type='sa' row per detachment): the "needs review" shapes
-- are built the legal way (one sa-type + one supervisor-type employee in the Security Assistant position; an sa-type employee
-- in a Detachment Commander position). Synthetic data only (.invalid addresses, fixed UUIDs, fake coordinates); everything
-- rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(85);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; roles / status are set by hand.
--   a1 admin  a2 inactive admin  b1 SA (primary)  b2 SA (alias only)  b3 SA (alias in two employees = ambiguous)
--   b4 SA (primary + alias)  b5 profile without the sa role  b6 inactive SA profile  b7 SA with two primary employees
--   b8 SA whose employee has no coordinates  b9 SA with no employee at all  c1 guard  c2 supervisor
--   a3 admin only (one primary SA-type employee, supervises only a client-2 store)  a4 admin with two primary employees
--   c3 roles {guard, NULL} (a NULL element) with one primary employee
insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-terr-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a2', 'pgtap-terr-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap-terr-sa1@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b2', 'pgtap-terr-sa2@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b3', 'pgtap-terr-sa3@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b4', 'pgtap-terr-sa4@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b5', 'pgtap-terr-sa5@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b6', 'pgtap-terr-sa6@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b7', 'pgtap-terr-sa7@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b8', 'pgtap-terr-sa8@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b9', 'pgtap-terr-sa9@pgtap.invalid',            'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c1', 'pgtap-terr-guard@pgtap.invalid',          'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c2', 'pgtap-terr-supervisor@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a3', 'pgtap-terr-admin-sa@pgtap.invalid',       'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a4', 'pgtap-terr-admin-dup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c3', 'pgtap-terr-null-role@pgtap.invalid',       'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['guard', null]::text[], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000c3';
update public.profiles set roles = array['admin'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'a7a7a7a7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['sa'],         status = 'active'
 where id in ('a7a7a7a7-0000-4000-8000-0000000000b1', 'a7a7a7a7-0000-4000-8000-0000000000b2', 'a7a7a7a7-0000-4000-8000-0000000000b3',
              'a7a7a7a7-0000-4000-8000-0000000000b4', 'a7a7a7a7-0000-4000-8000-0000000000b7', 'a7a7a7a7-0000-4000-8000-0000000000b8',
              'a7a7a7a7-0000-4000-8000-0000000000b9');
update public.profiles set roles = array['guard'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000b5';
update public.profiles set roles = array['sa'],         status = 'inactive' where id = 'a7a7a7a7-0000-4000-8000-0000000000b6';
update public.profiles set roles = array['guard'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000c2';

insert into public.clients (id, name) values
  ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP Territory Client 1'),
  ('c7c7c7c7-0000-4000-8000-000000000002', 'pgTAP Territory Client 2');

-- Stores. 01 plain · 02 single_post, roving SA · 03 no mcdo link, only a DC row · 04 terminated · 05 two rows in the SA position
-- · 06 sa-type in a DC position · 07 promoted (supervisor-type) SA alone · 08 mcdo_stores.closed_at set · 09 other client.
insert into public.detachments (id, name, area, city, client_id, start_date, status, latitude, longitude) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP Terr 01 plain',        'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5001, 121.0001),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP Terr 02 single post',  'NCR',   'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'single_post', 14.5002, 121.0002),
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP Terr 03 unlinked',     'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5003, 121.0003),
  ('d7d7d7d7-0000-4000-8000-000000000005', 'pgTAP Terr 05 two in SA pos','Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5005, 121.0005),
  ('d7d7d7d7-0000-4000-8000-000000000006', 'pgTAP Terr 06 sa in DC pos','Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5006, 121.0006),
  ('d7d7d7d7-0000-4000-8000-000000000007', 'pgTAP Terr 07 promoted',     'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5007, 121.0007),
  ('d7d7d7d7-0000-4000-8000-000000000008', 'pgTAP Terr 08 closed',       'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', 14.5008, 121.0008),
  ('d7d7d7d7-0000-4000-8000-000000000009', 'pgTAP Terr 09 other client', 'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01', 'operational', 14.5009, 121.0009);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d7d7d7d7-0000-4000-8000-000000000004', 'pgTAP Terr 04 terminated',  'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-01-01');

-- 10: a client-2 store that is not eligible (terminated), where the admin a3's only supervisor row sits.
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d7d7d7d7-0000-4000-8000-000000000010', 'pgTAP Terr 10 other client terminated', 'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01', 'terminated', '2026-01-01');

insert into public.mcdo_stores (store_code, store_name, region, detachment_id, closed_at) values
  ('T001', 'pgTAP Terr 01 plain',        'NORTH',  'd7d7d7d7-0000-4000-8000-000000000001', null),
  ('T002', 'pgTAP Terr 02 single post',  'SOUTH',  'd7d7d7d7-0000-4000-8000-000000000002', null),
  ('T005', 'pgTAP Terr 05 two in SA pos','NORTH',  'd7d7d7d7-0000-4000-8000-000000000005', null),
  ('T006', 'pgTAP Terr 06 sa in DC pos', 'VISMIN', 'd7d7d7d7-0000-4000-8000-000000000006', null),
  ('T007', 'pgTAP Terr 07 promoted',     'NORTH',  'd7d7d7d7-0000-4000-8000-000000000007', null),
  ('T008', 'pgTAP Terr 08 closed',       'NORTH',  'd7d7d7d7-0000-4000-8000-000000000008', now());

-- Employees (fake coordinates). 01..08 are the actors' own employees; 13 has no coordinates.
--   03/04 share the alias b3 (ambiguous) · 05 primary + 06 alias for b4 · 11/12 are both primary for b7
-- Those shared logins are the point of the ambiguity cases; trg_employees_one_holder_per_account (20261230100000) would refuse the seed, so it is
-- off for this one statement and back on before any behaviour under test runs.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, user_id, linked_user_ids, status, latitude, longitude, geocode_precision) values
  ('e7e7e7e7-0000-4000-8000-000000000001', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b1', '{}',                                                   'on_duty',  14.6001, 121.1001, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000002', 'sa',         null,                                   array['a7a7a7a7-0000-4000-8000-0000000000b2']::uuid[],  'on_duty',  14.6002, 121.1002, 'approximate'),
  ('e7e7e7e7-0000-4000-8000-000000000003', 'sa',         null,                                   array['a7a7a7a7-0000-4000-8000-0000000000b3']::uuid[],  'on_duty',  14.6003, 121.1003, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000004', 'sa',         null,                                   array['a7a7a7a7-0000-4000-8000-0000000000b3']::uuid[],  'on_duty',  14.6004, 121.1004, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000005', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b4', '{}',                                                   'on_duty',  14.6005, 121.1005, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000006', 'sa',         null,                                   array['a7a7a7a7-0000-4000-8000-0000000000b4']::uuid[],  'on_duty',  14.6006, 121.1006, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000007', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b5', '{}',                                                   'on_duty',  14.6007, 121.1007, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000008', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b6', '{}',                                                   'on_duty',  14.6008, 121.1008, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000009', 'guard',      'a7a7a7a7-0000-4000-8000-0000000000c1', '{}',                                                   'on_duty',  14.6009, 121.1009, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000010', 'supervisor', 'a7a7a7a7-0000-4000-8000-0000000000c2', '{}',                                                   'on_duty',  14.6010, 121.1010, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000011', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b7', '{}',                                                   'on_duty',  14.6011, 121.1011, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000012', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b7', '{}',                                                   'on_duty',  14.6012, 121.1012, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000013', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000b8', '{}',                                                   'on_duty',  null,    null,     null),
  -- 14 free active SA · 15 SA at the other client · 16 resigned SA · 17 non-SA employee with coordinates
  ('e7e7e7e7-0000-4000-8000-000000000014', 'sa',         null,                                   '{}',                                                   'on_duty',  14.6014, 121.1014, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000015', 'sa',         null,                                   '{}',                                                   'on_duty',  14.6015, 121.1015, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000016', 'sa',         null,                                   '{}',                                                   'resigned', 14.6016, 121.1016, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000017', 'guard',      null,                                   '{}',                                                   'on_duty',  14.6017, 121.1017, 'rooftop'),
  -- 18 sa-type + 19 supervisor-type, both in the SA position of store 05 · 20 promoted SA alone at 07 · 21 DC at 03 · 22 sa-type in a DC position at 06
  ('e7e7e7e7-0000-4000-8000-000000000018', 'sa',         null,                                   '{}',                                                   'on_duty',  14.6018, 121.1018, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000019', 'supervisor', null,                                   '{}',                                                   'on_duty',  14.6019, 121.1019, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000020', 'supervisor', null,                                   '{}',                                                   'on_duty',  14.6020, 121.1020, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000021', 'supervisor', null,                                   '{}',                                                   'on_duty',  14.6021, 121.1021, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000022', 'sa',         null,                                   '{}',                                                   'on_duty',  14.6022, 121.1022, 'rooftop'),
  -- 23 the admin a3's own employee (SA type, no 'sa' role) · 24/25 both primary for the admin a4 · 26 the NULL-role login c3's
  ('e7e7e7e7-0000-4000-8000-000000000023', 'sa',         'a7a7a7a7-0000-4000-8000-0000000000a3', '{}',                                                   'on_duty',  14.6023, 121.1023, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000024', 'supervisor', 'a7a7a7a7-0000-4000-8000-0000000000a4', '{}',                                                   'on_duty',  14.6024, 121.1024, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000025', 'supervisor', 'a7a7a7a7-0000-4000-8000-0000000000a4', '{}',                                                   'on_duty',  14.6025, 121.1025, 'rooftop'),
  ('e7e7e7e7-0000-4000-8000-000000000026', 'guard',      'a7a7a7a7-0000-4000-8000-0000000000c3', '{}',                                                   'on_duty',  14.6026, 121.1026, 'rooftop');
alter table public.employees enable trigger trg_employees_one_holder_per_account;

-- Supervisor rows: 01 has a DS shift, 02 is a roving SA (NULL shift). 03 holds only a DC row (not an SA row). Store 08 (closed) and 09
-- (other client) carry an SA that must not leak through the eligibility filters.
insert into public.detachment_supervisors (detachment_id, employee_id, position, shift) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', 'Security Assistant',   'DS'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'e7e7e7e7-0000-4000-8000-000000000002', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000003', 'e7e7e7e7-0000-4000-8000-000000000021', 'Detachment Commander', 'DS'),
  ('d7d7d7d7-0000-4000-8000-000000000005', 'e7e7e7e7-0000-4000-8000-000000000018', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000005', 'e7e7e7e7-0000-4000-8000-000000000019', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000006', 'e7e7e7e7-0000-4000-8000-000000000022', 'Detachment Commander', null),
  ('d7d7d7d7-0000-4000-8000-000000000007', 'e7e7e7e7-0000-4000-8000-000000000020', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000008', 'e7e7e7e7-0000-4000-8000-000000000003', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000009', 'e7e7e7e7-0000-4000-8000-000000000015', 'Security Assistant',   null),
  ('d7d7d7d7-0000-4000-8000-000000000010', 'e7e7e7e7-0000-4000-8000-000000000023', 'Security Assistant',   null);

select has_function('public', 'sa_territory_eligible_stores', array['uuid'],         'the eligible-stores function exists');
select has_function('public', 'sa_territory_current',         array['uuid'],         'the current-assignments function exists');
select has_function('public', 'sa_territory_homes',           array['uuid', 'uuid'], 'the homes function exists');
select has_function('public', 'sa_territory_own_home',        array['uuid'],         'the own-home function exists');

-- ===== the read functions as a signed-in active admin (real role, RLS applies) ========================================
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"a7a7a7a7-0000-4000-8000-0000000000a1"}', true);
create temp table terr_stores as
  select * from public.sa_territory_eligible_stores('c7c7c7c7-0000-4000-8000-000000000001') where detachment_id::text like 'd7d7d7d7-0000-4000-8000-0000000000%';
create temp table terr_cur as
  select * from public.sa_territory_current('c7c7c7c7-0000-4000-8000-000000000001') where detachment_id::text like 'd7d7d7d7-0000-4000-8000-0000000000%';
create temp table terr_cur_other as
  select * from public.sa_territory_current('c7c7c7c7-0000-4000-8000-000000000002') where detachment_id::text like 'd7d7d7d7-0000-4000-8000-0000000000%';
reset role;

-- eligible-store filtering
select is((select array_agg(right(detachment_id::text, 2) order by detachment_id) from terr_stores),
          array['01', '02', '03', '05', '06', '07'],
          'eligible stores of the client: operational / single_post stores with no closed mcdo link');
select is((select count(*)::int from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000004'), 0, 'a terminated store is absent');
select is((select count(*)::int from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000008'), 0, 'a store whose mcdo link has closed_at set is absent');
select is((select count(*)::int from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000009'), 0, 'another client''s store is absent');
select is((select count(*)::int from terr_stores), (select count(distinct detachment_id)::int from terr_stores), 'one row per store');
select is((select store_code from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001'), 'T001', 'the store code comes from mcdo_stores');
select is((select store_region from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000006'), 'VISMIN', 'the McDo group comes from mcdo_stores.region');
select is((select area from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002'), 'NCR', 'the region is detachments.area, as stored');
select is((select latitude from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001'), 14.5001::double precision, 'the store coordinates are returned');
select is((select status from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002'), 'single_post', 'a single_post store is eligible');
select ok((select store_code is null and store_region is null from terr_stores where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000003'),
          'a store without an mcdo link is eligible (NULL code and group)');
select is((select count(*)::int from public.sa_territory_eligible_stores('c7c7c7c7-0000-4000-8000-0000000000ff')), 0, 'an unknown client has no stores');

-- current assignments
select is((select count(*)::int from terr_cur), 7, 'seven rows: five single-row stores, two for the store with two SA-position rows');
select is((select count(*)::int from terr_cur where detachment_id in
            ('d7d7d7d7-0000-4000-8000-000000000004', 'd7d7d7d7-0000-4000-8000-000000000008',
             'd7d7d7d7-0000-4000-8000-000000000009')), 0,
          'terminated, closed and other-client stores have no rows');
select is((select count(*)::int from terr_cur where sa_employee_id in
            ('e7e7e7e7-0000-4000-8000-000000000003', 'e7e7e7e7-0000-4000-8000-000000000015')), 0,
          'an SA held only at an ineligible store appears nowhere');
select is((select count(*)::int from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000003'), 1, 'an empty store is exactly one row');
select ok((select ds_id is null and sa_employee_id is null and sa_name is null and ds_position is null and sa_employee_type is null
             from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000003'),
          'that row has a NULL employee, supervisor row, position and type');
select is((select count(*)::int from terr_cur where sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000021'), 0,
          'a Detachment Commander row of a non-sa employee is not an SA row (the store still reads as empty)');
select ok((select ds_position = 'Security Assistant' and sa_employee_type = 'sa' and ds_id is not null
             from terr_cur where sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000001'),
          'a position-SA row is returned with its position, type and supervisor-row id');
select is((select ds_id from terr_cur where sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000001'),
          (select id from public.detachment_supervisors where employee_id = 'e7e7e7e7-0000-4000-8000-000000000001'),
          'ds_id is the detachment_supervisors row id');
select ok((select sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000002' and ds_position = 'Security Assistant'
             from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002'),
          'a roving SA (NULL shift) on a single_post store is returned');
select is((select sa_name from terr_cur where sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000001'),
          (select full_name from public.employees where id = 'e7e7e7e7-0000-4000-8000-000000000001'), 'the SA name is employees.full_name');
-- needs-review shapes stay visible
select is((select array_agg(sa_employee_type order by sa_employee_type) from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000005'),
          array['sa', 'supervisor'], 'two SA-position rows (sa-type + promoted supervisor-type): both returned');
select ok((select bool_and(ds_position = 'Security Assistant') from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000005'),
          'both of them in the Security Assistant position');
select ok((select sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000022' and ds_position = 'Detachment Commander' and sa_employee_type = 'sa'
             from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000006'),
          'an sa-type employee in a DC position is returned (mismatch visible, not hidden)');
select ok((select sa_employee_id = 'e7e7e7e7-0000-4000-8000-000000000020' and sa_employee_type = 'supervisor' and ds_position = 'Security Assistant'
             from terr_cur where detachment_id = 'd7d7d7d7-0000-4000-8000-000000000007'),
          'a promoted (supervisor-type) employee in the SA position is returned');
-- the client argument scopes the result
select is((select count(*)::int from terr_cur_other), 1, 'the other client has its one store');
select is((select sa_employee_id from terr_cur_other), 'e7e7e7e7-0000-4000-8000-000000000015', 'with its own SA');

-- ===== homes, as service_role (the only caller) =========================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- admin actor, client 1: SA-position holders of eligible stores (01 02 05 x2 07) + free active SAs; not the other client's SA
-- (15), the resigned SA (16), non-SA staff (09 10 17 21) or the SA without coordinates (13). 03 holds only a closed store, so is free.
select is((select array_agg(right(employee_id::text, 2) order by employee_id)
             from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id::text like 'e7e7e7e7-0000-4000-8000-0000000000%'),
          array['01', '02', '03', '04', '05', '06', '07', '08', '11', '12', '14', '18', '19', '20', '22'],
          'admin: SA holders of this client''s eligible stores plus free active SAs, with coordinates');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000015'), 0, 'admin: an SA who holds a store only at another client is absent');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000016'), 0, 'admin: a resigned SA is absent');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id in ('e7e7e7e7-0000-4000-8000-000000000009', 'e7e7e7e7-0000-4000-8000-000000000010',
                                  'e7e7e7e7-0000-4000-8000-000000000017', 'e7e7e7e7-0000-4000-8000-000000000021')), 0,
          'admin: non-SA staff with coordinates are absent');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000013'), 0, 'admin: an SA without coordinates is absent');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000014'), 1, 'admin: a free active SA is present');
select ok((select latitude = 14.6001::double precision and longitude = 121.1001::double precision and geocode_precision = 'rooftop'
             from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000001'), 'coordinates and precision are returned as stored');
-- admin actor, client 2: scoped to that client's holders; client 1's holders are now "assigned elsewhere"
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000002')
            where employee_id = 'e7e7e7e7-0000-4000-8000-000000000015'), 1, 'admin, client 2: its own SA holder is present');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000002')
            where employee_id in ('e7e7e7e7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000002')), 0,
          'admin, client 2: SAs holding client 1''s stores are absent');

-- SA actors: exactly their own home
select is((select array_agg(right(employee_id::text, 2)) from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b1', 'c7c7c7c7-0000-4000-8000-000000000001')),
          array['01'], 'SA (primary login): only their own home');
select ok((select latitude = 14.6001::double precision and geocode_precision = 'rooftop'
             from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b1', 'c7c7c7c7-0000-4000-8000-000000000001')), 'SA: own coordinates and precision');
select is((select array_agg(right(employee_id::text, 2)) from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b2', 'c7c7c7c7-0000-4000-8000-000000000001')),
          array['02'], 'SA (lone alias login): only their own home');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b3', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'ambiguous alias (login in two employees'' linked_user_ids): nothing, never a guess');
select is((select array_agg(right(employee_id::text, 2)) from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b4', 'c7c7c7c7-0000-4000-8000-000000000001')),
          array['05'], 'primary + alias: the primary employee''s home only');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b5', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'a profile that no longer has the sa role: nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b6', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'an inactive SA profile: nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b7', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'two primary employees for one login: nothing (SQL fails closed where the TS helper takes the first)');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b8', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'an SA whose employee has no coordinates: nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b9', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'an SA login with no employee row: nothing');
-- everyone else
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a2', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'an inactive admin: nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000c1', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'a guard actor (with their own coordinates): nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000c2', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'a supervisor actor (with their own coordinates): nothing');
select is((select count(*)::int from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000ee', 'c7c7c7c7-0000-4000-8000-000000000001')), 0,
          'an unknown actor id: nothing');
select is((select count(*)::int from public.sa_territory_homes(null, 'c7c7c7c7-0000-4000-8000-000000000001')), 0, 'a NULL actor: nothing');

-- own home (#1796): the 'own'-scope viewer's read, independent of client assignments and of the admin tier, same identity rule
-- as the SA branch above. ALLOW: an admin (no sa role) whose only supervisor row is at another client gets exactly their own home (the
-- admin branch of sa_territory_homes omits them); DENY: nothing else, whoever else holds coordinates.
select is((select array_agg(right(employee_id::text, 2)) from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a3')),
          array['23'], 'own home: an admin (admin-tier leg only, no sa role) with a supervisor row only at another client gets exactly their own home');
select ok((select latitude = 14.6023::double precision and longitude = 121.1023::double precision and geocode_precision = 'rooftop'
             from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a3')), 'own home: coordinates and precision as stored');
select is((select array_agg(right(employee_id::text, 2)) from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000b2')),
          array['02'], 'own home: a lone alias login resolves like the SA branch');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a4')), 0,
          'own home: an admin with two primary employees gets nothing (fail closed, never the first)');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000b3')), 0,
          'own home: an ambiguous alias gets nothing');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a1')), 0,
          'own home: an admin with no employee row gets nothing, not the SAs'' homes');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000c1')), 0,
          'own home: a guard (with their own coordinates) gets nothing');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000c3')), 0,
          'own home: roles {guard, NULL} (a NULL element makes the role test NULL, not false) gets nothing');
select is((select count(*)::int from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000b6')), 0,
          'own home: an inactive profile gets nothing');
select is((select count(*)::int from public.sa_territory_own_home(null)), 0, 'own home: a NULL actor gets nothing');
reset role;

-- ===== grants: homes is service_role only; the read functions are for sessions ==========================================
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"a7a7a7a7-0000-4000-8000-0000000000a1"}', true);
select throws_ok($$select * from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')$$,
                 '42501', null, 'a signed-in ADMIN session cannot call the homes function directly (nothing returned)');
select throws_ok($$select * from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000b1', 'c7c7c7c7-0000-4000-8000-000000000001')$$,
                 '42501', null, 'a signed-in session cannot ask for an SA''s home directly (nothing returned)');
select throws_ok($$select * from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a1')$$,
                 '42501', null, 'a signed-in session cannot call the own-home function directly');
select lives_ok($$select * from public.sa_territory_current('c7c7c7c7-0000-4000-8000-000000000001')$$, 'a session can call the current-assignments function');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select * from public.sa_territory_homes('a7a7a7a7-0000-4000-8000-0000000000a1', 'c7c7c7c7-0000-4000-8000-000000000001')$$,
                 '42501', null, 'anon cannot call the homes function (nothing returned)');
select throws_ok($$select * from public.sa_territory_own_home('a7a7a7a7-0000-4000-8000-0000000000a3')$$,
                 '42501', null, 'anon cannot call the own-home function');
select throws_ok($$select * from public.sa_territory_current('c7c7c7c7-0000-4000-8000-000000000001')$$, '42501', null, 'anon cannot call the current-assignments function');
select throws_ok($$select * from public.sa_territory_eligible_stores('c7c7c7c7-0000-4000-8000-000000000001')$$, '42501', null, 'anon cannot call the eligible-stores function');
reset role;
select ok(not has_function_privilege('authenticated', 'public.sa_territory_homes(uuid, uuid)', 'execute'), 'authenticated has no EXECUTE on homes');
select ok(not has_function_privilege('anon', 'public.sa_territory_homes(uuid, uuid)', 'execute'), 'anon has no EXECUTE on homes');
select ok(has_function_privilege('service_role', 'public.sa_territory_homes(uuid, uuid)', 'execute'), 'service_role has EXECUTE on homes');
select ok(has_function_privilege('service_role', 'public.sa_territory_own_home(uuid)', 'execute')
          and not has_function_privilege('authenticated', 'public.sa_territory_own_home(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.sa_territory_own_home(uuid)', 'execute'), 'own-home: service_role only');
select ok((select prosecdef and provolatile = 's' and exists (select 1 from unnest(proconfig) c where c like 'search_path=%')
             from pg_proc where oid = 'public.sa_territory_own_home(uuid)'::regprocedure), 'own-home is STABLE SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('authenticated', 'public.sa_territory_current(uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.sa_territory_eligible_stores(uuid)', 'execute'), 'authenticated can execute the read functions');
select ok(has_function_privilege('service_role', 'public.sa_territory_current(uuid)', 'execute'), 'service_role can execute the read functions');

-- ===== function attributes ===============================================================================================
select ok((select prosecdef from pg_proc where oid = 'public.sa_territory_homes(uuid, uuid)'::regprocedure), 'homes is SECURITY DEFINER');
select ok(not (select prosecdef from pg_proc where oid = 'public.sa_territory_current(uuid)'::regprocedure)
          and not (select prosecdef from pg_proc where oid = 'public.sa_territory_eligible_stores(uuid)'::regprocedure),
          'the read functions are SECURITY INVOKER (the caller''s RLS applies)');
select ok((select bool_and(provolatile = 's') from pg_proc where oid in
            ('public.sa_territory_homes(uuid, uuid)'::regprocedure, 'public.sa_territory_current(uuid)'::regprocedure,
             'public.sa_territory_eligible_stores(uuid)'::regprocedure)), 'all three are STABLE (read-only)');
select ok((select bool_and(exists (select 1 from unnest(proconfig) c where c like 'search_path=%')) from pg_proc where oid in
            ('public.sa_territory_homes(uuid, uuid)'::regprocedure, 'public.sa_territory_current(uuid)'::regprocedure,
             'public.sa_territory_eligible_stores(uuid)'::regprocedure)), 'all three pin search_path');

select * from finish();
rollback;
