-- Proof for the SA territory map's proposal tables and mutation functions (PR B of docs/superpowers/plans/2026-11-11-sa-territory-map.md),
-- executed as the real session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261117100000_sa_territory_proposals.sql):
--   * public.sa_territory_proposals / sa_territory_proposal_rows: RLS (read = active admin tier), SELECT-only grants, guard triggers.
--   * seven SECURITY DEFINER functions, service_role only: create / rename / discard / set_row / clear_rows / rebase_rows / import_rows.
--
-- Denials assert the OBSERVED behaviour (zero rows for SELECT, permission denied where no grant exists, an error from the function)
-- AND that the data did not change (a table hash taken as the privileged connection before and after). Synthetic data only (.invalid
-- addresses, fixed UUIDs, fake coordinates); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(203);

-- ---- helpers (pg_temp; callable by any role in this session) -----------------------------------------------------------
create temp table terr_ids (k text primary key, v text);
grant all on terr_ids to public;
create function pg_temp.i(p_k text) returns uuid language sql stable as $$ select v::uuid from terr_ids where k = p_k $$;
create function pg_temp.d(p_n int) returns uuid language sql immutable as $$ select ('d8d8d8d8-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid $$;
create function pg_temp.e(p_n int) returns uuid language sql immutable as $$ select ('e8e8e8e8-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid $$;
create function pg_temp.act(p_s text) returns uuid language sql immutable as $$ select ('a8a8a8a8-0000-4000-8000-0000000000' || p_s)::uuid $$;
-- a hash of both tables, to prove "nothing written"
create function pg_temp.terr_hash() returns text language sql stable as $$
  select md5(coalesce((select string_agg(t::text, '|' order by t.id) from public.sa_territory_proposals t), '') || '#' ||
             coalesce((select string_agg(r::text, '|' order by r.proposal_id, r.detachment_id) from public.sa_territory_proposal_rows r), ''))
$$;
-- run a statement, return its SQLSTATE or 'ok' / its DETAIL
create function pg_temp.terr_state(p_sql text) returns text language plpgsql as $$
begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.terr_detail(p_sql text) returns text language plpgsql as $$
declare v text; begin execute p_sql; return 'ok'; exception when others then get stacked diagnostics v = pg_exception_detail; return v; end $$;

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
--   a1 admin  a2 inactive admin  a3 supervisor (non-admin)  a4 sa-role  a5 super_admin (admin tier; profiles_elevated_implies_admin forces 'admin' alongside it)
insert into auth.users (id, email, aud, role)
select pg_temp.act(s), 'pgtap-prop-' || s || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array['a1', 'a2', 'a3', 'a4', 'a5']) s;
update public.profiles set roles = array['admin'],              status = 'active'   where id = pg_temp.act('a1');
update public.profiles set roles = array['admin'],              status = 'inactive' where id = pg_temp.act('a2');
update public.profiles set roles = array['supervisor'],         status = 'active'   where id = pg_temp.act('a3');
update public.profiles set roles = array['sa'],                 status = 'active'   where id = pg_temp.act('a4');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active'  where id = pg_temp.act('a5');

insert into public.clients (id, name) values
  ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP Proposals Client 1'),
  ('c8c8c8c8-0000-4000-8000-000000000002', 'pgTAP Proposals Client 2');

-- Stores (client 1 unless noted). 01 empty · 02 clean (e1) · 03 clean (e2) · 04 terminated · 05 closed link · 06 client 2
-- 07 needs review (two rows in the SA position) · 08 needs review (sa-type in a DC position) · 09 empty · 10 empty, deletable
-- 11 / 12 / 13 / 16 empty, made ineligible later · 14 clean (e13), reassigned later · 15 empty, becomes needs review · 17 / 18 empty (applied / discarded rows)
insert into public.detachments (id, name, area, city, client_id, start_date, status)
select pg_temp.d(n), 'pgTAP Prop ' || lpad(n::text, 2, '0'), 'Luzon', 'Pgtap City',
       case n when 6 then 'c8c8c8c8-0000-4000-8000-000000000002'::uuid else 'c8c8c8c8-0000-4000-8000-000000000001'::uuid end,
       '2025-01-01', 'operational'
  from generate_series(1, 18) n where n <> 4;
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  (pg_temp.d(4), 'pgTAP Prop 04', 'Luzon', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-01-01');
insert into public.mcdo_stores (store_code, store_name, region, detachment_id, closed_at) values
  ('U005', 'pgTAP Prop 05', 'NORTH', pg_temp.d(5),  now()),
  ('U012', 'pgTAP Prop 12', 'NORTH', pg_temp.d(12), null);

insert into public.employees (id, employee_type, status) values
  (pg_temp.e(1),  'sa',         'on_duty'),
  (pg_temp.e(2),  'sa',         'on_duty'),
  (pg_temp.e(3),  'sa',         'on_duty'),
  (pg_temp.e(4),  'sa',         'resigned'),
  (pg_temp.e(5),  'guard',      'on_duty'),
  (pg_temp.e(6),  'sa',         'on_duty'),
  (pg_temp.e(7),  'supervisor', 'on_duty'),
  (pg_temp.e(8),  'sa',         'on_duty'),
  (pg_temp.e(9),  'sa',         'on_duty'),
  (pg_temp.e(10), 'sa',         'on_duty'),
  (pg_temp.e(11), 'sa',         'on_duty'),
  (pg_temp.e(12), 'sa',         'on_duty'),
  (pg_temp.e(13), 'sa',         'on_duty');
insert into public.detachment_supervisors (detachment_id, employee_id, position, shift) values
  (pg_temp.d(2),  pg_temp.e(1),  'Security Assistant',   'DS'),
  (pg_temp.d(3),  pg_temp.e(2),  'Security Assistant',   null),
  (pg_temp.d(7),  pg_temp.e(6),  'Security Assistant',   null),
  (pg_temp.d(7),  pg_temp.e(7),  'Security Assistant',   null),
  (pg_temp.d(8),  pg_temp.e(8),  'Detachment Commander', null),
  (pg_temp.d(14), pg_temp.e(13), 'Security Assistant',   null);

select has_table('public', 'sa_territory_proposals', 'the proposals table exists');
select has_table('public', 'sa_territory_proposal_rows', 'the rows table exists');
select has_function('public', 'sa_territory_create_proposal', array['uuid', 'uuid', 'text', 'text'], 'create_proposal exists');
select has_function('public', 'sa_territory_rename_proposal', array['uuid', 'uuid', 'text'], 'rename_proposal exists');
select has_function('public', 'sa_territory_discard_proposal', array['uuid', 'uuid'], 'discard_proposal exists');
select has_function('public', 'sa_territory_set_row', array['uuid', 'uuid', 'uuid', 'uuid', 'text'], 'set_row exists');
select has_function('public', 'sa_territory_clear_rows', array['uuid', 'uuid', 'uuid[]'], 'clear_rows exists');
select has_function('public', 'sa_territory_rebase_rows', array['uuid', 'uuid'], 'rebase_rows exists');
select has_function('public', 'sa_territory_import_rows', array['uuid', 'uuid', 'jsonb'], 'import_rows exists');

-- ===== create / rename (as service_role, the only caller) ================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_ids select 'p1', public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', '  Region plan  ', 'first note');
reset role;

select is((select name from public.sa_territory_proposals where id = pg_temp.i('p1')), 'Region plan', 'create: the name is trimmed');
select is((select created_by from public.sa_territory_proposals where id = pg_temp.i('p1')), pg_temp.act('a1'), 'create: created_by is the actor');
select ok((select status = 'draft' and applied_by is null and applied_at is null and apply_result is null from public.sa_territory_proposals where id = pg_temp.i('p1')),
          'create: a draft with no applied stamp');
select is((select note from public.sa_territory_proposals where id = pg_temp.i('p1')), 'first note', 'create: the note is stored');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$select public.sa_territory_create_proposal(pg_temp.act('a5'), 'c8c8c8c8-0000-4000-8000-000000000002', 'DM plan', null)$$,
                'create: a second admin-tier actor (super_admin) is accepted');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', ' region PLAN ', null)$$,
                 '23505', 'sa_territory: duplicate_name', 'create: a draft with the same name (case / outer spaces) in the same client is refused');
select lives_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000002', 'Region plan', null)$$,
                'create: the same name in another client is fine');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', '   ', null)$$,
                 '22023', 'sa_territory: invalid_name', 'create: a blank name is refused');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', repeat('x', 81), null)$$,
                 '22023', 'sa_territory: invalid_name', 'create: an 81-character name is refused');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Long note', repeat('n', 2001))$$,
                 '22023', 'sa_territory: invalid_note', 'create: a 2001-character note is refused');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-0000000000ff', 'No client', null)$$,
                 '22023', 'sa_territory: unknown_client', 'create: an unknown client is refused');
select lives_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p1'), 'Region plan v2')$$, 'rename: a draft can be renamed');
select is((select name from public.sa_territory_proposals where id = pg_temp.i('p1')), 'Region plan v2', 'rename: the new name is stored');
select lives_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Other draft', null)$$, 'create: a second draft in the same client');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p1'), ' other DRAFT ')$$,
                 '23505', 'sa_territory: duplicate_name', 'rename: onto another draft''s name (same client, case / outer spaces) is refused');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p1'), '  ')$$,
                 '22023', 'sa_territory: invalid_name', 'rename: a blank name is refused');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), gen_random_uuid(), 'Nope')$$,
                 'P0002', 'sa_territory: proposal_not_found', 'rename: an unknown proposal');
reset role;

-- ===== allowed set_row / import_rows; base_employee_ids derived server-side ==============================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null) ->> 'proposed_employee_id')::uuid, pg_temp.e(3),
          'set_row: a move to a free active SA is accepted (the result echoes the row)');
select is((public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null) -> 'base_employee_ids'), to_jsonb(array[pg_temp.e(1)]),
          'set_row: base_employee_ids = the store''s current clean SA, derived by the server');
select lives_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(1), pg_temp.e(3), null)$$, 'set_row: an empty store can get an SA');
select lives_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(3), null, '  New SA - Reyes  ')$$,
                'set_row: a free-text label (an SA not in the app yet) is accepted');
reset role;
select is((select base_employee_ids from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(1)), '{}'::uuid[],
          'the base of an empty store is {}');
select is((select base_employee_ids from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(3)), array[pg_temp.e(2)],
          'the base of a clean store is {its SA}');
select is((select proposed_sa_label from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(3)), 'New SA - Reyes',
          'the label is trimmed and stored; no employee on a label row');
select ok((select proposed_employee_id is null from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(3)),
          'a label row has no employee');
select ok(not exists (select 1 from pg_proc p where p.oid = 'public.sa_territory_set_row(uuid,uuid,uuid,uuid,text)'::regprocedure
                         and pg_get_function_arguments(p.oid) ilike '%base%'), 'set_row has no base argument at all: the caller cannot supply it');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(1), pg_temp.e(9), null)$$, 'set_row: replacing the move of a store (upsert)');
reset role;
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(1)), 1, 'the replace left exactly one row for the store');
select is((select proposed_employee_id from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(1)), pg_temp.e(9), 'with the new target');

-- import: a good batch with junk base_employee_ids / extra keys in the payload (ignored; the server derives the base)
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), jsonb_build_array(
             jsonb_build_object('detachment_id', pg_temp.d(9), 'employee_id', pg_temp.e(3), 'base_employee_ids', jsonb_build_array(pg_temp.e(13)), 'status', 'applied'),
             jsonb_build_object('detachment_id', pg_temp.d(10), 'label', 'Import label')))) ->> 'upserted', '2', 'import: a valid batch is written (2 rows)');
reset role;
select is((select base_employee_ids from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(9)), '{}'::uuid[],
          'import: junk base_employee_ids in the payload is ignored (server-derived {})');
select is((select proposed_sa_label from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(10)), 'Import label', 'import: a label row');

-- #3457: the import result is classified from the rows this call wrote. d2 is clean (e1): naming e1 is no change; naming e3 for d3
-- (clean e2) and a label for d10 are moves.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), jsonb_build_array(
            jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(1)),
            jsonb_build_object('detachment_id', pg_temp.d(3), 'employee_id', pg_temp.e(3)),
            jsonb_build_object('detachment_id', pg_temp.d(10), 'label', 'Import label 2'))),
          '{"upserted":3,"moves":2,"no_change":1}'::jsonb, 'import: a row naming the store''s current SA is no_change, the others (incl. a label) are moves');
reset role;

-- ===== validation refusals (nothing written) =============================================================================
create temp table terr_h as select pg_temp.terr_hash() as h;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(4), pg_temp.e(3), null)$$, '22023', 'sa_territory: terminated_store', 'set_row: a terminated store is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(6), pg_temp.e(3), null)$$, '22023', 'sa_territory: store_not_eligible', 'set_row: another client''s store is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(5), pg_temp.e(3), null)$$, '22023', 'sa_territory: store_not_eligible', 'set_row: a store whose mcdo link has closed_at is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), gen_random_uuid(), pg_temp.e(3), null)$$, '22023', 'sa_territory: store_not_eligible', 'set_row: an unknown store is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(5), null)$$, '22023', 'sa_territory: target_not_sa', 'set_row: a non-sa target (guard) is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(7), null)$$, '22023', 'sa_territory: target_not_sa', 'set_row: a promoted supervisor-type target is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(4), null)$$, '22023', 'sa_territory: inactive_target', 'set_row: a resigned SA is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), gen_random_uuid(), null)$$, '22023', 'sa_territory: target_not_found', 'set_row: an unknown employee is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(7), pg_temp.e(3), null)$$, '22023', 'sa_territory: needs_review', 'set_row: a store with two rows in the SA position is refused (needs review)');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(8), pg_temp.e(3), null)$$, '22023', 'sa_territory: needs_review', 'set_row: a store with an sa-type employee in a DC position is refused (needs review)');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), null, null)$$, '22023', 'sa_territory: missing_target', 'set_row: a row with neither an employee nor a label is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), null, '   ')$$, '22023', 'sa_territory: missing_target', 'set_row: a blank label is no label');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), 'both')$$, '22023', 'sa_territory: ambiguous_target', 'set_row: an employee AND a label is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), null, repeat('l', 81))$$, '22023', 'sa_territory: invalid_label', 'set_row: an 81-character label is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), '{}'::jsonb)$$, '22023', 'sa_territory: invalid_rows', 'import: a non-array payload is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), '[]'::jsonb)$$, '22023', 'sa_territory: invalid_rows', 'import: an empty batch is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'),
                     (select jsonb_agg(jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(3))) from generate_series(1, 1001)))$$,
                 '22023', 'sa_territory: invalid_rows', 'import: more than 1000 rows is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), jsonb_build_array(
                     jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(3)),
                     jsonb_build_object('detachment_id', pg_temp.d(7), 'employee_id', pg_temp.e(3))))$$,
                 '22023', 'sa_territory: import_rejected', 'import: one needs-review store refuses the WHOLE batch');
select is((select jsonb_agg(x ->> 'problem' order by (x ->> 'index')::int)
             from jsonb_array_elements(pg_temp.terr_detail($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), jsonb_build_array(
                     jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(3)),
                     jsonb_build_object('detachment_id', pg_temp.d(7), 'employee_id', pg_temp.e(3)),
                     jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(9)),
                     jsonb_build_object('detachment_id', pg_temp.d(4), 'employee_id', pg_temp.e(3)),
                     jsonb_build_object('detachment_id', 'not-a-uuid', 'employee_id', pg_temp.e(3)),
                     jsonb_build_object('detachment_id', pg_temp.d(9), 'employee_id', pg_temp.e(4)),
                     jsonb_build_object('detachment_id', pg_temp.d(1)),
                     to_jsonb('text'::text)))$$)::jsonb) x),
          '["needs_review", "duplicate_store", "terminated_store", "invalid_rows", "inactive_target", "missing_target", "invalid_rows"]'::jsonb,
          'import: every refused row is listed with its reason (index 0 passed; the good row is not listed)');
reset role;
select is(pg_temp.terr_hash(), (select h from terr_h), 'none of the refusals wrote anything');

-- ===== actors: inactive admin / non-admin / unknown, every function, data unchanged ======================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a2'), 'c8c8c8c8-0000-4000-8000-000000000001', 'By inactive', null)$$, '42501', 'sa_territory: actor is not an active admin-tier user', 'create: an inactive admin is refused');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a2'), pg_temp.i('p1'), 'By inactive')$$, '42501', null, 'rename: an inactive admin is refused');
select throws_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a2'), pg_temp.i('p1'))$$, '42501', null, 'discard: an inactive admin is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a2'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'set_row: an inactive admin is refused');
select throws_ok($$select public.sa_territory_clear_rows(pg_temp.act('a2'), pg_temp.i('p1'), array[pg_temp.d(2)])$$, '42501', null, 'clear_rows: an inactive admin is refused');
select throws_ok($$select public.sa_territory_rebase_rows(pg_temp.act('a2'), pg_temp.i('p1'))$$, '42501', null, 'rebase_rows: an inactive admin is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a2'), pg_temp.i('p1'), jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(3))))$$, '42501', null, 'import_rows: an inactive admin is refused');
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a3'), 'c8c8c8c8-0000-4000-8000-000000000001', 'By supervisor', null)$$, '42501', null, 'create: a non-admin (supervisor) actor is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a3'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'set_row: a non-admin actor is refused');
select throws_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a4'), pg_temp.i('p1'))$$, '42501', null, 'discard: an sa-role actor is refused');
select throws_ok($$select public.sa_territory_clear_rows(pg_temp.act('a4'), pg_temp.i('p1'), array[pg_temp.d(2)])$$, '42501', null, 'clear_rows: an sa-role actor is refused');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a3'), pg_temp.i('p1'), jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.d(2), 'employee_id', pg_temp.e(3))))$$, '42501', null, 'import_rows: a non-admin actor is refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('ff'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'set_row: an unknown actor id is refused');
select throws_ok($$select public.sa_territory_set_row(null, pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'set_row: a NULL actor is refused');
select throws_ok($$select public.sa_territory_create_proposal(null, 'c8c8c8c8-0000-4000-8000-000000000001', 'By nobody', null)$$, '42501', null, 'create: a NULL actor is refused');
reset role;
select is(pg_temp.terr_hash(), (select h from terr_h), 'no actor refusal wrote anything');

-- ===== the tables under real roles =======================================================================================
-- admin sees the seeded rows; inactive admin / non-admin see nothing; nobody writes; anon is denied
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a1'))::text, true);
select ok((select count(*) from public.sa_territory_proposals) >= 3, 'authenticated admin: reads the proposals');
select ok((select count(*) from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1')) >= 5, 'authenticated admin: reads the rows');
select throws_ok($$insert into public.sa_territory_proposals (client_id, name, created_by) values ('c8c8c8c8-0000-4000-8000-000000000001', 'forged', pg_temp.act('a1'))$$, '42501', null, 'authenticated admin: INSERT on proposals is denied (no grant)');
select throws_ok($$update public.sa_territory_proposals set name = 'forged' where id = pg_temp.i('p1')$$, '42501', null, 'authenticated admin: UPDATE on proposals is denied');
select throws_ok($$delete from public.sa_territory_proposals where id = pg_temp.i('p1')$$, '42501', null, 'authenticated admin: DELETE on proposals is denied');
select throws_ok($$insert into public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_sa_label) values (pg_temp.i('p1'), pg_temp.d(11), 'forged')$$, '42501', null, 'authenticated admin: INSERT on rows is denied');
select throws_ok($$update public.sa_territory_proposal_rows set proposed_sa_label = 'forged' where proposal_id = pg_temp.i('p1')$$, '42501', null, 'authenticated admin: UPDATE on rows is denied');
select throws_ok($$delete from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1')$$, '42501', null, 'authenticated admin: DELETE on rows is denied');
select throws_ok($$truncate public.sa_territory_proposals$$, '42501', null, 'authenticated admin: TRUNCATE on proposals is denied');
select throws_ok($$truncate public.sa_territory_proposal_rows$$, '42501', null, 'authenticated admin: TRUNCATE on rows is denied');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a5'))::text, true);
select ok((select count(*) from public.sa_territory_proposals) >= 1, 'authenticated super_admin (admin tier): reads proposals');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a2'))::text, true);
select is((select count(*)::int from public.sa_territory_proposals), 0, 'inactive admin: zero proposals');
select is((select count(*)::int from public.sa_territory_proposal_rows), 0, 'inactive admin: zero rows');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a3'))::text, true);
select is((select count(*)::int from public.sa_territory_proposals), 0, 'non-admin (supervisor): zero proposals');
select is((select count(*)::int from public.sa_territory_proposal_rows), 0, 'non-admin (supervisor): zero rows');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a4'))::text, true);
select is((select count(*)::int from public.sa_territory_proposals), 0, 'non-admin (sa): zero proposals');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select * from public.sa_territory_proposals$$, '42501', null, 'anon: SELECT on proposals is denied');
select throws_ok($$select * from public.sa_territory_proposal_rows$$, '42501', null, 'anon: SELECT on rows is denied');
select throws_ok($$insert into public.sa_territory_proposals (client_id, name, created_by) values ('c8c8c8c8-0000-4000-8000-000000000001', 'forged', pg_temp.act('a1'))$$, '42501', null, 'anon: INSERT is denied');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select ok((select count(*) from public.sa_territory_proposals) >= 3, 'service_role: can read');
select throws_ok($$insert into public.sa_territory_proposals (client_id, name, created_by) values ('c8c8c8c8-0000-4000-8000-000000000001', 'forged', pg_temp.act('a1'))$$, '42501', null, 'service_role: a direct INSERT is denied (functions only)');
select throws_ok($$update public.sa_territory_proposals set name = 'forged'$$, '42501', null, 'service_role: a direct UPDATE is denied');
select throws_ok($$delete from public.sa_territory_proposal_rows$$, '42501', null, 'service_role: a direct DELETE of rows is denied');
reset role;
select is(pg_temp.terr_hash(), (select h from terr_h), 'none of the denied direct writes changed the data');

-- the mutation functions are not callable by session roles
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', pg_temp.act('a1'))::text, true);
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'direct', null)$$, '42501', null, 'authenticated admin: create_proposal is denied');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p1'), 'direct')$$, '42501', null, 'authenticated admin: rename_proposal is denied');
select throws_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a1'), pg_temp.i('p1'))$$, '42501', null, 'authenticated admin: discard_proposal is denied');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'authenticated admin: set_row is denied');
select throws_ok($$select public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p1'), array[pg_temp.d(2)])$$, '42501', null, 'authenticated admin: clear_rows is denied');
select throws_ok($$select public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p1'))$$, '42501', null, 'authenticated admin: rebase_rows is denied');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), '[]'::jsonb)$$, '42501', null, 'authenticated admin: import_rows is denied');
select throws_ok($$select public.sa_territory_check_row(pg_temp.act('a1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'authenticated: the internal check_row helper is denied');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'direct', null)$$, '42501', null, 'anon: create_proposal is denied');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p1'), 'direct')$$, '42501', null, 'anon: rename_proposal is denied');
select throws_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a1'), pg_temp.i('p1'))$$, '42501', null, 'anon: discard_proposal is denied');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(2), pg_temp.e(3), null)$$, '42501', null, 'anon: set_row is denied');
select throws_ok($$select public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p1'), array[pg_temp.d(2)])$$, '42501', null, 'anon: clear_rows is denied');
select throws_ok($$select public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p1'))$$, '42501', null, 'anon: rebase_rows is denied');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p1'), '[]'::jsonb)$$, '42501', null, 'anon: import_rows is denied');
reset role;
select is(pg_temp.terr_hash(), (select h from terr_h), 'none of the denied function calls changed the data');

-- ===== lifecycle forgeries (as the privileged connection: the guard fires for every role) ================================
select throws_ok($$update public.sa_territory_proposals set status = 'applied', applied_by = pg_temp.act('a1'), applied_at = now() where id = pg_temp.i('p1')$$,
                  '42501', null, 'forged draft -> applied flip (no flag) is refused');
select throws_ok($$update public.sa_territory_proposals set status = 'discarded' where id = pg_temp.i('p1')$$, '42501', null, 'forged draft -> discarded flip (no flag) is refused');
select throws_ok($$update public.sa_territory_proposals set applied_at = now() where id = pg_temp.i('p1')$$, '42501', null, 'applied_at set outside the functions is refused');
select throws_ok($$update public.sa_territory_proposals set applied_by = pg_temp.act('a1') where id = pg_temp.i('p1')$$, '42501', null, 'applied_by set outside the functions is refused');
select throws_ok($$update public.sa_territory_proposals set apply_result = '{"ok":true}' where id = pg_temp.i('p1')$$, '42501', null, 'apply_result set outside the functions is refused');
select throws_ok($$update public.sa_territory_proposals set created_by = pg_temp.act('a2') where id = pg_temp.i('p1')$$, '42501', null, 'actor spoof: created_by never changes');
select throws_ok($$update public.sa_territory_proposals set client_id = 'c8c8c8c8-0000-4000-8000-000000000002' where id = pg_temp.i('p1')$$, '42501', null, 'client_id never changes');
select throws_ok($$insert into public.sa_territory_proposals (client_id, name, created_by) values ('c8c8c8c8-0000-4000-8000-000000000001', 'forged insert', pg_temp.act('a1'))$$, '42501', null, 'a direct INSERT (no flag) is refused even for the owner');
select throws_ok($$select set_config('app.sa_territory_fn', '1', true); insert into public.sa_territory_proposals (client_id, name, created_by, status, applied_by, applied_at) values ('c8c8c8c8-0000-4000-8000-000000000001', 'forged applied', pg_temp.act('a1'), 'applied', pg_temp.act('a1'), now())$$,
                  '42501', null, 'even with the flag a proposal is born a draft');
select throws_ok($$select set_config('app.sa_territory_fn', '1', true); update public.sa_territory_proposals set client_id = 'c8c8c8c8-0000-4000-8000-000000000002' where id = pg_temp.i('p1')$$,
                  '42501', null, 'even with the flag client_id never changes');
select is(pg_temp.terr_hash(), (select h from terr_h), 'no forgery changed the data');

-- a non-lifecycle edit (name) by the owner still works; the transaction flag is NOT left set after a function call
select is(current_setting('app.sa_territory_fn', true), '', 'the transaction flag is cleared again after the functions ran');

-- ===== cleanup cases (Fable P2-5): stores become ineligible after rows were written ======================================
-- p1 holds rows for stores 01 02 03 09 10; add 11 12 13 14 15 now, THEN change the stores.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(11), pg_temp.e(3), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(12), pg_temp.e(3), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(13), pg_temp.e(3), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(14), pg_temp.e(3), null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(15), pg_temp.e(3), null);
insert into terr_ids select 'p3', public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Doomed', null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p3'), pg_temp.d(16), pg_temp.e(3), null);
reset role;
select is((select base_employee_ids from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(14)), array[pg_temp.e(13)], 'store 14 base = e13 before the change');

update public.detachments set status = 'terminated', end_date = '2026-01-01' where id in (pg_temp.d(11), pg_temp.d(16));
update public.mcdo_stores set closed_at = now() where detachment_id = pg_temp.d(12);
update public.detachments set client_id = 'c8c8c8c8-0000-4000-8000-000000000002' where id = pg_temp.d(13);
delete from public.detachment_supervisors where detachment_id = pg_temp.d(14);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(14), pg_temp.e(9), 'Security Assistant');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(15), pg_temp.e(6), 'Security Assistant'), (pg_temp.d(15), pg_temp.e(7), 'Security Assistant');

create temp table terr_rb as select null::jsonb as j;
grant all on terr_rb to public;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$update terr_rb set j = public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p1'))$$, 'rebase_rows: does not raise although rows are ineligible');
select is((select j -> 'rebased' from terr_rb), '1'::jsonb, 'rebase_rows: exactly the stale row (store 14, reassigned) was rebased');
select is((select jsonb_agg(x order by x) from terr_rb, jsonb_array_elements_text(j -> 'ineligible') x),
          to_jsonb(array(select x::text from unnest(array[pg_temp.d(11), pg_temp.d(12), pg_temp.d(13)]) x order by 1)), 'rebase_rows: flags the terminated, closed and moved-client stores');
select is((select j -> 'needs_review' from terr_rb), to_jsonb(array[pg_temp.d(15)]), 'rebase_rows: flags the store that became needs-review');
reset role;
select is((select base_employee_ids from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(14)), array[pg_temp.e(9)], 'the stale base was refreshed to the new current SA');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id in (pg_temp.d(11), pg_temp.d(12), pg_temp.d(13), pg_temp.d(15))), 4, 'flagged rows were left in place');

-- #3456: the rebase result counts what THIS call changed. Store 14's row proposes e10 with base e9; the store then really moves to e10,
-- so the rebase turns it into a no-change row (no_change 1). A second rebase touches nothing (rebased 0, no_change 0): the count never
-- comes from a caller's stale view of the rows.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(14), pg_temp.e(10), null);
reset role;
delete from public.detachment_supervisors where detachment_id = pg_temp.d(14);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(14), pg_temp.e(10), 'Security Assistant');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update terr_rb set j = public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p1'));
select is((select j - 'ineligible' - 'needs_review' from terr_rb), '{"rebased":1,"no_change":1}'::jsonb, 'rebase_rows: one row re-based, and it now proposes its store''s current SA (no_change 1)');
update terr_rb set j = public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p1'));
select is((select j - 'ineligible' - 'needs_review' from terr_rb), '{"rebased":0,"no_change":0}'::jsonb, 'rebase_rows: a second call re-bases nothing and reports no_change 0');
reset role;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(11), pg_temp.e(9), null)$$, '22023', 'sa_territory: terminated_store', 'set_row for the terminated store is still refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(12), pg_temp.e(9), null)$$, '22023', 'sa_territory: store_not_eligible', 'set_row for the closed store is still refused');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(13), pg_temp.e(9), null)$$, '22023', 'sa_territory: store_not_eligible', 'set_row for the store of another client is still refused');
select is(public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p1'), array[pg_temp.d(11), pg_temp.d(12), pg_temp.d(13), pg_temp.d(15)]), 4,
          'clear_rows removes rows whose store is terminated / closed / moved to another client / needs review');
select is(public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p1'), array[pg_temp.d(11), pg_temp.d(11)]), 0, 'clear_rows: an already cleared store is a no-op (0)');
select is(public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p1'), null), 0, 'clear_rows: a NULL id list is a no-op (0)');
select lives_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p3'), 'Doomed v2')$$, 'rename_proposal works on a proposal whose row is ineligible');
select lives_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a1'), pg_temp.i('p3'))$$, 'discard_proposal succeeds on a proposal with an ineligible (terminated-store) row');
select lives_ok($$select public.sa_territory_discard_proposal(pg_temp.act('a1'), pg_temp.i('p3'))$$, 'discard_proposal is idempotent');
reset role;
select is((select status from public.sa_territory_proposals where id = pg_temp.i('p3')), 'discarded', 'the proposal is discarded');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p3')), 1, 'its row is kept (read-only history)');

-- ===== non-draft proposals are frozen ====================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p3'), pg_temp.d(9), pg_temp.e(3), null)$$, '55000', 'sa_territory: proposal_not_draft', 'set_row on a discarded proposal');
select throws_ok($$select public.sa_territory_clear_rows(pg_temp.act('a1'), pg_temp.i('p3'), array[pg_temp.d(16)])$$, '55000', 'sa_territory: proposal_not_draft', 'clear_rows on a discarded proposal');
select throws_ok($$select public.sa_territory_rebase_rows(pg_temp.act('a1'), pg_temp.i('p3'))$$, '55000', 'sa_territory: proposal_not_draft', 'rebase_rows on a discarded proposal');
select throws_ok($$select public.sa_territory_import_rows(pg_temp.act('a1'), pg_temp.i('p3'), jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.d(9), 'employee_id', pg_temp.e(3))))$$, '55000', 'sa_territory: proposal_not_draft', 'import_rows on a discarded proposal');
select throws_ok($$select public.sa_territory_rename_proposal(pg_temp.act('a1'), pg_temp.i('p3'), 'again')$$, '55000', 'sa_territory: proposal_not_draft', 'rename on a discarded proposal');
select throws_ok($$select public.sa_territory_set_row(pg_temp.act('a1'), gen_random_uuid(), pg_temp.d(9), pg_temp.e(3), null)$$, 'P0002', 'sa_territory: proposal_not_found', 'set_row on an unknown proposal');
select lives_ok($$select public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Doomed v2', null)$$, 'a discarded proposal frees its name (the unique index covers drafts only)');
reset role;
select throws_ok($$update public.sa_territory_proposal_rows set proposed_sa_label = 'edit' where proposal_id = pg_temp.i('p3')$$, '42501', null, 'UPDATE of a discarded proposal''s row is refused');
select throws_ok($$delete from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p3')$$, '42501', null, 'a direct DELETE of a discarded proposal''s row is refused');
select throws_ok($$insert into public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_sa_label) values (pg_temp.i('p3'), pg_temp.d(9), 'late')$$, '42501', null, 'INSERT of a row into a discarded proposal is refused');
select throws_ok($$update public.sa_territory_proposals set name = 'rename direct' where id = pg_temp.i('p3')$$, '42501', null, 'a discarded proposal is read-only even for the owner');

-- ===== applied proposals: undeletable, rows immutable (the stamp is what PR C's apply sets, flag included) ================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_ids select 'p5', public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Applied one', null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p5'), pg_temp.d(17), pg_temp.e(11), null);
reset role;
select set_config('app.sa_territory_fn', '1', true);
update public.sa_territory_proposals set status = 'applied', applied_by = pg_temp.act('a1'), applied_at = now(), apply_result = '{"stores_changed":1}' where id = pg_temp.i('p5');
select set_config('app.sa_territory_fn', '', true);
select is((select status from public.sa_territory_proposals where id = pg_temp.i('p5')), 'applied', 'with the flag a draft can be stamped applied (the path PR C uses)');
select throws_ok($$update public.sa_territory_proposals set name = 'edit' where id = pg_temp.i('p5')$$, '42501', null, 'an applied proposal is read-only (no flag)');
select throws_ok($$select set_config('app.sa_territory_fn', '1', true); update public.sa_territory_proposals set status = 'draft', applied_by = null, applied_at = null where id = pg_temp.i('p5')$$, '42501', null, 'an applied proposal cannot be reopened even with the flag');
select throws_ok($$delete from public.sa_territory_proposals where id = pg_temp.i('p5')$$, '42501', null, 'DELETE of an applied proposal is refused');
select throws_ok($$delete from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p5')$$, '42501', null, 'DELETE of an applied proposal''s rows is refused');
select throws_ok($$update public.sa_territory_proposal_rows set proposed_sa_label = 'edit', proposed_employee_id = null where proposal_id = pg_temp.i('p5')$$, '42501', null, 'UPDATE of an applied proposal''s rows is refused');
select throws_ok($$insert into public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_sa_label) values (pg_temp.i('p5'), pg_temp.d(9), 'late')$$, '42501', null, 'INSERT into an applied proposal''s rows is refused');
select throws_ok($$delete from public.detachments where id = pg_temp.d(17)$$, '42501', null, 'deleting a store referenced by an applied row is refused (the cascade is blocked)');
select throws_ok($$delete from public.employees where id = pg_temp.e(11)$$, '42501', null, 'deleting an employee referenced by an applied row is refused (the cascade is blocked)');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p5')), 1, 'the applied proposal''s row is intact');
select throws_ok($$delete from public.profiles where id = pg_temp.act('a1')$$, '23503', null, 'FK on delete restrict: a profile that created or applied proposals cannot be deleted');
select throws_ok($$delete from public.clients where id = 'c8c8c8c8-0000-4000-8000-000000000001'$$, '23503', null, 'FK on delete restrict: a client with proposals cannot be deleted');

-- ===== cascades from draft / discarded =====================================================================================
-- a store referenced only by a draft row can be deleted (cascade) and an employee likewise
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(10), pg_temp.e(10), null);
reset role;
select lives_ok($$delete from public.detachments where id = pg_temp.d(10)$$, 'deleting a store referenced only by a draft row works');
select is((select count(*)::int from public.sa_territory_proposal_rows where detachment_id = pg_temp.d(10)), 0, 'its draft row went with it (cascade)');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p1'), pg_temp.d(9), pg_temp.e(10), null);
reset role;
select lives_ok($$delete from public.employees where id = pg_temp.e(10)$$, 'deleting an employee referenced only by a draft row works');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposed_employee_id is null and proposed_sa_label is null), 0, 'no row was left without a target');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p1') and detachment_id = pg_temp.d(9)), 0, 'the draft row of the deleted employee went with it (cascade)');
-- a discarded proposal's row: only a cascade may remove it
select lives_ok($$delete from public.detachments where id = pg_temp.d(16)$$, 'a store referenced by a discarded proposal''s row can be deleted (cascade)');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p3')), 0, 'the discarded proposal''s row cascaded away');
-- deleting a draft proposal removes its rows
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into terr_ids select 'p4', public.sa_territory_create_proposal(pg_temp.act('a1'), 'c8c8c8c8-0000-4000-8000-000000000001', 'Throwaway', null);
select public.sa_territory_set_row(pg_temp.act('a1'), pg_temp.i('p4'), pg_temp.d(1), pg_temp.e(3), null);
reset role;
select lives_ok($$delete from public.sa_territory_proposals where id = pg_temp.i('p4')$$, 'deleting a draft proposal (owner path) works');
select is((select count(*)::int from public.sa_territory_proposal_rows where proposal_id = pg_temp.i('p4')), 0, 'and its rows cascade away');

-- ===== TRUNCATE guards ====================================================================================================
select throws_ok($$truncate public.sa_territory_proposals cascade$$, '42501', null, 'TRUNCATE of the proposals table is refused (even for the owner, even with CASCADE)');
select throws_ok($$truncate public.sa_territory_proposal_rows$$, '42501', null, 'TRUNCATE of the rows table is refused (even for the owner)');
select ok((select count(*) from public.sa_territory_proposal_rows) > 0 and (select count(*) from public.sa_territory_proposals) > 0, 'both tables still hold their rows');

-- ===== attributes ==========================================================================================================
select ok((select bool_and(prosecdef) from pg_proc where oid in (
            'public.sa_territory_create_proposal(uuid,uuid,text,text)'::regprocedure, 'public.sa_territory_rename_proposal(uuid,uuid,text)'::regprocedure,
            'public.sa_territory_discard_proposal(uuid,uuid)'::regprocedure, 'public.sa_territory_set_row(uuid,uuid,uuid,uuid,text)'::regprocedure,
            'public.sa_territory_clear_rows(uuid,uuid,uuid[])'::regprocedure, 'public.sa_territory_rebase_rows(uuid,uuid)'::regprocedure,
            'public.sa_territory_import_rows(uuid,uuid,jsonb)'::regprocedure)), 'all seven mutation functions are SECURITY DEFINER');
select ok((select bool_and(exists (select 1 from unnest(proconfig) c where c like 'search_path=%')) from pg_proc where proname like 'sa_territory_%' and proname <> 'sa_territory_homes' and pronamespace = 'public'::regnamespace
             and proname in ('sa_territory_create_proposal', 'sa_territory_rename_proposal', 'sa_territory_discard_proposal', 'sa_territory_set_row', 'sa_territory_clear_rows',
                             'sa_territory_rebase_rows', 'sa_territory_import_rows', 'sa_territory_check_row', 'sa_territory_store_state', 'sa_territory_require_actor',
                             'sa_territory_inactive_statuses', 'sa_territory_proposals_guard', 'sa_territory_rows_guard', 'sa_territory_truncate_guard')), 'every new function pins search_path');
select ok(not exists (select 1 from pg_proc p, unnest(array['anon', 'authenticated']) r
                       where p.pronamespace = 'public'::regnamespace
                         and p.proname in ('sa_territory_create_proposal', 'sa_territory_rename_proposal', 'sa_territory_discard_proposal', 'sa_territory_set_row',
                                           'sa_territory_clear_rows', 'sa_territory_rebase_rows', 'sa_territory_import_rows', 'sa_territory_check_row',
                                           'sa_territory_store_state', 'sa_territory_require_actor', 'sa_territory_inactive_statuses', 'sa_territory_proposals_guard',
                                           'sa_territory_rows_guard', 'sa_territory_truncate_guard')
                         and has_function_privilege(r, p.oid, 'execute')), 'neither anon nor authenticated can execute any new function');
select ok((select bool_and(has_function_privilege('service_role', p.oid, 'execute')) from pg_proc p where p.pronamespace = 'public'::regnamespace
             and p.proname in ('sa_territory_create_proposal', 'sa_territory_rename_proposal', 'sa_territory_discard_proposal', 'sa_territory_set_row',
                               'sa_territory_clear_rows', 'sa_territory_rebase_rows', 'sa_territory_import_rows')), 'service_role can execute the seven mutation functions');
select ok((select relrowsecurity from pg_class where oid = 'public.sa_territory_proposals'::regclass) and (select relrowsecurity from pg_class where oid = 'public.sa_territory_proposal_rows'::regclass),
          'RLS is on for both tables');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename in ('sa_territory_proposals', 'sa_territory_proposal_rows')), 2, 'exactly one policy per table');
select ok((select bool_and(cmd = 'SELECT' and roles = array['authenticated']::name[]) from pg_policies where schemaname = 'public' and tablename in ('sa_territory_proposals', 'sa_territory_proposal_rows')),
          'both are SELECT policies for authenticated only');
select ok((select bool_and(qual ilike '%is_admin_tier%' and qual ilike '%is_active_user%' and qual not ilike '%''admin''%') from pg_policies where schemaname = 'public' and tablename in ('sa_territory_proposals', 'sa_territory_proposal_rows')),
          'the policies use the admin tier + active account, never a literal admin array');
select ok(not has_table_privilege('anon', 'public.sa_territory_proposals', 'select') and not has_table_privilege('anon', 'public.sa_territory_proposal_rows', 'select'), 'anon holds no privilege');
select is((select count(*)::int from pg_trigger where not tgisinternal and tgrelid in ('public.sa_territory_proposals'::regclass, 'public.sa_territory_proposal_rows'::regclass)
              and (tgtype & 32) = 32), 2, 'a BEFORE TRUNCATE statement trigger on each of the two tables');
select is(public.sa_territory_inactive_statuses(), array['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'],
          'the inactive-status mirror lists the five permanent-out statuses (the vitest parity test compares it with lib/employee-statuses.ts)');
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), null, 'sanity: the target is valid while on_duty');
update public.employees set status = 'dismissed' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), 'inactive_target', 'status dismissed is refused');
update public.employees set status = 'backout' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), 'inactive_target', 'status backout is refused');
update public.employees set status = 'resigned' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), 'inactive_target', 'status resigned is refused');
update public.employees set status = 'awol_permanent' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), 'inactive_target', 'status awol_permanent is refused');
update public.employees set status = 'deceased' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), 'inactive_target', 'status deceased is refused');
update public.employees set status = 'on_vacation_leave' where id = pg_temp.e(3);
select is((select problem from public.sa_territory_check_row('c8c8c8c8-0000-4000-8000-000000000001', pg_temp.d(1), pg_temp.e(3), null)), null, 'a temporarily-out status (on leave) is still a valid target');

select * from finish();
rollback;
