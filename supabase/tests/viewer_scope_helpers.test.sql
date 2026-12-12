-- Proof for the viewer scope helpers (migration 20261201100000_viewer_scope_helpers.sql), executed as the REAL session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Under test (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 1):
--   viewer_scope_detachment_ids()      (a) detachment_supervisors, any position, (b) detachments of the caller's SA stores, (c) head-client detachments
--   viewer_scope_store_ids()           the caller's sa_store_assignments stores + head stores (a store of ANOTHER client never joins through its detachment)
--   viewer_employee_ids()              the caller's employee ids (sa / supervisor accounts only: a guard gains no DTR read)
--   viewer_coverage_detachment_ids()   detachments of ALL the caller's non-revoked coverage rows (past windows included)
--   viewer_covers(det, date)           non-revoked coverage row of the caller covering that date, inclusive both ends
--   viewer_coverage_window_detachments() / _froms() / _untils()   the same windows as three PARALLEL arrays (policies unnest them once per statement
--                                      instead of calling viewer_covers() per row; PERF-1)
--   actor_scope_detachment_ids(uuid) / actor_scope_store_ids(uuid)   service_role-only twins for an explicit actor
-- Every helper returns '{}' / false for an inactive caller and for an account whose roles carry neither sa nor supervisor.
begin;
create extension if not exists pgtap with schema extensions;
select plan(73);

-- sorted text of a uuid[] so assertions do not depend on array order
create function pg_temp.s(p uuid[]) returns text language sql immutable as $$ select coalesce((select string_agg(x::text, ',' order by x::text) from unnest(p) x), '') $$;
grant execute on function pg_temp.s(uuid[]) to public;

-- ---- fixtures (privileged connection) ---------------------------------------------------------------------------------------
-- users:  dc supervisor | sa (sa+supervisor) | alias (linked login of sa) | san (sa, store on a null-detachment store) | head (sa, head of HC)
--         gd (guard role, has a supervisor row) | ina (inactive supervisor with a row) | strip (guard role, keeps a coverage row)
--         cov (supervisor, coverage rows: live window at B, revoked at C, past window at D) | none (supervisor, nothing)
insert into auth.users (id, email, aud, role)
select ('26100000-0000-4000-8000-0000000000' || s)::uuid, 'pgtap-vsh-' || s || '@pgtap.invalid', 'authenticated', 'authenticated'
  from unnest(array['01','02','03','04','05','06','07','08','09','10']) s;
update public.profiles set roles = array['supervisor'],       status = 'active'   where id = '26100000-0000-4000-8000-000000000001';
update public.profiles set roles = array['sa','supervisor'],  status = 'active'   where id = '26100000-0000-4000-8000-000000000002';
update public.profiles set roles = array['sa','supervisor'],  status = 'active'   where id = '26100000-0000-4000-8000-000000000003';
update public.profiles set roles = array['sa','supervisor'],  status = 'active'   where id = '26100000-0000-4000-8000-000000000004';
update public.profiles set roles = array['sa'],               status = 'active'   where id = '26100000-0000-4000-8000-000000000005';
update public.profiles set roles = array['guard'],            status = 'active'   where id = '26100000-0000-4000-8000-000000000006';
update public.profiles set roles = array['supervisor'],       status = 'inactive' where id = '26100000-0000-4000-8000-000000000007';
update public.profiles set roles = array['guard'],            status = 'active'   where id = '26100000-0000-4000-8000-000000000008';
update public.profiles set roles = array['supervisor'],       status = 'active'   where id = '26100000-0000-4000-8000-000000000009';
update public.profiles set roles = array['supervisor'],       status = 'active'   where id = '26100000-0000-4000-8000-000000000010';

insert into public.clients (id, name) values
  ('26100000-0000-4000-8000-0000000000c1', 'pgTAP VSH head client'),
  ('26100000-0000-4000-8000-0000000000c2', 'pgTAP VSH other client');
-- a1 DC site · a2 SA-position site · a3 SA store's site · h1 h2 head client sites · b c d coverage sites
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('26100000-0000-4000-8000-0000000000a1', 'pgTAP VSH A1', 'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000a2', 'pgTAP VSH A2', 'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000a3', 'pgTAP VSH A3', 'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000b1', 'pgTAP VSH H1', 'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000b2', 'pgTAP VSH H2', 'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000d1', 'pgTAP VSH B',  'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000d2', 'pgTAP VSH C',  'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('26100000-0000-4000-8000-0000000000d3', 'pgTAP VSH D',  'NCR', 'Pgtap City', '26100000-0000-4000-8000-0000000000c2', '2025-01-01');
-- s1: store of detachment a3 · sn: store with NO detachment · sh1: head-client store, no detachment · sh2: no client, detachment h1
-- sh3: ANOTHER client but its detachment (h1) belongs to the head client
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('26100000-0000-4000-8000-0000000000e1', 'pgTAP VSH S1',  'NCR', null, '26100000-0000-4000-8000-0000000000a3'),
  ('26100000-0000-4000-8000-0000000000e2', 'pgTAP VSH SN',  'NCR', null, null),
  ('26100000-0000-4000-8000-0000000000e3', 'pgTAP VSH SH1', 'NCR', '26100000-0000-4000-8000-0000000000c1', null),
  ('26100000-0000-4000-8000-0000000000e4', 'pgTAP VSH SH2', 'NCR', null, '26100000-0000-4000-8000-0000000000b1'),
  ('26100000-0000-4000-8000-0000000000e5', 'pgTAP VSH SH3', 'NCR', '26100000-0000-4000-8000-0000000000c2', '26100000-0000-4000-8000-0000000000b1');
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  ('26100000-0000-4000-8000-0000000000f1', 'supervisor', 'on_duty', '26100000-0000-4000-8000-000000000001', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f2', 'sa',         'on_duty', '26100000-0000-4000-8000-000000000002', array['26100000-0000-4000-8000-000000000003']::uuid[]),
  ('26100000-0000-4000-8000-0000000000f4', 'sa',         'on_duty', '26100000-0000-4000-8000-000000000004', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f5', 'sa',         'on_duty', '26100000-0000-4000-8000-000000000005', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f6', 'guard',      'on_duty', '26100000-0000-4000-8000-000000000006', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f7', 'supervisor', 'on_duty', '26100000-0000-4000-8000-000000000007', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f8', 'guard',      'on_duty', '26100000-0000-4000-8000-000000000008', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000f9', 'supervisor', 'on_duty', '26100000-0000-4000-8000-000000000009', '{}'::uuid[]),
  ('26100000-0000-4000-8000-0000000000fa', 'supervisor', 'on_duty', '26100000-0000-4000-8000-000000000010', '{}'::uuid[]);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('26100000-0000-4000-8000-0000000000a1', '26100000-0000-4000-8000-0000000000f1', 'Detachment Commander'),
  ('26100000-0000-4000-8000-0000000000a2', '26100000-0000-4000-8000-0000000000f2', 'Security Assistant'),
  ('26100000-0000-4000-8000-0000000000a1', '26100000-0000-4000-8000-0000000000f6', 'Supervisor'),
  ('26100000-0000-4000-8000-0000000000a1', '26100000-0000-4000-8000-0000000000f7', 'Detachment Commander');
-- the SA also holds a store assignment (its detachment a3 joins the scope); san holds a store with no detachment
insert into public.sa_store_assignments (sa_id, store_id) values
  ('26100000-0000-4000-8000-0000000000f2', '26100000-0000-4000-8000-0000000000e1'),
  ('26100000-0000-4000-8000-0000000000f4', '26100000-0000-4000-8000-0000000000e2');
insert into public.sa_client_heads (employee_id, client_id) values
  ('26100000-0000-4000-8000-0000000000f5', '26100000-0000-4000-8000-0000000000c1');
-- coverage: cov (f9) live window at B 2026-11-10..12, a REVOKED window at C, a PAST window at D; strip (f8) keeps a window at B
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  ('26100000-0000-4000-8000-0000000000d1', '26100000-0000-4000-8000-0000000000f9', '2026-11-10', '2026-11-12', null),
  ('26100000-0000-4000-8000-0000000000d2', '26100000-0000-4000-8000-0000000000f9', '2026-11-10', '2026-11-12', now()),
  ('26100000-0000-4000-8000-0000000000d3', '26100000-0000-4000-8000-0000000000f9', '2026-01-01', '2026-01-05', null),
  ('26100000-0000-4000-8000-0000000000d1', '26100000-0000-4000-8000-0000000000f8', '2026-11-10', '2026-11-12', null),
  ('26100000-0000-4000-8000-0000000000d1', '26100000-0000-4000-8000-0000000000f7', '2026-11-10', '2026-11-12', null);

-- the policies' window test, verbatim (PERF-1): plain SQL over the three window arrays, no per-row DEFINER call
create function pg_temp.w(p_det uuid, p_date date) returns boolean language sql stable as $$
  select exists (
    select 1
      from unnest(
        (select public.viewer_coverage_window_detachments())::uuid[],
        (select public.viewer_coverage_window_froms())::date[],
        (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
     where w.d = p_det and p_date between w.f and w.u)
$$;
grant execute on function pg_temp.w(uuid, date) to public;

-- ---- shape and grants -------------------------------------------------------------------------------------------------------
select has_function('public', 'viewer_scope_detachment_ids', array[]::text[], 'viewer_scope_detachment_ids() exists');
select has_function('public', 'viewer_scope_store_ids', array[]::text[], 'viewer_scope_store_ids() exists');
select has_function('public', 'viewer_employee_ids', array[]::text[], 'viewer_employee_ids() exists');
select has_function('public', 'viewer_coverage_detachment_ids', array[]::text[], 'viewer_coverage_detachment_ids() exists');
select has_function('public', 'viewer_covers', array['uuid', 'date'], 'viewer_covers(uuid, date) exists');
select has_function('public', 'viewer_coverage_window_detachments', array[]::text[], 'viewer_coverage_window_detachments() exists');
select has_function('public', 'viewer_coverage_window_froms', array[]::text[], 'viewer_coverage_window_froms() exists');
select has_function('public', 'viewer_coverage_window_untils', array[]::text[], 'viewer_coverage_window_untils() exists');
select has_function('public', 'actor_scope_detachment_ids', array['uuid'], 'actor_scope_detachment_ids(uuid) exists');
select has_function('public', 'actor_scope_store_ids', array['uuid'], 'actor_scope_store_ids(uuid) exists');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('viewer_scope_detachment_ids','viewer_scope_store_ids','viewer_employee_ids','viewer_coverage_detachment_ids','viewer_covers','viewer_coverage_window_detachments','viewer_coverage_window_froms','viewer_coverage_window_untils','actor_scope_detachment_ids','actor_scope_store_ids')
            and p.prosecdef and p.provolatile = 's' and p.proconfig @> array['search_path=""']), 10,
  'all ten are SECURITY DEFINER, STABLE, search_path = empty');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.pronamespace = 'public'::regnamespace and a.grantee in (0, 'anon'::regrole)
                         and p.proname in ('viewer_scope_detachment_ids','viewer_scope_store_ids','viewer_employee_ids','viewer_coverage_detachment_ids','viewer_covers','viewer_coverage_window_detachments','viewer_coverage_window_froms','viewer_coverage_window_untils','actor_scope_detachment_ids','actor_scope_store_ids')),
  'PUBLIC and anon hold no EXECUTE on any of them');
select ok(has_function_privilege('authenticated', 'public.viewer_scope_detachment_ids()', 'EXECUTE') and has_function_privilege('authenticated', 'public.viewer_scope_store_ids()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.viewer_employee_ids()', 'EXECUTE') and has_function_privilege('authenticated', 'public.viewer_coverage_detachment_ids()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.viewer_covers(uuid,date)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.viewer_coverage_window_detachments()', 'EXECUTE') and has_function_privilege('authenticated', 'public.viewer_coverage_window_froms()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.viewer_coverage_window_untils()', 'EXECUTE'), 'authenticated may execute the eight viewer_* helpers');
select ok(not has_function_privilege('authenticated', 'public.actor_scope_detachment_ids(uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.actor_scope_store_ids(uuid)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.actor_scope_detachment_ids(uuid)', 'EXECUTE') and has_function_privilege('service_role', 'public.actor_scope_store_ids(uuid)', 'EXECUTE'),
  'the actor_scope_* twins are service_role only');

-- ---- anon and authenticated-on-actor_* are refused --------------------------------------------------------------------------
set local role anon;
select throws_ok($$ select public.viewer_scope_detachment_ids() $$, '42501', null, 'anon cannot call viewer_scope_detachment_ids');
select throws_ok($$ select public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-10') $$, '42501', null, 'anon cannot call viewer_covers');
select throws_ok($$ select public.viewer_coverage_window_detachments() $$, '42501', null, 'anon cannot call viewer_coverage_window_detachments');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000002') $$, '42501', null, 'authenticated cannot call actor_scope_detachment_ids');
select throws_ok($$ select public.actor_scope_store_ids('26100000-0000-4000-8000-000000000002') $$, '42501', null, 'authenticated cannot call actor_scope_store_ids');
reset role;

-- ---- the DC: its own detachment only ----------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '26100000-0000-4000-8000-0000000000a1', 'a DC: scope = the detachment they command');
select is(pg_temp.s(public.viewer_scope_store_ids()), '', 'a DC: no stores');
select is(pg_temp.s(public.viewer_employee_ids()), '26100000-0000-4000-8000-0000000000f1', 'a supervisor account: viewer_employee_ids = their employee id');
select is(pg_temp.s(public.viewer_coverage_detachment_ids()), '', 'a DC with no coverage: no coverage detachments');
select is(cardinality(public.viewer_coverage_window_detachments()) + cardinality(public.viewer_coverage_window_froms()) + cardinality(public.viewer_coverage_window_untils()), 0, 'a DC with no coverage: the three window arrays are empty');
reset role;

-- ---- the SA: SA position + the store's detachment; alias login = the same arrays ---------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '26100000-0000-4000-8000-0000000000a2,26100000-0000-4000-8000-0000000000a3', 'an SA: SA-position detachment + the detachment of their assigned store');
select is(pg_temp.s(public.viewer_scope_store_ids()), '26100000-0000-4000-8000-0000000000e1', 'an SA: their assigned store');
select is(pg_temp.s(public.viewer_employee_ids()), '26100000-0000-4000-8000-0000000000f2', 'an SA: their employee id');
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '26100000-0000-4000-8000-0000000000a2,26100000-0000-4000-8000-0000000000a3', 'the linked (alias) login: the same detachments as the primary');
select is(pg_temp.s(public.viewer_scope_store_ids()), '26100000-0000-4000-8000-0000000000e1', 'the linked (alias) login: the same stores');
select is(pg_temp.s(public.viewer_employee_ids()), '26100000-0000-4000-8000-0000000000f2', 'the linked (alias) login: the primary employee id');
reset role;

-- ---- an SA whose store has no detachment: stores only -----------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '', 'an SA on a null-detachment store: no detachments');
select is(pg_temp.s(public.viewer_scope_store_ids()), '26100000-0000-4000-8000-0000000000e2', 'an SA on a null-detachment store: that store');
reset role;

-- ---- the head SA with NO personal assignment --------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '26100000-0000-4000-8000-0000000000b1,26100000-0000-4000-8000-0000000000b2', 'a head SA: every detachment of the head client');
select is(pg_temp.s(public.viewer_scope_store_ids()), '26100000-0000-4000-8000-0000000000e3,26100000-0000-4000-8000-0000000000e4',
  'a head SA: the head-client store with no detachment AND the client-less store of a head detachment');
select ok(not ('26100000-0000-4000-8000-0000000000e5'::uuid = any (public.viewer_scope_store_ids())),
  'a head SA: a store of ANOTHER client under a head detachment is NOT in scope (port of head.test.ts "own client wins")');
reset role;

-- ---- accounts that must get nothing -----------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '', 'roles {guard} with a detachment_supervisors row: no scope');
select is(pg_temp.s(public.viewer_employee_ids()), '', 'a plain guard: viewer_employee_ids is empty (no DTR read for guards)');
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '', 'an INACTIVE supervisor: no detachments');
select is(pg_temp.s(public.viewer_scope_store_ids()) || pg_temp.s(public.viewer_employee_ids()) || pg_temp.s(public.viewer_coverage_detachment_ids()), '', 'an INACTIVE supervisor: no stores, employees or coverage');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-10'), 'an INACTIVE supervisor: viewer_covers is false');
select is(cardinality(public.viewer_coverage_window_detachments()) + cardinality(public.viewer_coverage_window_froms()) + cardinality(public.viewer_coverage_window_untils()), 0, 'an INACTIVE supervisor with a live coverage row: the three window arrays are empty');
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000010","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_scope_detachment_ids()) || pg_temp.s(public.viewer_scope_store_ids()) || pg_temp.s(public.viewer_coverage_detachment_ids()), '', 'an unassigned supervisor: nothing in scope');
select is(pg_temp.s(public.viewer_employee_ids()), '26100000-0000-4000-8000-0000000000fa', 'an unassigned supervisor still has their own employee id (own-rows arm)');
reset role;

-- ---- coverage ---------------------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000009","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_coverage_detachment_ids()), '26100000-0000-4000-8000-0000000000d1,26100000-0000-4000-8000-0000000000d3',
  'viewer_coverage_detachment_ids: the live and the PAST window, not the revoked one');
select is(pg_temp.s(public.viewer_scope_detachment_ids()), '', 'coverage is not part of viewer_scope_detachment_ids (date-bound)');
select is(array_to_string(public.viewer_coverage_window_detachments(), ','), '26100000-0000-4000-8000-0000000000d1,26100000-0000-4000-8000-0000000000d3', 'window detachments: the live and the PAST window (ordered by detachment), not the revoked one');
select is(array_to_string(public.viewer_coverage_window_froms(), ','), '2026-11-10,2026-01-01', 'window froms: parallel to the detachments');
select is(array_to_string(public.viewer_coverage_window_untils(), ','), '2026-11-12,2026-01-05', 'window untils: parallel to the detachments');
select ok(not pg_temp.w('26100000-0000-4000-8000-0000000000d1', '2026-11-09'), 'window test: the day before the window is false');
select ok(pg_temp.w('26100000-0000-4000-8000-0000000000d1', '2026-11-10'), 'window test: the first day is true');
select ok(pg_temp.w('26100000-0000-4000-8000-0000000000d1', '2026-11-12'), 'window test: the last day is true');
select ok(not pg_temp.w('26100000-0000-4000-8000-0000000000d1', '2026-11-13'), 'window test: the day after the window is false');
select ok(pg_temp.w('26100000-0000-4000-8000-0000000000d3', '2026-01-05'), 'window test: a PAST window still covers its own last day');
select ok(not pg_temp.w('26100000-0000-4000-8000-0000000000d3', '2026-01-06'), 'window test: ... and not the day after');
select ok(not pg_temp.w('26100000-0000-4000-8000-0000000000d2', '2026-11-11'), 'window test: a REVOKED window is false');
select is((select count(*)::int from unnest(array['26100000-0000-4000-8000-0000000000d1','26100000-0000-4000-8000-0000000000d2','26100000-0000-4000-8000-0000000000d3','26100000-0000-4000-8000-0000000000a1']::uuid[]) det,
                  generate_series('2025-12-25'::date, '2026-11-20'::date, interval '1 day') g
            where pg_temp.w(det, g::date) is distinct from public.viewer_covers(det, g::date)), 0,
  'window test == viewer_covers for every (detachment, day) tried: the array form has the scalar form''s semantics');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-09'), 'viewer_covers: the day before the window is false');
select ok(public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-10'), 'viewer_covers: the first day is true');
select ok(public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-12'), 'viewer_covers: the last day is true');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-13'), 'viewer_covers: the day after the window is false');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000d2', '2026-11-11'), 'viewer_covers: a REVOKED window is false');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000a1', '2026-11-11'), 'viewer_covers: a detachment with no coverage row is false');
reset role;
-- active user whose roles were stripped to {guard} but who keeps a non-revoked coverage row
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26100000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select is(pg_temp.s(public.viewer_coverage_detachment_ids()), '', 'roles stripped to {guard}: viewer_coverage_detachment_ids is empty');
select ok(not public.viewer_covers('26100000-0000-4000-8000-0000000000d1', '2026-11-11'), 'roles stripped to {guard}: viewer_covers is false despite a live coverage row');
select is(cardinality(public.viewer_coverage_window_detachments()) + cardinality(public.viewer_coverage_window_froms()) + cardinality(public.viewer_coverage_window_untils()), 0, 'roles stripped to {guard}: the three window arrays are empty despite a live coverage row');
reset role;

-- ---- the actor twins, as service_role ---------------------------------------------------------------------------------------
set local role service_role;
select is(pg_temp.s(public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000002')), '26100000-0000-4000-8000-0000000000a2,26100000-0000-4000-8000-0000000000a3', 'actor_scope_detachment_ids(SA) = the SA''s viewer array');
select is(pg_temp.s(public.actor_scope_store_ids('26100000-0000-4000-8000-000000000002')), '26100000-0000-4000-8000-0000000000e1', 'actor_scope_store_ids(SA) = the SA''s viewer array');
select is(pg_temp.s(public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000003')), '26100000-0000-4000-8000-0000000000a2,26100000-0000-4000-8000-0000000000a3', 'actor_scope_detachment_ids(alias login) = the primary''s');
select is(pg_temp.s(public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000005')), '26100000-0000-4000-8000-0000000000b1,26100000-0000-4000-8000-0000000000b2', 'actor_scope_detachment_ids resolves the head clients of the ACTOR, not auth.uid()');
select is(pg_temp.s(public.actor_scope_store_ids('26100000-0000-4000-8000-000000000005')), '26100000-0000-4000-8000-0000000000e3,26100000-0000-4000-8000-0000000000e4', 'actor_scope_store_ids resolves the head stores of the actor');
select is(pg_temp.s(public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000007')) || pg_temp.s(public.actor_scope_store_ids('26100000-0000-4000-8000-000000000007')), '', 'an inactive actor: empty');
select is(pg_temp.s(public.actor_scope_detachment_ids('26100000-0000-4000-8000-000000000006')), '', 'a guard-role actor: empty');
select is(pg_temp.s(public.actor_scope_detachment_ids(null)), '', 'a null actor: empty');
reset role;

select * from finish();
rollback;
