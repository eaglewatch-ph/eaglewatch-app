-- Proof for public.mcdo_last_soundoffs(p_detachment_ids uuid[], p_since timestamptz) (migration 20261125100100). Run by `supabase test db`.
-- Everything rolls back; synthetic fixtures only.
--
-- Under test: the latest live sound-off (any type) per given detachment at or after p_since; deleted and too-old rows ignored; ids with
-- none absent; duplicate ids once; empty / null array nothing. SECURITY INVOKER, so guard_soundoffs' RLS decides what each caller sees:
-- a service-role style privileged read sees every row, an SA sees the rows of the detachments they are assigned to, a plain guard sees only the sound-offs they submitted.
-- Grants: anon refused (42501); authenticated and service_role allowed.
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

-- ---- fixtures, as the privileged connection --------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('f1540000-0000-4000-8000-0000000000a1', 'pgtap-mls-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f1540000-0000-4000-8000-0000000000a2', 'pgtap-mls-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'],    status = 'active' where id = 'f1540000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'f1540000-0000-4000-8000-0000000000a2';
insert into public.clients (id, name) values ('f1540000-0000-4000-8000-0000000000c1', 'pgTAP MLS client');
insert into public.detachments (id, name, area, city, client_id) values
  ('f1540000-0000-4000-8000-0000000000d1', 'pgTAP MLS A', 'NCR', 'Pgtap City', 'f1540000-0000-4000-8000-0000000000c1'),
  ('f1540000-0000-4000-8000-0000000000d2', 'pgTAP MLS B', 'NCR', 'Pgtap City', 'f1540000-0000-4000-8000-0000000000c1'),
  ('f1540000-0000-4000-8000-0000000000d3', 'pgTAP MLS C', 'NCR', 'Pgtap City', 'f1540000-0000-4000-8000-0000000000c1'),
  ('f1540000-0000-4000-8000-0000000000d4', 'pgTAP MLS D', 'NCR', 'Pgtap City', 'f1540000-0000-4000-8000-0000000000c1'),
  ('f1540000-0000-4000-8000-0000000000d5', 'pgTAP MLS E', 'NCR', 'Pgtap City', 'f1540000-0000-4000-8000-0000000000c1');
insert into public.employees (id, employee_type) values
  ('f1540000-0000-4000-8000-0000000000f1', 'guard'), ('f1540000-0000-4000-8000-0000000000f2', 'guard');
-- Since the SA + supervisor row scope (20261201100100) an SA reads sound-offs of THEIR detachments only: the SA is assigned to A and D
-- (the two detachments the SA assertion below asks about).
insert into public.employees (id, employee_type, user_id) values ('f1540000-0000-4000-8000-0000000000f3', 'sa', 'f1540000-0000-4000-8000-0000000000a1');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('f1540000-0000-4000-8000-0000000000d1', 'f1540000-0000-4000-8000-0000000000f3', 'Security Assistant'),
  ('f1540000-0000-4000-8000-0000000000d4', 'f1540000-0000-4000-8000-0000000000f3', 'Security Assistant');
-- A: three live rows (latest 03-12 10:00 = an 'end'), one NEWER but trashed row (03-13), one older than the window
-- B: only a row before the window (absent), C: only a trashed row (absent), D: one row filed by the guard user U2 (U2 sees it, others via role), E: nothing
-- Triggers are off for these rows (the DTR triggers are not under test and would compute hours from the fixtures).
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  ('f1540000-0000-4000-8000-000000000101', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  ('f1540000-0000-4000-8000-000000000102', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-03-11 20:00+08', null),
  ('f1540000-0000-4000-8000-000000000103', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d1', 'NS', 'end',   '2026-03-12 10:00+08', null),
  ('f1540000-0000-4000-8000-000000000104', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-13 09:00+08', '2026-03-14 00:00+08'),
  ('f1540000-0000-4000-8000-000000000105', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-02-20 09:00+08', null),
  ('f1540000-0000-4000-8000-000000000201', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-01 09:00+08', null),
  ('f1540000-0000-4000-8000-000000000301', 'f1540000-0000-4000-8000-0000000000f1', 'f1540000-0000-4000-8000-0000000000a1', 'f1540000-0000-4000-8000-0000000000d3', 'DS', 'start', '2026-03-12 09:00+08', '2026-03-13 00:00+08'),
  ('f1540000-0000-4000-8000-000000000401', 'f1540000-0000-4000-8000-0000000000f2', 'f1540000-0000-4000-8000-0000000000a2', 'f1540000-0000-4000-8000-0000000000d4', 'DS', 'start', '2026-03-09 09:00+08', null);
set local session_replication_role = origin;

-- ---- shape and grants ------------------------------------------------------------------------------------------------------
select has_function('public', 'mcdo_last_soundoffs', array['uuid[]', 'timestamp with time zone'], 'the grouped lookback function exists');
select ok((select not prosecdef and provolatile = 's' and proconfig @> array['search_path=public, pg_temp'] from pg_proc
            where oid = 'public.mcdo_last_soundoffs(uuid[],timestamptz)'::regprocedure), 'SECURITY INVOKER, STABLE, search_path pinned');
select ok(not has_function_privilege('anon', 'public.mcdo_last_soundoffs(uuid[],timestamptz)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.mcdo_last_soundoffs(uuid[],timestamptz)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.mcdo_last_soundoffs(uuid[],timestamptz)', 'EXECUTE'), 'EXECUTE: anon no; authenticated and service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.mcdo_last_soundoffs(uuid[],timestamptz)'::regprocedure and a.grantee = 0), 'PUBLIC holds no EXECUTE');

set local role anon;
select throws_ok($$ select * from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01 00:00+08') $$, '42501', null, 'anon cannot call it');
reset role;

-- ---- behaviour: privileged connection (RLS bypassed), the function's own semantics ----------------------------------------------
select is((select last_submitted_at from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01 00:00+08')),
  '2026-03-12 10:00+08'::timestamptz, 'the latest LIVE row of any type wins (a newer trashed row and an older row are ignored)');
select is((select count(*)::int from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-02 00:00+08')), 0, 'a detachment whose only row is before p_since is absent');
select is((select last_submitted_at from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-01 09:00+08')),
  '2026-03-01 09:00+08'::timestamptz, 'p_since is inclusive (>=)');
select is((select count(*)::int from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d3']::uuid[], '2026-03-01 00:00+08')), 0, 'a detachment whose only row is trashed is absent');
select is((select count(*)::int from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d5']::uuid[], '2026-03-01 00:00+08')), 0, 'a detachment with no sound-offs is absent');
select results_eq($$ select detachment_id, last_submitted_at from public.mcdo_last_soundoffs(array[
    'f1540000-0000-4000-8000-0000000000d1', 'f1540000-0000-4000-8000-0000000000d2', 'f1540000-0000-4000-8000-0000000000d1',
    'f1540000-0000-4000-8000-0000000000d3', 'f1540000-0000-4000-8000-0000000000d4', 'f1540000-0000-4000-8000-0000000000d5']::uuid[], '2026-03-01 00:00+08') order by 1 $$,
  $$ values ('f1540000-0000-4000-8000-0000000000d1'::uuid, '2026-03-12 10:00+08'::timestamptz),
            ('f1540000-0000-4000-8000-0000000000d2'::uuid, '2026-03-01 09:00+08'::timestamptz),
            ('f1540000-0000-4000-8000-0000000000d4'::uuid, '2026-03-09 09:00+08'::timestamptz) $$,
  'a mixed list answers one row per id that has a live row, once per id even when the id is listed twice');
select is((select count(*)::int from public.mcdo_last_soundoffs(array[]::uuid[], '2026-03-01 00:00+08')), 0, 'an empty array gives nothing');
select is((select count(*)::int from public.mcdo_last_soundoffs(null, '2026-03-01 00:00+08')), 0, 'a null array gives nothing');

-- ---- RLS: the function runs as the CALLER, so guard_soundoffs' policy still decides ----------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1540000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d1', 'f1540000-0000-4000-8000-0000000000d4']::uuid[], '2026-03-01 00:00+08')), 2,
  'an SA assigned to both detachments sees the last sound-off of both (read own or higher is row-scoped)');
select set_config('request.jwt.claims', '{"sub":"f1540000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq($$ select detachment_id from public.mcdo_last_soundoffs(array['f1540000-0000-4000-8000-0000000000d1', 'f1540000-0000-4000-8000-0000000000d4']::uuid[], '2026-03-01 00:00+08') $$,
  $$ values ('f1540000-0000-4000-8000-0000000000d4'::uuid) $$,
  'a plain guard sees only the detachment where the sound-off is their own: RLS applies through the function');
reset role;

select * from finish();
rollback;
