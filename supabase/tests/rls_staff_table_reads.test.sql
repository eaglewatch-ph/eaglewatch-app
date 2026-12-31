-- RLS proof for the read rules of thirteen staff history, import and slot tables (migration 20270406100000_staff_table_read_rules.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
--   The admin tier reads all thirteen. The `sa` role also reads temp_out_guards. Every rule requires an active account.
-- TWIN RULE: every DENY sits next to an ALLOW that differs in exactly one fact (role or status).
-- Users: 1 super_admin · 2 department_manager · 3 admin · 4 INACTIVE admin (1 and 2 also hold admin: profiles_elevated_implies_admin)
--        5 supervisor of the site · 6 guard (the fixture rows are about this guard) · 7 SA of the site · 8 INACTIVE SA
--        9 SA who also holds supervisor
-- Rows: exactly one per table (id = pg_temp.r(n)), read by the granted column `id`: the phone columns are closed to every session role.
-- pg_temp.seen() = fixture rows visible to the caller, one count per table, in this order:
--   slot history / episodes / temp out / 201 batches / overdue nudges / addresses / contacts / dependents / NC tags / NC tag audits /
--   placement matches / roster drafts / discipline nudges
-- "reads with no error" and the row counts are asserted apart, so a lost grant cannot pass as a refused row.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('57ab0000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('57ab0000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('57ab0000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.r(n int) returns uuid language sql immutable as $$ select ('57ab0000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.seen() returns text language sql as $$
  select concat_ws('/',
    (select count(id) from public.guard_slot_history           where id = pg_temp.r(1)),
    (select count(id) from public.employee_employment_episodes where id = pg_temp.r(2)),
    (select count(id) from public.temp_out_guards              where id = pg_temp.r(3)),
    (select count(id) from public.doc201_import_batches        where id = pg_temp.r(4)),
    (select count(id) from public.overdue_supervisor_nudges    where id = pg_temp.r(5)),
    (select count(id) from public.employee_addresses           where id = pg_temp.r(6)),
    (select count(id) from public.employee_contacts            where id = pg_temp.r(7)),
    (select count(id) from public.employee_dependents          where id = pg_temp.r(8)),
    (select count(id) from public.non_conforming_tags          where id = pg_temp.r(9)),
    (select count(id) from public.non_conforming_tag_audits    where id = pg_temp.r(10)),
    (select count(id) from public.placement_matches            where id = pg_temp.r(11)),
    (select count(id) from public.roster_drafts                where id = pg_temp.r(12)),
    (select count(id) from public.discipline_case_nudges       where id = pg_temp.r(13))) $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-str-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 9) i;
update public.profiles set roles = array['super_admin','admin'],        status = 'active'   where id = pg_temp.u(1);
update public.profiles set roles = array['department_manager','admin'], status = 'active'   where id = pg_temp.u(2);
update public.profiles set roles = array['admin'],                      status = 'active'   where id = pg_temp.u(3);
update public.profiles set roles = array['admin'],                      status = 'inactive' where id = pg_temp.u(4);
update public.profiles set roles = array['supervisor'],                 status = 'active'   where id = pg_temp.u(5);
update public.profiles set roles = array['guard'],                      status = 'active'   where id = pg_temp.u(6);
update public.profiles set roles = array['sa'],                         status = 'active'   where id = pg_temp.u(7);
update public.profiles set roles = array['sa'],                         status = 'inactive' where id = pg_temp.u(8);
update public.profiles set roles = array['sa','supervisor'],            status = 'active'   where id = pg_temp.u(9);

insert into public.clients (id, name) values (pg_temp.d(9999), 'pgTAP STR Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP STR Site', 'NCR', 'Pgtap City', pg_temp.d(9999), '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id, user_id) values
  (pg_temp.e(1), 'guard',      'on_duty', pg_temp.d(1), pg_temp.u(6)),
  (pg_temp.e(2), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.u(5)),
  (pg_temp.e(3), 'sa',         'on_duty', pg_temp.d(1), pg_temp.u(7));
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(2), 'Supervisor'),
  (pg_temp.d(1), pg_temp.e(3), 'Security Assistant');

insert into public.guard_slot_history (id, detachment_id, slot_number, action, new_employee_id, new_guard_name)
  values (pg_temp.r(1), pg_temp.d(1), 9, 'assign', pg_temp.e(1), 'pgTAP Guard');
insert into public.employee_employment_episodes (id, employee_id, start_date, end_date, exit_reason, source)
  values (pg_temp.r(2), pg_temp.e(1), '2023-01-01', '2023-06-30', 'resigned', 'manual');
insert into public.temp_out_guards (id, detachment_id, guard_name) values (pg_temp.r(3), pg_temp.d(1), 'pgTAP Temp Out');
insert into public.doc201_import_batches (id) values (pg_temp.r(4));
insert into public.overdue_supervisor_nudges (id, movement_id, guard_id, detachment_id, nudged_by)
  values (pg_temp.r(5), pg_temp.r(100), pg_temp.e(1), pg_temp.d(1), pg_temp.u(3));
insert into public.employee_addresses (id, employee_id, address) values (pg_temp.r(6), pg_temp.e(1), 'pgTAP Address');
insert into public.employee_contacts (id, employee_id, value) values (pg_temp.r(7), pg_temp.e(1), 'pgTAP Contact');
insert into public.employee_dependents (id, employee_id, name) values (pg_temp.r(8), pg_temp.e(1), 'pgTAP Dependent');
insert into public.non_conforming_tag_labels (id, label) values (pg_temp.r(101), 'pgTAP STR Label');
insert into public.non_conforming_tags (id, employee_id, label_id, tagged_by) values (pg_temp.r(9), pg_temp.e(1), pg_temp.r(101), pg_temp.u(3));
insert into public.non_conforming_tag_audits (id, tag_id, action) values (pg_temp.r(10), pg_temp.r(9), 'create');
insert into public.placement_matches (id, applicant_id) values (pg_temp.r(11), pg_temp.e(1));
insert into public.roster_drafts (id, detachment_id, name) values (pg_temp.r(12), pg_temp.d(1), 'pgTAP Draft');
insert into public.discipline_case_nudges (id, ias_record_id, guard_id, detachment_id)
  values (pg_temp.r(13), pg_temp.r(102), pg_temp.e(1), pg_temp.d(1));

set local role authenticated;

-- ===== admin tier: every fixture row =====
select pg_temp.act(1); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'super_admin reads the thirteen tables with no error');
select is(pg_temp.seen(), '1/1/1/1/1/1/1/1/1/1/1/1/1', '... and sees the row in every one');
select pg_temp.act(2); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'department_manager reads the thirteen tables with no error');
select is(pg_temp.seen(), '1/1/1/1/1/1/1/1/1/1/1/1/1', '... and sees the row in every one');
select pg_temp.act(3); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'admin reads the thirteen tables with no error');
select is(pg_temp.seen(), '1/1/1/1/1/1/1/1/1/1/1/1/1', '... and sees the row in every one');
select pg_temp.act(4); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'INACTIVE admin reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/0/0/0/0/0/0/0/0/0/0/0', '... and sees no row');

-- ===== other roles: nothing, not even rows about the caller or their own site =====
select pg_temp.act(5); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'supervisor reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/0/0/0/0/0/0/0/0/0/0/0', '... and sees no row, their own site included');
select pg_temp.act(6); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'guard reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/0/0/0/0/0/0/0/0/0/0/0', '... and sees no row, their own included');

-- ===== the sa role: temp_out_guards only =====
select pg_temp.act(7); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'SA reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/1/0/0/0/0/0/0/0/0/0/0', '... and sees the temp-out row only');
select pg_temp.act(8); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'INACTIVE SA reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/0/0/0/0/0/0/0/0/0/0/0', '... and sees no row');
select pg_temp.act(9); select is(pg_temp.st('select pg_temp.seen()'), 'ok', 'SA with a second role reads the thirteen tables with no error');
select is(pg_temp.seen(), '0/0/1/0/0/0/0/0/0/0/0/0/0', '... and still sees the temp-out row only');

-- ===== an SA's slot writes still save and write their history rows =====
select pg_temp.act(7);
select is(public.set_guard_slot(pg_temp.d(1), 1, 'pgTAP Slot Guard', null, null), 'saved', 'SA of the site saves a slot');
select is(public.move_guard_slot(pg_temp.d(1), 1, 2, null, 'pgTAP Slot Guard', null)->>'status', 'moved', 'SA of the site moves it');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_slot_history where detachment_id = pg_temp.d(1) and changed_by = pg_temp.u(7)),
          3, '... both writes left their history rows (1 assign + 2 swap)');

-- ===== the read rules stand on their own: no FOR ALL write policy helping (rolled back with everything else) =====
drop policy "episodes: admin write" on public.employee_employment_episodes;
set local role authenticated;
select pg_temp.act(3); select is(pg_temp.seen(), '1/1/1/1/1/1/1/1/1/1/1/1/1', 'without the episodes write policy an admin still reads all thirteen tables');
reset role;

select * from finish();
rollback;
