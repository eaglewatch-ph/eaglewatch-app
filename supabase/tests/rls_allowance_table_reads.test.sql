-- RLS proof for the read rules of detachment_supervisor_allowance, supervisor_profiles, promotion_order_signatories,
-- employee_classification_changes and employee_training_entries (migration 20270328100000_allowance_table_read_rules.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
--   The admin tier reads all five tables. A supervisor reads their own allowance rows, linked by user_id or by linked_user_ids, on a
--   main detachment and on its sub. Every rule requires an active account.
-- TWIN RULE: every DENY sits next to an ALLOW that differs in exactly one fact (link kind, owner of the row, role, status).
-- Users: 1 supervisor A (user_id) · 2 supervisor B (ONLY linked_user_ids) · 3 INACTIVE supervisor C · 4 guard · 5 SA
--        6 super_admin · 7 department_manager · 8 admin · 9 INACTIVE admin (6 and 7 also hold admin: profiles_elevated_implies_admin)
--        8 and 9 are in Materials, which has Clients view and edit: the history read and the allowance save ask for it.
--        The admin who has neither section is in supervisor_position_history.test.sql.
-- Detachments: 1 main, 2 its sub. Employees 1-3 = supervisors A, B, C.
-- Rows: allowance A on main and sub, B on main, C on main · profiles A, B, C · one signatory · history A, B · training A, B.
-- pg_temp.seen() = fixture rows visible to the caller, "allowance/profiles/signatories/history/training".
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('3a7e0000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('3a7e0000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('3a7e0000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.r(n int) returns uuid language sql immutable as $$ select ('3a7e0000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- allowance rows of supervisor n the caller can read
create function pg_temp.dsa(n int) returns int language sql as $$
  select count(*)::int from public.detachment_supervisor_allowance where employee_id = pg_temp.e(n) $$;
create function pg_temp.seen() returns text language sql as $$
  select concat_ws('/',
    (select count(*) from public.detachment_supervisor_allowance where employee_id in (pg_temp.e(1), pg_temp.e(2), pg_temp.e(3))),
    (select count(*) from public.supervisor_profiles where employee_id in (pg_temp.e(1), pg_temp.e(2), pg_temp.e(3))),
    (select count(*) from public.promotion_order_signatories where id = pg_temp.r(1)),
    (select count(*) from public.employee_classification_changes where id in (pg_temp.r(2), pg_temp.r(3))),
    (select count(*) from public.employee_training_entries where id in (pg_temp.r(4), pg_temp.r(5)))) $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-atr-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 9) i;
update public.profiles set roles = array['supervisor'],         status = 'active'   where id in (pg_temp.u(1), pg_temp.u(2));
update public.profiles set roles = array['supervisor'],         status = 'inactive' where id = pg_temp.u(3);
update public.profiles set roles = array['guard'],              status = 'active'   where id = pg_temp.u(4);
update public.profiles set roles = array['sa'],                 status = 'active'   where id = pg_temp.u(5);
update public.profiles set roles = array['super_admin','admin'], status = 'active'   where id = pg_temp.u(6);
update public.profiles set roles = array['department_manager','admin'], status = 'active' where id = pg_temp.u(7);
update public.profiles set roles = array['admin'], admin_classifications = array['materials'], status = 'active'   where id = pg_temp.u(8);
update public.profiles set roles = array['admin'], admin_classifications = array['materials'], status = 'inactive' where id = pg_temp.u(9);

insert into public.clients (id, name) values (pg_temp.d(9999), 'pgTAP ATR Client');
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id) values
  (pg_temp.d(1), 'pgTAP ATR Main', 'NCR', 'Pgtap City', pg_temp.d(9999), '2025-01-01', null),
  (pg_temp.d(2), 'pgTAP ATR Sub',  'NCR', 'Pgtap City', pg_temp.d(9999), '2025-01-01', pg_temp.d(1));
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids) values
  (pg_temp.e(1), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.u(1), '{}'),
  (pg_temp.e(2), 'supervisor', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(2)]),
  (pg_temp.e(3), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.u(3), '{}');

insert into public.detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, effective_from) values
  (pg_temp.d(1), pg_temp.e(1), '100', '2026-01-01'),
  (pg_temp.d(2), pg_temp.e(1), '200', '2026-01-01'),
  (pg_temp.d(1), pg_temp.e(2), '300', '2026-01-01'),
  (pg_temp.d(1), pg_temp.e(3), '400', '2026-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(1), pg_temp.e(1), 'Supervisor');
insert into public.supervisor_profiles (employee_id) values (pg_temp.e(1)), (pg_temp.e(2)), (pg_temp.e(3));
insert into public.promotion_order_signatories (id, role_label, name, title) values (pg_temp.r(1), 'pgTAP', 'pgTAP Signatory', 'pgTAP');
insert into public.employee_classification_changes (id, employee_id, from_type, to_type, direction) values
  (pg_temp.r(2), pg_temp.e(1), 'guard', 'supervisor', 'promote'),
  (pg_temp.r(3), pg_temp.e(2), 'guard', 'supervisor', 'promote');
insert into public.employee_training_entries (id, employee_id, name) values
  (pg_temp.r(4), pg_temp.e(1), 'pgTAP Training'),
  (pg_temp.r(5), pg_temp.e(2), 'pgTAP Training');

set local role authenticated;

-- ===== admin tier: every fixture row =====
select pg_temp.act(6); select is(pg_temp.seen(), '4/3/1/2/2', 'super_admin reads every row of the five tables');
select pg_temp.act(7); select is(pg_temp.seen(), '4/3/1/2/2', 'department_manager reads every row of the five tables');
select pg_temp.act(8); select is(pg_temp.seen(), '4/3/1/2/2', 'admin reads every row of the five tables');
select pg_temp.act(9); select is(pg_temp.seen(), '0/0/0/0/0', 'INACTIVE admin reads no row of the five tables');

-- ===== supervisors: own allowance rows only =====
select pg_temp.act(1); select is(pg_temp.dsa(1), 2, 'supervisor A (user_id) reads own allowance rows on the main and the sub');
select pg_temp.act(1); select is(pg_temp.seen(), '2/0/0/0/0', '... and nothing else: no colleague row, no profile, history or training (own included), no signatory');
select pg_temp.act(2); select is(pg_temp.dsa(2), 1, 'supervisor B (linked_user_ids only) reads own allowance row');
select pg_temp.act(2); select is(pg_temp.dsa(1), 0, 'supervisor B reads none of supervisor A''s allowance rows (twin)');
select pg_temp.act(2); select is(pg_temp.seen(), '1/0/0/0/0', 'supervisor B reads nothing else');
select pg_temp.act(3); select is(pg_temp.dsa(3), 0, 'INACTIVE supervisor reads none of their own allowance rows');
select pg_temp.act(3); select is(pg_temp.seen(), '0/0/0/0/0', 'INACTIVE supervisor reads no row of the five tables');

-- ===== other roles: nothing =====
select pg_temp.act(4); select is(pg_temp.seen(), '0/0/0/0/0', 'guard reads no row of the five tables');
select pg_temp.act(5); select is(pg_temp.seen(), '0/0/0/0/0', 'SA reads no row of the five tables');

-- ===== the admin write path still works =====
select pg_temp.act(8);
select is(pg_temp.st(format($f$select public.save_supervisor_amounts(%L, %L)$f$, pg_temp.d(1), jsonb_build_array(jsonb_build_object('employee_id', pg_temp.e(1),
            'client_subsidized', '1234', 'agency_subsidized', null, 'expected_client_subsidized', '100', 'expected_agency_subsidized', null)))),
          'ok', 'admin saves an amount through save_supervisor_amounts');

reset role;
select set_config('request.jwt.claims', '', true);
select is((select string_agg(client_subsidized || case when effective_to is null then ' open' else ' closed' end, ', ' order by client_subsidized)
             from public.detachment_supervisor_allowance where detachment_id = pg_temp.d(1) and employee_id = pg_temp.e(1)),
          '100 closed, 1234 open', '... the new amount is the open range and the earlier one is closed');

-- ===== the read rules stand on their own: no FOR ALL write policy helping (rolled back with everything else) =====
drop policy "supervisor_profiles: admin write" on public.supervisor_profiles;
drop policy "po_signatories: admin write" on public.promotion_order_signatories;
drop policy "employee_training_entries: admin write" on public.employee_training_entries;
set local role authenticated;
select pg_temp.act(8); select is(pg_temp.seen(), '5/3/1/2/2', 'without the write policies an admin still reads all five tables');
select pg_temp.act(1); select is(pg_temp.seen(), '3/0/0/0/0', 'without the write policies supervisor A still reads only own allowance rows');
reset role;

select * from finish();
rollback;
