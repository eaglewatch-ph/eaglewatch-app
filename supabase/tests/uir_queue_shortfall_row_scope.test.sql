-- Migration 20261219100600 (PR B Task 17, #2260 + PR A R2-F2 + #2278) and 20261230100400 (uir_scope_count, the "Total UIR" card): the own-scope predicate of uir_queue_section, uir_shortfall_by_guard and uir_scope_count is
-- `detachment_id = any(detachments) or (detachment_id is null and store_id = any(stores))` (the rule lib/uir/row-scope.ts applies app-side), so a row at a
-- COVERED detachment whose store is an own store is no longer counted as OWN. Synthetic fixtures, privileged connection (the functions are SECURITY INVOKER; the
-- predicate, not RLS, is under test), everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- UIRs-required switch (PR C): the fixture's detachments belong to a REQUIRED client with a NULL since (counts from the beginning, like McDonald's), so these
-- historical dates still count. Written with the since trigger off, inside the test transaction.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('b6b60000-0000-4000-8000-000000000c01', 'pgTAP RS fixture client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values
  ('b6b60000-0000-4000-8000-0000000000d1', 'PGTAP-RS own detachment', 'NCR', 'Manila', 'b6b60000-0000-4000-8000-000000000c01'),
  ('b6b60000-0000-4000-8000-0000000000d2', 'PGTAP-RS covered detachment', 'NCR', 'Manila', 'b6b60000-0000-4000-8000-000000000c01');
insert into public.stores (id, name, area, detachment_id) values
  ('b6b60000-0000-4000-8000-0000000000e1', 'PGTAP-RS own store', 'NCR', 'b6b60000-0000-4000-8000-0000000000d1');
insert into auth.users (id, email, aud, role) values ('b6b60000-0000-4000-8000-0000000000a1', 'pgtap-rs@pgtap.invalid', 'authenticated', 'authenticated');
-- g1 = guard of the OWN store on duty at the COVERED detachment; g2 = own store at the own detachment; g3 = own store, detachment-less row
insert into public.employees (id, employee_type) values
  ('b6b60000-0000-4000-8000-000000000001', 'guard'), ('b6b60000-0000-4000-8000-000000000002', 'guard'), ('b6b60000-0000-4000-8000-000000000003', 'guard'),
  ('b6b60000-0000-4000-8000-000000000004', 'guard'), ('b6b60000-0000-4000-8000-000000000005', 'guard'), ('b6b60000-0000-4000-8000-000000000006', 'guard');   -- g4..g6 file the UIRs only (their guard-days would otherwise drop out of the shortfall at 2+ UIRs)

set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  ('b6b60000-0000-4000-8000-000000000001', 'b6b60000-0000-4000-8000-0000000000a1', 'b6b60000-0000-4000-8000-0000000000e1', 'b6b60000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-10 09:00+08'),
  ('b6b60000-0000-4000-8000-000000000002', 'b6b60000-0000-4000-8000-0000000000a1', 'b6b60000-0000-4000-8000-0000000000e1', 'b6b60000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08'),
  ('b6b60000-0000-4000-8000-000000000003', 'b6b60000-0000-4000-8000-0000000000a1', 'b6b60000-0000-4000-8000-0000000000e1', null,                                   'DS', 'start', '2026-03-10 09:00+08');
-- 200 COVERED rows (own store, covered detachment, NEWER) + 50 own-detachment rows + 1 detachment-less row at the own store
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, created_at, review_status, what_text)
select ('b6b60001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'b6b60000-0000-4000-8000-000000000004', 'b6b60000-0000-4000-8000-0000000000a1',
       'b6b60000-0000-4000-8000-0000000000d2', 'b6b60000-0000-4000-8000-0000000000e1', '2026-03-10 09:00+08', '2026-03-12 00:00+08'::timestamptz + n * interval '1 minute', 'pending', 'covered ' || n
from generate_series(1, 200) n;
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, created_at, review_status, what_text)
select ('b6b60002-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'b6b60000-0000-4000-8000-000000000005', 'b6b60000-0000-4000-8000-0000000000a1',
       'b6b60000-0000-4000-8000-0000000000d1', 'b6b60000-0000-4000-8000-0000000000e1', '2026-03-10 09:00+08', '2026-03-11 00:00+08'::timestamptz + n * interval '1 minute', 'pending', 'own ' || n
from generate_series(1, 50) n;
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, created_at, review_status, what_text) values
  ('b6b60003-0000-4000-8000-000000000001', 'b6b60000-0000-4000-8000-000000000006', 'b6b60000-0000-4000-8000-0000000000a1', null, 'b6b60000-0000-4000-8000-0000000000e1',
   '2026-03-10 09:00+08', '2026-03-11 00:00+08', 'pending', 'own detachment-less');
reset session_replication_role;

create function pg_temp.sf(p_stores uuid[], p_dets uuid[]) returns text language sql stable as $$
  select coalesce(string_agg(right(guard_id::text, 1), ',' order by guard_id), '')
    from public.uir_shortfall_by_guard(p_stores, p_dets, '2026-03-10', '2026-03-10') $$;
create function pg_temp.q(p_stores uuid[], p_dets uuid[], p_size int) returns text language sql stable as $$
  select count(*) || '/' || coalesce(max(total_count), 0) || '/' || count(*) filter (where detachment_id = 'b6b60000-0000-4000-8000-0000000000d2')
    from public.uir_queue_section(p_stores, p_dets, 'pending', null, null, null, null, null, false, 1, p_size, null) $$;
grant execute on function pg_temp.sf(uuid[], uuid[]), pg_temp.q(uuid[], uuid[], int) to public;

-- ---- uir_shortfall_by_guard ------------------------------------------------------------------------------------------------------------------
-- service_role claims (the db role stays privileged): uir_guard_day_counts, which the reader takes its counts from, returns nothing without claims
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.sf(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[]), '2,3',
  'OWN call (own store + own detachment): g2 and the detachment-less g3 only; g1, on duty at the COVERED detachment, is not own although its store is');
select is(pg_temp.sf('{}'::uuid[], array['b6b60000-0000-4000-8000-0000000000d2']::uuid[]), '1',
  'COVERAGE call (covered detachment only): g1, whose home store is an own store, is counted at the covered site');
select is(pg_temp.sf(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1', 'b6b60000-0000-4000-8000-0000000000d2']::uuid[]), '1,2,3',
  'own store + both detachments: everyone');
select is(pg_temp.sf(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[]), '3',
  'store arm only: ONLY the detachment-less row (a row with a detachment is judged by its detachment)');
select is(pg_temp.sf('{}'::uuid[], '{}'::uuid[]), '', 'empty scope: nothing');
select is(pg_temp.sf(null, array['b6b60000-0000-4000-8000-0000000000d1']::uuid[]), '2', 'NULL store array: the detachment arm still answers');
select is(pg_temp.sf(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], null), '3', 'NULL detachment array: the store arm still answers for the detachment-less row');

-- ---- uir_queue_section: count / total_count / covered rows in the page -------------------------------------------------------------------------
select is(pg_temp.q(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], 100), '51/51/0',
  'OWN slice: 50 own-detachment UIRs + the detachment-less one = 51; none of the 200 covered rows (their store is own, their detachment is not)');
select is(pg_temp.q(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], 10), '10/51/0',
  'OWN slice, page of 10: the page is filled from own rows (the cap applies AFTER scope) and total_count is 51');
select is(pg_temp.q('{}'::uuid[], array['b6b60000-0000-4000-8000-0000000000d2']::uuid[], 100), '100/200/100', 'COVERAGE slice: the 200 covered rows (page of 100 shows 100)');
select is(pg_temp.q(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1', 'b6b60000-0000-4000-8000-0000000000d2']::uuid[], 1), '1/251/1',
  'both arrays: 251 rows, newest first (a covered row)');
select is(pg_temp.q(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[], 100), '1/1/0', 'store arm only: the single detachment-less UIR');
select is(pg_temp.q('{}'::uuid[], '{}'::uuid[], 100), '0/0/0', 'empty scope: nothing');

-- ---- uir_scope_count (the "Total UIR" card; migration 20261230100400) -----------------------------------------------------------------------------
-- Failure caught: the card counted a row whose detachment is NOT in the supplied detachment list although its store is in the store list (here the 200 covered rows when only the own
-- detachment is passed; old rule `store_id = any(stores) or detachment_id = any(dets)`), so it disagreed with the list sections. A covered detachment that IS passed still counts (251 below).
create function pg_temp.sc(p_stores uuid[], p_dets uuid[]) returns bigint language sql stable as $$
  select public.uir_scope_count(p_stores, p_dets, 'pending') $$;
grant execute on function pg_temp.sc(uuid[], uuid[]) to public;
select is(pg_temp.sc(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[]), 51::bigint,
  'Total UIR, OWN call: 50 own-detachment UIRs + the detachment-less one = 51; none of the 200 covered rows (their store is own, their detachment is not)');
select is(pg_temp.sc(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1', 'b6b60000-0000-4000-8000-0000000000d2']::uuid[]), 251::bigint,
  'Total UIR, covered detachment passed: the 200 covered rows count again (251)');
select is(pg_temp.sc('{}'::uuid[], array['b6b60000-0000-4000-8000-0000000000d2']::uuid[]), 200::bigint, 'Total UIR, COVERAGE call: the 200 covered rows');
select is(pg_temp.sc(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[]), 1::bigint, 'Total UIR, store arm only: the single detachment-less UIR');
select is(pg_temp.sc('{}'::uuid[], '{}'::uuid[]), 0::bigint, 'Total UIR, empty scope: nothing');
select is(pg_temp.sc(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[]),
  (select max(total_count) from public.uir_queue_section(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], 'pending', null, null, null, null, null, false, 1, 100, null)),
  'Total UIR equals the list sections total_count for the same scope');

-- ---- catalog: text, header and grants unchanged ------------------------------------------------------------------------------------------
select ok((select prosrc from pg_proc where proname = 'uir_queue_section') like '%u.detachment_id IS NULL AND u.store_id = ANY($2)%', 'uir_queue_section carries the row-scope predicate');
select ok((select prosrc from pg_proc where proname = 'uir_shortfall_by_guard') like '%a.detachment_id is null and a.store_id = any(p_store_ids)%', 'uir_shortfall_by_guard carries the row-scope predicate');
select ok(not (select prosecdef from pg_proc where proname = 'uir_queue_section') and not (select prosecdef from pg_proc where proname = 'uir_shortfall_by_guard'), 'both stay SECURITY INVOKER');
select ok((select proconfig from pg_proc where proname = 'uir_queue_section') = array['search_path=public'] and (select proconfig from pg_proc where proname = 'uir_shortfall_by_guard') = array['search_path=public'], 'search_path=public pinned on both');
select ok(not has_function_privilege('anon', 'public.uir_queue_section(uuid[],uuid[],text,uuid,text,timestamptz,timestamptz,text,boolean,integer,integer,uuid[])', 'execute')
      and not has_function_privilege('anon', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute'), 'anon has no EXECUTE');
select ok(has_function_privilege('authenticated', 'public.uir_queue_section(uuid[],uuid[],text,uuid,text,timestamptz,timestamptz,text,boolean,integer,integer,uuid[])', 'execute')
      and has_function_privilege('authenticated', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute')
      and has_function_privilege('service_role', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute'), 'authenticated and service_role keep EXECUTE');

select * from finish();
rollback;
