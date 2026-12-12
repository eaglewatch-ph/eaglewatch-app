-- Proof for the SA territory map's Apply (PR C of docs/superpowers/plans/2026-11-11-sa-territory-map.md), executed as the real session
-- roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261121110000_sa_territory_apply.sql):
--   * public.sa_territory_apply(actor, proposal, dry_run, expected_hash): SECURITY DEFINER, service_role only.
--   * the immutable record tables sa_territory_apply_records / sa_territory_apply_group_state (RLS, SELECT-only grants, guard triggers).
-- One session cannot show the commit-time store-group flush or any lock interleaving; those are
-- scripts/sql-arms/20261121110000-sa-territory-apply-races.mjs. Denials assert the OBSERVED behaviour AND that the data did not change
-- (a state hash taken before and after). Synthetic data only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(144);

-- ---- helpers (pg_temp; callable by any role in this session) -----------------------------------------------------------
create temp table terr_ids (k text primary key, v text);
grant all on terr_ids to public;
create temp table terr_res (k text primary key, j jsonb);
grant all on terr_res to public;
create function pg_temp.i(p_k text) returns uuid language sql stable as $$ select v::uuid from terr_ids where k = p_k $$;
create function pg_temp.r(p_k text) returns jsonb language sql stable as $$ select j from terr_res where k = p_k $$;
create function pg_temp.d(p_n int) returns uuid language sql immutable as $$ select ('d7d7d7d7-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid $$;
create function pg_temp.e(p_n int) returns uuid language sql immutable as $$ select ('e7e7e7e7-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid $$;
create function pg_temp.act(p_s text) returns uuid language sql immutable as $$ select ('a7a7a7a7-0000-4000-8000-0000000000' || p_s)::uuid $$;
-- a hash of everything an apply may touch (assignments, proposals, rows, records, group state, mirror), to prove "nothing written"
create function pg_temp.state_hash() returns text language sql stable as $$
  select md5(
    coalesce((select string_agg(t::text, '|' order by t.id) from public.detachment_supervisors t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.id) from public.sa_territory_proposals t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.proposal_id, t.detachment_id) from public.sa_territory_proposal_rows t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.proposal_id, t.detachment_id) from public.sa_territory_apply_records t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.proposal_id) from public.sa_territory_apply_group_state t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.id) from public.sa_store_assignments t), '') || '#' ||
    coalesce((select string_agg(t::text, '|' order by t.id) from public.detachments t), ''))
$$;
-- the SA-position holder(s) of a store, as text (empty string = none)
create function pg_temp.sa_of(p_det uuid) returns text language sql stable as $$
  select coalesce(string_agg(ds.employee_id::text, ',' order by ds.employee_id), '') from public.detachment_supervisors ds
   where ds.detachment_id = p_det and ds.position = 'Security Assistant' $$;
-- run a statement, return its SQLSTATE or 'ok'
create function pg_temp.terr_state(p_sql text) returns text language plpgsql as $$
begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- a draft proposal with one row per (store, employee-or-label) given; returns the id. Runs as the caller (service_role).
create function pg_temp.mk(p_key text, p_name text, p_client uuid) returns void language plpgsql as $$
begin
  insert into terr_ids values (p_key, public.sa_territory_create_proposal(pg_temp.act('a1'), p_client, p_name, null)::text);
end $$;
grant execute on function pg_temp.mk(text, text, uuid), pg_temp.i(text), pg_temp.r(text), pg_temp.d(int), pg_temp.e(int), pg_temp.act(text),
  pg_temp.state_hash(), pg_temp.sa_of(uuid), pg_temp.terr_state(text) to public;

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
--   a1 admin  a2 inactive admin  a3 supervisor (non-admin)  a4 sa-role
insert into auth.users (id, email, aud, role)
select pg_temp.act(s), 'pgtap-apply-' || s || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array['a1', 'a2', 'a3', 'a4', 'a5']) s;
update public.profiles set roles = array['admin'],      status = 'active'   where id = pg_temp.act('a1');
update public.profiles set roles = array['admin'],      status = 'inactive' where id = pg_temp.act('a2');
update public.profiles set roles = array['supervisor'], status = 'active'   where id = pg_temp.act('a3');
update public.profiles set roles = array['sa'],         status = 'active'   where id = pg_temp.act('a4');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = pg_temp.act('a5');   -- a5: may edit store groups (a1: unclassified admin, may not)

insert into public.clients (id, name, gapless_store_groups) values
  ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP Apply Client 1', false),
  ('c7c7c7c7-0000-4000-8000-000000000002', 'pgTAP Apply Client 2', false),
  ('c7c7c7c7-0000-4000-8000-000000000003', 'pgTAP Apply Client 3 gapless', false);

-- Stores (client 1 unless noted):
--  01 empty -> e1 · 02 e2 (DS, label) -> e3 · 03 e4 (roving) -> e5 · 04 e6 + a DC row -> e7 · 05 e8, proposed e8 (in place)
--  06 CAS: e9, changed after the draft · 07 / 08 / 09 made terminated / client 2 / closed after the draft · 10 target resigns after the draft
--  11 label-only row · 12 / 13 / 14 become each needs-review shape after the draft · 15 valid change next to a refused one
--  16 empty, own proposal (nothing-to-change / idempotency) · 17 / 18 gapless client 3, sharing a store group · 19 client 3, other group
insert into public.detachments (id, name, area, city, client_id, start_date, status)
select pg_temp.d(n), 'pgTAP Apply ' || lpad(n::text, 2, '0'), 'Luzon', 'Pgtap City',
       case when n in (17, 18, 19) then 'c7c7c7c7-0000-4000-8000-000000000003'::uuid else 'c7c7c7c7-0000-4000-8000-000000000001'::uuid end,
       '2025-01-01', 'operational'
  from generate_series(1, 19) n;
insert into public.mcdo_stores (store_code, store_name, region, detachment_id) values
  ('A001', 'pgTAP Apply 01', 'NORTH', pg_temp.d(1)),
  ('A002', 'pgTAP Apply 02', 'NORTH', pg_temp.d(2)),
  ('A009', 'pgTAP Apply 09', 'NORTH', pg_temp.d(9));
-- one store row per detachment 1..5, so the SA mirror (sa_store_assignments) has something to mirror
insert into public.stores (id, name, area, detachment_id)
select ('57575757-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'pgTAP Apply store ' || n, 'Luzon', pg_temp.d(n) from generate_series(1, 5) n;

insert into public.employees (id, first_name, last_name, employee_type, status)
select pg_temp.e(n), 'Emp' || n, 'Apply', case when n in (30, 31) then 'supervisor' else 'sa' end, 'on_duty' from generate_series(1, 40) n;
update public.employees set status = 'resigned' where id = pg_temp.e(20);        -- a resigned SA, never a valid target

insert into public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label) values
  (pg_temp.d(2),  pg_temp.e(2),  'Security Assistant',   'DS',  'Post A'),
  (pg_temp.d(3),  pg_temp.e(4),  'Security Assistant',   null,  null),
  (pg_temp.d(4),  pg_temp.e(6),  'Security Assistant',   null,  null),
  (pg_temp.d(4),  pg_temp.e(30), 'Detachment Commander', null,  null),
  (pg_temp.d(5),  pg_temp.e(8),  'Security Assistant',   null,  null),
  (pg_temp.d(6),  pg_temp.e(9),  'Security Assistant',   null,  null),
  (pg_temp.d(7),  pg_temp.e(10), 'Security Assistant',   null,  null),
  (pg_temp.d(10), pg_temp.e(12), 'Security Assistant',   null,  null),
  (pg_temp.d(15), pg_temp.e(14), 'Security Assistant',   null,  null);

-- a synthetic DTR row: apply must leave dtr_entries alone (C7 SQL assertion)
insert into public.dtr_entries (guard_id, work_date) values (pg_temp.e(35), '2026-11-01');

select has_function('public', 'sa_territory_apply', array['uuid', 'uuid', 'boolean', 'text'], 'sa_territory_apply exists');
select has_function('public', 'sa_territory_apply_plan', array['uuid'], 'the shared diff function exists');
select has_table('public', 'sa_territory_apply_records', 'the apply records table exists');
select has_table('public', 'sa_territory_apply_group_state', 'the group-state table exists');
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachment_supervisors'::regclass and t.tgname = 'zz_sa_territory_write_lock'
                   and not t.tgisinternal and t.tgenabled = 'O' and (t.tgtype & 1) = 0 and (t.tgtype & 2) = 2 and (t.tgtype & 28) = 28),
          'R1-B1: the always-on SA-write lock is a BEFORE INSERT OR UPDATE OR DELETE statement trigger on detachment_supervisors');
select ok(not has_function_privilege('anon', 'public.sa_territory_write_lock()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.sa_territory_write_lock()', 'EXECUTE'),
          'R1-B1: the lock trigger function is not callable by a session role');
-- #2078 (20261129100000): the lock order is part of the contract. The race itself needs two sessions (sql-arms 20261121110000, arms g0-g3).
select ok((select prosecdef and proconfig @> array['search_path=public, pg_temp'] from pg_proc where oid = 'public.sa_territory_apply(uuid,uuid,boolean,text)'::regprocedure),
          '#2078: sa_territory_apply is SECURITY DEFINER with a pinned search_path');
select ok((select strpos(prosrc, 'FROM public.mcdo_stores m WHERE m.detachment_id = ANY (v_dets) ORDER BY m.id FOR SHARE') > 0
                  and strpos(prosrc, 'FROM public.mcdo_stores m WHERE m.detachment_id = ANY (v_dets) ORDER BY m.id FOR SHARE')
                    < strpos(prosrc, 'FROM public.detachments d WHERE d.id = ANY (v_dets) ORDER BY d.id FOR NO KEY UPDATE')
                  and strpos(prosrc, 'FROM public.detachments d WHERE d.id = ANY (v_dets) ORDER BY d.id FOR NO KEY UPDATE')
                    < strpos(prosrc, 'FROM public.detachment_supervisors ds WHERE ds.detachment_id = ANY (v_dets) ORDER BY ds.id FOR UPDATE')
             from pg_proc where oid = 'public.sa_territory_apply(uuid,uuid,boolean,text)'::regprocedure),
          '#2078: the linked mcdo_stores are locked BEFORE the detachments, and those before the supervisor rows');
select ok(obj_description('public.sa_territory_apply(uuid,uuid,boolean,text)'::regprocedure, 'pg_proc') like '%linked mcdo_stores FOR SHARE -> detachments%',
          '#2078: the function comment states the stores-then-detachments order');

-- ===== access: who can call it ===========================================================================================
create temp table terr_h (h text);
grant all on terr_h to public;
insert into terr_h select pg_temp.state_hash();

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p1', 'Main plan', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(1), pg_temp.e(1), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(3), pg_temp.e(5), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(4), pg_temp.e(7), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(5), pg_temp.e(8), null);    -- already in place
reset role;
update terr_h set h = pg_temp.state_hash();

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), true, null)$$, '42501', null, 'authenticated admin: calling apply directly is denied (no EXECUTE)');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), true, null)$$, '42501', null, 'anon: calling apply directly is denied');
reset role;
select is(pg_temp.state_hash(), (select h from terr_h), 'direct calls by authenticated / anon changed nothing');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_territory_apply(pg_temp.act('a2'), pg_temp.i('p1'), false, 'x')$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'service_role + inactive admin actor: refused');
select throws_ok($$select public.sa_territory_apply(pg_temp.act('a3'), pg_temp.i('p1'), false, 'x')$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'service_role + non-admin actor: refused');
select throws_ok($$select public.sa_territory_apply(pg_temp.act('a4'), pg_temp.i('p1'), true, null)$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'service_role + sa-role actor: refused');
select throws_ok($$select public.sa_territory_apply(gen_random_uuid(), pg_temp.i('p1'), true, null)$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'service_role + non-existent actor: refused');
select throws_ok($$select public.sa_territory_apply(null, pg_temp.i('p1'), true, null)$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'service_role + NULL actor: refused');
reset role;
select is(pg_temp.state_hash(), (select h from terr_h), 'refused actors changed nothing');

-- ===== dry run: writes nothing, stable hash, the diff shape ===============================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'dry1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), true, null);
insert into terr_res select 'dry2', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'));       -- p_dry_run defaults to true
reset role;
select is(pg_temp.state_hash(), (select h from terr_h), 'dry run: nothing written (assignments, proposals, records, mirror, detachments all unchanged)');
select ok((pg_temp.r('dry1') ->> 'ok')::boolean and (pg_temp.r('dry1') ->> 'dry_run')::boolean, 'dry run: ok and dry_run true');
select is(pg_temp.r('dry2') ->> 'diff_hash', pg_temp.r('dry1') ->> 'diff_hash', 'dry run: diff_hash is stable across calls (and p_dry_run defaults to true)');
select is(pg_temp.r('dry1') ->> 'diff_hash',
          md5((select jsonb_agg(jsonb_build_object('d', d, 'f', f, 't', t) order by d)::text from (values
                (pg_temp.d(1), null::uuid, pg_temp.e(1)), (pg_temp.d(2), pg_temp.e(2), pg_temp.e(3)),
                (pg_temp.d(3), pg_temp.e(4), pg_temp.e(5)), (pg_temp.d(4), pg_temp.e(6), pg_temp.e(7))) v(d, f, t))),
          'dry run: diff_hash = md5 of the canonical [{d,f,t}] of the changes ordered by store id');
select is(jsonb_array_length(pg_temp.r('dry1') -> 'changes'), 4, 'dry run: four changes (the in-place store is not one)');
select is((select jsonb_agg(x ->> 'detachment_id' order by ordinality) from jsonb_array_elements(pg_temp.r('dry1') -> 'changes') with ordinality t(x, ordinality)),
          to_jsonb(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3), pg_temp.d(4)]), 'dry run: changes are ordered by detachment_id');
select is((pg_temp.r('dry1') -> 'already_in_place' -> 0 ->> 'detachment_id')::uuid, pg_temp.d(5), 'dry run: the in-place store is listed under already_in_place');
select is(pg_temp.r('dry1') -> 'changes' -> 0, jsonb_build_object('detachment_id', pg_temp.d(1), 'store_name', 'pgTAP Apply 01', 'store_code', 'A001',
          'from_employee_id', null, 'from_name', null, 'to_employee_id', pg_temp.e(1), 'to_name', (select full_name from public.employees where id = pg_temp.e(1))),
          'dry run: an empty store shows from = null and the names / store code');
select is(pg_temp.r('dry1') -> 'changes' -> 1 ->> 'from_employee_id', pg_temp.e(2)::text, 'dry run: a one-to-one change shows the current SA as from');
select is(pg_temp.r('dry1') -> 'changes' -> 2 -> 'store_code', 'null'::jsonb, 'dry run: a store without an mcdo link has a null store_code');
select is((select status from public.sa_territory_proposals where id = pg_temp.i('p1')), 'draft', 'dry run: the proposal is still a draft');
select is((select count(*)::int from public.sa_territory_apply_records), 0, 'dry run: no apply record');

-- ===== real run: hash gate ================================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'bad1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), false, 'deadbeef');
insert into terr_res select 'bad2', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), false, null);
reset role;
select is(pg_temp.r('bad1'), jsonb_build_object('ok', false, 'reason', 'diff_changed', 'diff_hash', pg_temp.r('dry1') ->> 'diff_hash'),
          'real run with a wrong hash: diff_changed, carrying the current hash');
select is(pg_temp.r('bad2') ->> 'reason', 'diff_changed', 'real run without a hash: diff_changed');
select is(pg_temp.state_hash(), (select h from terr_h), 'a refused hash wrote nothing');

-- ===== real run ============================================================================================================
insert into terr_ids select 'row5', id::text from public.detachment_supervisors where detachment_id = pg_temp.d(5) and position = 'Security Assistant';
insert into terr_ids select 'dtr_hash', md5(string_agg(t::text, '|' order by t.id)) from public.dtr_entries t;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'apply1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), false, pg_temp.r('dry1') ->> 'diff_hash');
reset role;
select is(pg_temp.r('apply1'), jsonb_build_object('ok', true, 'dry_run', false, 'status', 'applied',
          'result', jsonb_build_object('stores_changed', 4, 'stores_already_in_place', 1, 'diff_hash', pg_temp.r('dry1') ->> 'diff_hash')),
          'apply: ok, applied, counts and hash');
select is(pg_temp.sa_of(pg_temp.d(1)), pg_temp.e(1)::text, 'apply: the empty store got its SA');
select is(pg_temp.sa_of(pg_temp.d(2)), pg_temp.e(3)::text, 'apply: one-to-one change (store 02)');
select is(pg_temp.sa_of(pg_temp.d(3)), pg_temp.e(5)::text, 'apply: one-to-one change (store 03)');
select is(pg_temp.sa_of(pg_temp.d(4)), pg_temp.e(7)::text, 'apply: change on a store that also has a DC row (store 04)');
select is(pg_temp.sa_of(pg_temp.d(5)), pg_temp.e(8)::text, 'apply: the in-place store keeps its SA');
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(4) and position = 'Detachment Commander' and employee_id = pg_temp.e(30)), 1,
          'apply: the DC row of store 04 is untouched (position predicate)');
select is((select count(*)::int from public.detachment_supervisors where detachment_id in (pg_temp.d(1), pg_temp.d(2), pg_temp.d(3), pg_temp.d(4), pg_temp.d(5)) and position = 'Security Assistant'), 5,
          'apply: exactly one SA-position row per store, no duplicates');
select is((select row(shift, promotion_order_label)::text from public.detachment_supervisors where detachment_id = pg_temp.d(2) and position = 'Security Assistant'),
          '(DS,"Post A")', 'apply: shift and promotion_order_label are inherited from the replaced row');
select is((select row(shift, promotion_order_label)::text from public.detachment_supervisors where detachment_id = pg_temp.d(3) and position = 'Security Assistant'),
          '(,)', 'apply: a roving (NULL shift, no label) store stays NULL / NULL');
select is((select row(shift, promotion_order_label)::text from public.detachment_supervisors where detachment_id = pg_temp.d(1) and position = 'Security Assistant'),
          '(,)', 'apply: an empty store gets NULL shift and label');
select is((select id::text from public.detachment_supervisors where detachment_id = pg_temp.d(5) and position = 'Security Assistant'), pg_temp.i('row5')::text,
          'apply: the in-place store''s row was not rewritten (same row id)');
select is((select count(*)::int from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1')), 4, 'records: one per changed store, none for the in-place store');
select is((select before_rows from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(1)), '[]'::jsonb, 'records: an empty store has before_rows = []');
select is((select after_rows -> 0 ->> 'employee_id' from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(1)), pg_temp.e(1)::text, 'records: after_rows holds the new row');
select is((select (before_rows -> 0) - 'id' - 'created_at' from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(2)),
          jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(2), 'position', 'Security Assistant', 'shift', 'DS', 'promotion_order_label', 'Post A'),
          'records: before_rows keeps the original row in full (employee, position, shift, label)');
select ok((select (before_rows -> 0 ->> 'id') is not null and (before_rows -> 0 ->> 'created_at') is not null from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(2)),
          'records: before_rows also carries the original row id and created_at');
select is((select after_rows -> 0 ->> 'promotion_order_label' from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(2)), 'Post A', 'records: after_rows shows the inherited label');
select is((select (store_name, store_code, applied_by)::text from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(2)),
          '("pgTAP Apply 02",A002,' || pg_temp.act('a1') || ')', 'records: store name / code snapshot and applied_by = the actor');
select is((select before_names from public.sa_territory_apply_records where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(2)),
          jsonb_build_array(jsonb_build_object('id', pg_temp.e(2), 'name', (select full_name from public.employees where id = pg_temp.e(2)))), 'records: before employee name snapshot');
select is((select count(*)::int from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p1')), 1, 'group state: one row per applied proposal');
select is((select status from public.sa_territory_proposals where id = pg_temp.i('p1')), 'applied', 'proposal: status applied');
select is((select (applied_by, apply_result ->> 'stores_changed', apply_result ->> 'stores_already_in_place')::text from public.sa_territory_proposals where id = pg_temp.i('p1')),
          '(' || pg_temp.act('a1') || ',4,1)', 'proposal: applied_by = the actor and apply_result holds the counts');
select ok((select applied_at is not null from public.sa_territory_proposals where id = pg_temp.i('p1')), 'proposal: applied_at is stamped');
select is((select string_agg(sa_id::text || '>' || store_id::text, ',' order by sa_id) from public.sa_store_assignments where store_id in (select id from public.stores where detachment_id in (pg_temp.d(1), pg_temp.d(2), pg_temp.d(3), pg_temp.d(4), pg_temp.d(5)))),
          (select string_agg(ds.employee_id::text || '>' || s.id::text, ',' order by ds.employee_id) from public.detachment_supervisors ds join public.stores s on s.detachment_id = ds.detachment_id
            where ds.detachment_id in (pg_temp.d(1), pg_temp.d(2), pg_temp.d(3), pg_temp.d(4), pg_temp.d(5)) and ds.position = 'Security Assistant'),
          'mirror: sa_store_assignments equals the position-SA set after apply (read-only assertion)');
select is((select count(*)::int from public.sa_store_assignments where sa_id in (pg_temp.e(2), pg_temp.e(4), pg_temp.e(6))), 0, 'mirror: the replaced SAs no longer hold the stores');
select is((select md5(string_agg(t::text, '|' order by t.id)) from public.dtr_entries t), (select v from terr_ids where k = 'dtr_hash'), 'apply leaves dtr_entries untouched (hash of every row)');
select is((select count(*)::int from public.dtr_entries), 1, 'apply leaves the dtr_entries row count unchanged');

-- ===== idempotent ==========================================================================================================
update terr_h set h = pg_temp.state_hash();
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'again1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), false, pg_temp.r('dry1') ->> 'diff_hash');
insert into terr_res select 'again2', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p1'), true, null);
reset role;
select is(pg_temp.r('again1'), jsonb_build_object('ok', true, 'status', 'already_applied', 'result', pg_temp.r('apply1') -> 'result'), 'second real call: already_applied with the stored result');
select is(pg_temp.r('again2') ->> 'status', 'already_applied', 'a dry run on an applied proposal: already_applied too');
select is(pg_temp.state_hash(), (select h from terr_h), 'idempotent: no writes at all');

-- ===== record tables: access and immutability ==============================================================================
select throws_ok($$update public.sa_territory_apply_records set store_name = 'x'$$, '42501', null, 'records: UPDATE is refused (as the privileged connection)');
select throws_ok($$delete from public.sa_territory_apply_records$$, '42501', null, 'records: DELETE is refused');
select throws_ok($$truncate public.sa_territory_apply_records$$, '42501', null, 'records: TRUNCATE is refused');
select throws_ok($$insert into public.sa_territory_apply_records (proposal_id, detachment_id, before_rows, after_rows, applied_by) values (gen_random_uuid(), gen_random_uuid(), '[]', '[]', gen_random_uuid())$$,
                 '42501', null, 'records: a direct INSERT without the apply flag is refused');
select throws_ok($$update public.sa_territory_apply_group_state set client_id = client_id$$, '42501', null, 'group state: UPDATE is refused');
select throws_ok($$delete from public.sa_territory_apply_group_state$$, '42501', null, 'group state: DELETE is refused');
select throws_ok($$truncate public.sa_territory_apply_group_state$$, '42501', null, 'group state: TRUNCATE is refused');
select throws_ok($$insert into public.sa_territory_apply_group_state (proposal_id, client_id, groups_before, groups_after, applied_by) values (gen_random_uuid(), gen_random_uuid(), '{}', '{}', gen_random_uuid())$$,
                 '42501', null, 'group state: a direct INSERT without the apply flag is refused');
select throws_ok($$delete from public.sa_territory_proposals where id = pg_temp.i('p1')$$, '42501', null, 'the applied proposal cannot be deleted');
select throws_ok($$delete from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1')$$, '42501', null, 'the applied proposal''s rows cannot be deleted');
select is(pg_temp.state_hash(), (select h from terr_h), 'the refused writes left everything unchanged');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_territory_apply_records), 4, 'records: an active admin sees them');
select is((select count(*)::int from public.sa_territory_apply_group_state), 1, 'group state: an active admin sees it');
select is(pg_temp.terr_state($$insert into public.sa_territory_apply_records (proposal_id, detachment_id, before_rows, after_rows, applied_by) values (gen_random_uuid(), gen_random_uuid(), '[]', '[]', gen_random_uuid())$$), '42501', 'records: authenticated INSERT is denied (no grant)');
select is(pg_temp.terr_state($$update public.sa_territory_apply_records set store_name = 'x'$$), '42501', 'records: authenticated UPDATE is denied');
select is(pg_temp.terr_state($$delete from public.sa_territory_apply_group_state$$), '42501', 'group state: authenticated DELETE is denied');
select is(pg_temp.terr_state($$truncate public.sa_territory_apply_records$$), '42501', 'records: authenticated TRUNCATE is denied');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_territory_apply_records), 0, 'records: a non-admin sees zero rows');
select is((select count(*)::int from public.sa_territory_apply_group_state), 0, 'group state: a non-admin sees zero rows');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_territory_apply_records), 0, 'records: an inactive admin sees zero rows');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is(pg_temp.terr_state($$select count(*) from public.sa_territory_apply_records$$), '42501', 'records: anon SELECT is denied');
select is(pg_temp.terr_state($$select count(*) from public.sa_territory_apply_group_state$$), '42501', 'group state: anon SELECT is denied');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.terr_state($$insert into public.sa_territory_apply_records (proposal_id, detachment_id, before_rows, after_rows, applied_by) values (gen_random_uuid(), gen_random_uuid(), '[]', '[]', gen_random_uuid())$$), '42501', 'records: service_role has no INSERT grant either');
reset role;

-- ===== refusals: each one alone, the whole apply writes nothing =============================================================
-- every proposal below is drafted while its store is still valid, then the world changes
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p_cas', 'Conflict', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_cas'), pg_temp.d(6), pg_temp.e(15), null);        -- base = {e9}
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_cas'), pg_temp.d(15), pg_temp.e(16), null);       -- valid, next to the conflict
select pg_temp.mk('p_term', 'Terminated', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_term'), pg_temp.d(7), pg_temp.e(15), null);
select pg_temp.mk('p_cli', 'Other client', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_cli'), pg_temp.d(8), pg_temp.e(15), null);
select pg_temp.mk('p_closed', 'Closed', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_closed'), pg_temp.d(9), pg_temp.e(15), null);
select pg_temp.mk('p_tgt', 'Target out', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_tgt'), pg_temp.d(10), pg_temp.e(17), null);
select pg_temp.mk('p_unres', 'Unresolved', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_unres'), pg_temp.d(11), null, 'New SA - Reyes');
select pg_temp.mk('p_nr1', 'Review: two SA rows', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_nr1'), pg_temp.d(12), pg_temp.e(15), null);
select pg_temp.mk('p_nr2', 'Review: sa-type in DC position', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_nr2'), pg_temp.d(13), pg_temp.e(15), null);
select pg_temp.mk('p_nr3', 'Review: promoted non-sa', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_nr3'), pg_temp.d(14), pg_temp.e(15), null);
reset role;

-- the world changes after the drafts
update public.detachment_supervisors set employee_id = pg_temp.e(18) where detachment_id = pg_temp.d(6) and position = 'Security Assistant';   -- 06: CAS conflict (e9 -> e18)
update public.detachments set status = 'terminated', end_date = '2026-01-01' where id = pg_temp.d(7);
update public.detachments set client_id = 'c7c7c7c7-0000-4000-8000-000000000002' where id = pg_temp.d(8);
update public.mcdo_stores set closed_at = now() where detachment_id = pg_temp.d(9);
update public.employees set status = 'resigned' where id = pg_temp.e(17);                                                                      -- 10: the target
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(12), pg_temp.e(31), 'Security Assistant');   -- 12: two rows in the SA position
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(13), pg_temp.e(19), 'Detachment Commander'); -- 13: sa-type in a DC position
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(14), pg_temp.e(30), 'Security Assistant');   -- 14: a supervisor-type holds the SA position
update terr_h set h = pg_temp.state_hash();

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'r_cas',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_cas'),    true,  null);
insert into terr_res select 'r_cas2', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_cas'),    false, 'anything');
insert into terr_res select 'r_term', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_term'),   true,  null);
insert into terr_res select 'r_cli',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_cli'),    true,  null);
insert into terr_res select 'r_clo',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_closed'), true,  null);
insert into terr_res select 'r_tgt',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_tgt'),    true,  null);
insert into terr_res select 'r_unr',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_unres'),  true,  null);
insert into terr_res select 'r_nr1',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_nr1'),    true,  null);
insert into terr_res select 'r_nr2',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_nr2'),    true,  null);
insert into terr_res select 'r_nr3',  public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_nr3'),    true,  null);
reset role;

select is(pg_temp.r('r_cas') ->> 'reason', 'refused', 'conflict: the whole apply is refused');
select is(pg_temp.r('r_cas') -> 'refusals', jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.d(6), 'store_name', 'pgTAP Apply 06', 'store_code', null,
          'code', 'conflict', 'current_employee_ids', to_jsonb(array[pg_temp.e(18)]), 'base_employee_ids', to_jsonb(array[pg_temp.e(9)]))),
          'conflict: only the changed store is listed, with its current and base ids (the valid store 15 is not a refusal)');
select is(pg_temp.r('r_cas2') ->> 'reason', 'refused', 'conflict: a real run is refused as well (the hash is never reached)');
select is(pg_temp.sa_of(pg_temp.d(15)), pg_temp.e(14)::text, 'conflict: the other store of the proposal was left untouched (all-or-nothing)');
select is(pg_temp.r('r_term') -> 'refusals' -> 0 ->> 'code', 'terminated_store', 'refusal: terminated_store');
select is(pg_temp.r('r_cli') -> 'refusals' -> 0 ->> 'code', 'store_not_eligible', 'refusal: store_not_eligible (the store moved to another client after the draft)');
select is(pg_temp.r('r_clo') -> 'refusals' -> 0 ->> 'code', 'store_not_eligible', 'refusal: store_not_eligible (closed_at set after the draft)');
select is(pg_temp.r('r_tgt') -> 'refusals' -> 0 ->> 'code', 'inactive_target', 'refusal: inactive_target (the target resigned after the draft)');
select is(pg_temp.r('r_unr') -> 'refusals' -> 0 ->> 'code', 'unresolved', 'refusal: unresolved (label-only row)');
select is(pg_temp.r('r_nr1') -> 'refusals' -> 0 ->> 'code', 'needs_review', 'refusal: needs_review (two rows in the SA position)');
select is(pg_temp.r('r_nr2') -> 'refusals' -> 0 ->> 'code', 'needs_review', 'refusal: needs_review (an sa-type employee in a DC position)');
select is(pg_temp.r('r_nr3') -> 'refusals' -> 0 ->> 'code', 'needs_review', 'refusal: needs_review (a non-sa employee in the SA position)');
select ok(not (pg_temp.r('r_term') -> 'refusals' -> 0 ? 'current_employee_ids'), 'refusals other than conflict carry no id lists');
select is(pg_temp.state_hash(), (select h from terr_h), 'refusals wrote nothing (assignments, proposals, records, group state)');

-- ===== other outcomes =======================================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p_disc', 'To discard', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_discard_proposal(pg_temp.act('a1'), pg_temp.i('p_disc'));
insert into terr_res select 'o_disc', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_disc'), true, null);
insert into terr_res select 'o_none', public.sa_territory_apply(pg_temp.act('a1'), gen_random_uuid(), true, null);
insert into terr_res select 'o_null', public.sa_territory_apply(pg_temp.act('a1'), null, false, 'x');
-- a proposal whose only row is already in place: nothing to change, still marked applied
select pg_temp.mk('p_noop', 'Nothing to change', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_noop'), pg_temp.d(5), pg_temp.e(8), null);
insert into terr_res select 'o_noop_dry', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_noop'), true, null);
reset role;
select is(pg_temp.r('o_disc'), jsonb_build_object('ok', false, 'reason', 'discarded'), 'a discarded proposal: reason discarded');
select is(pg_temp.r('o_none'), jsonb_build_object('ok', false, 'reason', 'not_found'), 'an unknown proposal: reason not_found');
select is(pg_temp.r('o_null'), jsonb_build_object('ok', false, 'reason', 'not_found'), 'a NULL proposal id: reason not_found');
select is(pg_temp.r('o_noop_dry') -> 'changes', '[]'::jsonb, 'nothing to change: the dry run lists no change');
select is(jsonb_array_length(pg_temp.r('o_noop_dry') -> 'already_in_place'), 1, 'nothing to change: the in-place store is listed');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'o_noop', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_noop'), false, pg_temp.r('o_noop_dry') ->> 'diff_hash');
reset role;
select is(pg_temp.r('o_noop'), jsonb_build_object('ok', true, 'dry_run', false, 'status', 'applied',
          'result', jsonb_build_object('stores_changed', 0, 'stores_already_in_place', 1, 'diff_hash', pg_temp.r('o_noop_dry') ->> 'diff_hash')),
          'nothing to change: a real run still marks the proposal applied, stores_changed 0');
select is((select count(*)::int from public.sa_territory_apply_records where proposal_id = pg_temp.i('p_noop')), 0, 'nothing to change: no store record');
select is((select status from public.sa_territory_proposals where id = pg_temp.i('p_noop')), 'applied', 'nothing to change: status applied');

-- ===== two proposals overlapping a store: the second fails the per-store compare-and-set ====================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p_ov1', 'Overlap one', 'c7c7c7c7-0000-4000-8000-000000000001');
select pg_temp.mk('p_ov2', 'Overlap two', 'c7c7c7c7-0000-4000-8000-000000000001');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_ov1'), pg_temp.d(16), pg_temp.e(21), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_ov2'), pg_temp.d(16), pg_temp.e(22), null);
insert into terr_res select 'ov1_dry', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_ov1'), true, null);
insert into terr_res select 'ov1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_ov1'), false, public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_ov1'), true, null) ->> 'diff_hash');
insert into terr_res select 'ov2', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_ov2'), true, null);
reset role;
select is(pg_temp.r('ov1') ->> 'status', 'applied', 'overlap: the first proposal applies');
select is(pg_temp.r('ov2') -> 'refusals' -> 0 ->> 'code', 'conflict', 'overlap: the second proposal on the same store fails the compare-and-set');
select is(pg_temp.sa_of(pg_temp.d(16)), pg_temp.e(21)::text, 'overlap: the store keeps the first proposal''s SA');

-- ===== store groups: the in-transaction flush, recorded ======================================================================
-- client 3 is gapless: stores 17 + 18 share group 1 (SA e24), store 19 is group 2 (SA e25). Moving 18 to a new SA splits group 1.
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(17), pg_temp.e(24), 'Security Assistant'), (pg_temp.d(18), pg_temp.e(24), 'Security Assistant'), (pg_temp.d(19), pg_temp.e(25), 'Security Assistant');
update public.detachments set store_group = 1 where id in (pg_temp.d(17), pg_temp.d(18));
update public.detachments set store_group = 2 where id = pg_temp.d(19);
update public.clients set gapless_store_groups = true where id = 'c7c7c7c7-0000-4000-8000-000000000003';
select public.renumber_store_groups('c7c7c7c7-0000-4000-8000-000000000003', 'pgtap-seed');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p_grp', 'Split a group', 'c7c7c7c7-0000-4000-8000-000000000003');
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p_grp'), pg_temp.d(18), pg_temp.e(26), null);
insert into terr_res select 'g_apply', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_grp'), false, public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_grp'), true, null) ->> 'diff_hash');
reset role;
select is(pg_temp.r('g_apply') ->> 'status', 'applied', 'groups: apply in a gapless client succeeds');
select is((select (groups_before -> 'gapless')::text from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_grp')), 'true', 'groups: the snapshot notes the client is gapless');
select is((select count(*)::int from public.sa_territory_apply_group_state s, jsonb_array_elements(s.groups_before -> 'branches') b
            where s.proposal_id = pg_temp.i('p_grp') and b ->> 'id' in (pg_temp.d(17)::text, pg_temp.d(18)::text) and (b ->> 'store_group')::int = 1), 2,
          'groups: groups_before has both stores in group 1');
select isnt((select groups_before -> 'branches' from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_grp')),
            (select groups_after -> 'branches' from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_grp')),
            'groups: groups_after differs from groups_before (the renumbering split the group inside the transaction)');
select isnt((select store_group from public.detachments where id = pg_temp.d(17)), (select store_group from public.detachments where id = pg_temp.d(18)), 'groups: the two stores no longer share a number');
select cmp_ok((select jsonb_array_length(renumber_run_ids) from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_grp')), '>=', 1, 'groups: the renumber run id is recorded');
select cmp_ok((select count(*)::int from public.store_group_renumber_log where trigger_source = 'rpc:territory_apply' and client_id = 'c7c7c7c7-0000-4000-8000-000000000003'), '>=', 1, 'groups: the renumber log carries the rpc:territory_apply source');
select ok(coalesce(current_setting('app.store_groups_dirty', true), '') not like '%c7c7c7c7-0000-4000-8000-000000000003%',
          'groups: the client is no longer dirty, so the commit-time flush has nothing left to do');
select is((select count(*)::int from public.sa_territory_apply_records where proposal_id = pg_temp.i('p_grp')), 1, 'groups: one store record');
select is((select count(*)::int from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_noop')), 1, 'groups: a nothing-to-change apply still records its (unchanged) group state');
select is((select groups_before = groups_after from public.sa_territory_apply_group_state where proposal_id = pg_temp.i('p_noop')), true, 'groups: ... and before equals after');

-- ===== store groups: a moved store joins its new SA's group (#3474, migration 20270209100000) ==============================
-- client 4 is gapless. SA Y = e41 holds d20 + d21 in group 3 (groups 1 and 2: d22, d23). Z = e44 holds d25 (group 4) and d26 (group 5): spread.
-- W = e47 KEEPS d29 (group 6); d28 + d30 are both e48's stores in group 7. V = e49 keeps nothing; d31 (e50, group 8) and d32 (e51, group 9).
-- Changed by the proposal: d24 (ungrouped) -> Y, d27 (ungrouped) -> Z, d28 + d30 (group 7, together) -> W, d31 + d32 -> V.
-- The destination is read from the stores the proposal did NOT move: d28 + d30 must both join W's group 6 (counting each other's group 7 made each
-- see two groups and nothing joined), and V, with no kept store, joins nothing whichever of d31 / d32 sorts first.
insert into public.clients (id, name, gapless_store_groups) values ('c7c7c7c7-0000-4000-8000-000000000004', 'pgTAP Apply Client 4 gapless', false);
insert into public.detachments (id, name, area, city, client_id, start_date, status)
select pg_temp.d(n), 'pgTAP Apply ' || lpad(n::text, 2, '0'), 'Luzon', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000004', '2025-01-01', 'operational'
  from generate_series(20, 32) n;
insert into public.employees (id, first_name, last_name, employee_type, status)
select pg_temp.e(n), 'Emp' || n, 'Apply', 'sa', 'on_duty' from generate_series(41, 51) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(20), pg_temp.e(41), 'Security Assistant'), (pg_temp.d(21), pg_temp.e(41), 'Security Assistant'),
  (pg_temp.d(22), pg_temp.e(42), 'Security Assistant'), (pg_temp.d(23), pg_temp.e(43), 'Security Assistant'),
  (pg_temp.d(25), pg_temp.e(44), 'Security Assistant'), (pg_temp.d(26), pg_temp.e(44), 'Security Assistant'),
  (pg_temp.d(29), pg_temp.e(47), 'Security Assistant'), (pg_temp.d(28), pg_temp.e(48), 'Security Assistant'), (pg_temp.d(30), pg_temp.e(48), 'Security Assistant'),
  (pg_temp.d(31), pg_temp.e(50), 'Security Assistant'), (pg_temp.d(32), pg_temp.e(51), 'Security Assistant');
update public.detachments set store_group = case id when pg_temp.d(22) then 1 when pg_temp.d(23) then 2 when pg_temp.d(20) then 3 when pg_temp.d(21) then 3
  when pg_temp.d(25) then 4 when pg_temp.d(26) then 5 when pg_temp.d(29) then 6 when pg_temp.d(28) then 7 when pg_temp.d(30) then 7 when pg_temp.d(31) then 8 when pg_temp.d(32) then 9 end
 where id in (pg_temp.d(20), pg_temp.d(21), pg_temp.d(22), pg_temp.d(23), pg_temp.d(25), pg_temp.d(26), pg_temp.d(28), pg_temp.d(29), pg_temp.d(30), pg_temp.d(31), pg_temp.d(32));
update public.clients set gapless_store_groups = true where id = 'c7c7c7c7-0000-4000-8000-000000000004';
select public.renumber_store_groups('c7c7c7c7-0000-4000-8000-000000000004', 'pgtap-seed');
update public.detachments set store_group = null where id in (pg_temp.d(24), pg_temp.d(27));
select is((select store_group from public.detachments where id = pg_temp.d(20)), 3, 'join fixture: Y''s stores sit in group 3');
create temp table terr_h2 (h text);
grant all on terr_h2 to public;
insert into terr_h2 select pg_temp.state_hash();
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.mk('p_join', 'Join groups', 'c7c7c7c7-0000-4000-8000-000000000004');
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(24), pg_temp.e(41), null);
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(27), pg_temp.e(44), null);
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(28), pg_temp.e(47), null);
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(30), pg_temp.e(47), null);
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(31), pg_temp.e(49), null);
select public.sa_territory_set_row(pg_temp.act('a5'), pg_temp.i('p_join'), pg_temp.d(32), pg_temp.e(49), null);
reset role;
update terr_h2 set h = pg_temp.state_hash();
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'j_dry', public.sa_territory_apply(pg_temp.act('a5'), pg_temp.i('p_join'), true, null);
insert into terr_res select 'j_dry_a1', public.sa_territory_apply(pg_temp.act('a1'), pg_temp.i('p_join'), true, null);
reset role;
select is(jsonb_array_length(pg_temp.r('j_dry') -> 'joins'), 3, 'join: the preview of an actor who may edit groups lists the three planned joins (d24, d28, d30)');
select is(pg_temp.r('j_dry_a1') -> 'joins', '[]'::jsonb, 'join: the preview for an actor without the group-edit right (unclassified admin) plans no join');
select is(pg_temp.state_hash(), (select h from terr_h2), 'join: a dry run changes nothing (no group, no assignment, no record)');
select is((select count(*)::int from public.store_group_renumber_log where trigger_source = 'sa_post_join' and client_id = 'c7c7c7c7-0000-4000-8000-000000000004'), 0,
          'join: a dry run writes no join log row');
-- a group edited after the preview (d24 put into group 2 by hand) changes the planned join: the old hash is refused and nothing is written
update public.detachments set store_group = 2 where id = pg_temp.d(24);
update terr_h2 set h = pg_temp.state_hash();
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'j_stale', public.sa_territory_apply(pg_temp.act('a5'), pg_temp.i('p_join'), false, pg_temp.r('j_dry') ->> 'diff_hash');
reset role;
select is(pg_temp.r('j_stale') ->> 'reason', 'diff_changed', 'join: a group edited after the preview answers diff_changed');
select is(pg_temp.state_hash(), (select h from terr_h2), 'join: ... and the stale confirm wrote nothing');
update public.detachments set store_group = null where id = pg_temp.d(24);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_res select 'j_apply', public.sa_territory_apply(pg_temp.act('a5'), pg_temp.i('p_join'), false, pg_temp.r('j_dry') ->> 'diff_hash');
reset role;
select is(pg_temp.r('j_apply') ->> 'status', 'applied', 'join: the apply succeeds');
select is((select store_group from public.detachments where id = pg_temp.d(24)), 3, 'join: the ungrouped store moved to Y joins Y''s group 3');
select is((select count(*)::int from public.store_group_renumber_log where trigger_source = 'sa_post_join' and detachment_id = pg_temp.d(24) and new_group = 3), 1,
          'join: a store_group_renumber_log row records the join');
select ok((select s.renumber_run_ids @> to_jsonb(l.run_id::text)
             from public.sa_territory_apply_group_state s, public.store_group_renumber_log l
            where s.proposal_id = pg_temp.i('p_join') and l.trigger_source = 'sa_post_join' and l.detachment_id = pg_temp.d(24)),
          'join: the join''s run id is inside the audit row''s renumber_run_ids');
select is((select (b ->> 'store_group')::int from public.sa_territory_apply_group_state s, jsonb_array_elements(s.groups_after -> 'branches') b
            where s.proposal_id = pg_temp.i('p_join') and b ->> 'id' = pg_temp.d(24)::text), 3, 'join: groups_after records the store in group 3');
select is((select (b ->> 'store_group')::int from public.sa_territory_apply_group_state s, jsonb_array_elements(s.groups_before -> 'branches') b
            where s.proposal_id = pg_temp.i('p_join') and b ->> 'id' = pg_temp.d(24)::text), null, 'join: groups_before had the store ungrouped');
select ok(coalesce((select store_group from public.detachments where id = pg_temp.d(27)), -1) not in (
            coalesce((select store_group from public.detachments where id = pg_temp.d(25)), -2), coalesce((select store_group from public.detachments where id = pg_temp.d(26)), -3)),
          'join: an SA spread over two groups (Z) draws no join: the store stays out of both');
select is((select count(*)::int from public.store_group_renumber_log where trigger_source = 'sa_post_join' and detachment_id = pg_temp.d(27)), 0,
          'join: ... and no join log row exists for it');
select is((select array_agg(store_group order by id) from public.detachments where id in (pg_temp.d(28), pg_temp.d(30), pg_temp.d(29))),
          (select array_agg(g) from (select (select store_group from public.detachments where id = pg_temp.d(29)) g from generate_series(1, 3)) x),
          'join: two stores moved together from one group both join the group their new SA KEPT its other store in');
select isnt((select store_group from public.detachments where id = pg_temp.d(31)), (select store_group from public.detachments where id = pg_temp.d(32)),
          'join: two stores moved to an SA with no kept store stay in their own groups (nothing to join, no order dependence)');
select is((select count(*)::int from public.store_group_renumber_log where trigger_source = 'sa_post_join' and detachment_id in (pg_temp.d(31), pg_temp.d(32))), 0,
          'join: ... and no join log row exists for them');
select is((select count(*)::int from public.store_group_renumber_log where trigger_source = 'sa_post_join' and client_id = 'c7c7c7c7-0000-4000-8000-000000000004'), 3,
          'join: exactly three joins were logged (d24, d28, d30)');

-- ===== the apply flag is not left behind ====================================================================================
select ok(coalesce(current_setting('app.sa_territory_fn', true), '') in ('', '0'), 'the app.sa_territory_fn flag is cleared after an apply');
select throws_ok($$update public.sa_territory_proposals set apply_result = '{}' where id = pg_temp.i('p1')$$, '42501', null, 'so a later forged edit of an applied proposal is still refused');

select * from finish();
rollback;
