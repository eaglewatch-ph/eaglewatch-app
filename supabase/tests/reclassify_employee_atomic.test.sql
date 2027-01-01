-- Proof for 20261112100000_reclassify_employee_atomic.sql, run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Under test: public.reclassify_employee(...) (SECURITY INVOKER, service_role-only EXECUTE), public.operational_roles_for_employee_type(text)
-- and the widened employee_classification_changes.direction CHECK. The cross-session proofs (lock ORDER, double call, RPC vs an ordinary
-- employee update, offboarding) are scripts/sql-arms/20261112100000-reclassify-employee-race.mjs; one session cannot show them.
--
--   1. shape and grants          2. SQL role mirror          3. direction CHECK
--   4. every transition (title, history direction, slots, supervisor_profiles, SA mirroring)
--   5. F1 own slots removed first / roster of others untouched / ON CONFLICT additive
--   6. F2 slot title rules        7. stale / unsupported / not found
--   8. F7 terminal status + terminated detachment     9. SA conflicts
--  10. exactly-one-row assertion and rollback on a failing history insert
--  11. login roles: canonical set, RBAC kept, eligibility (F4), deactivated accounts, checkbox off
--  12. store groups enabled: advisory lock taken, slot write commits
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(126);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'pgtap-rc-a1@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 1
  ('a5a5a5a5-0000-4000-8000-0000000000a2', 'pgtap-rc-a2@pgtap.invalid', 'authenticated', 'authenticated'),   -- alias of emp 1 only
  ('a5a5a5a5-0000-4000-8000-0000000000a3', 'pgtap-rc-a3@pgtap.invalid', 'authenticated', 'authenticated'),   -- alias of emp 1 AND emp 2
  ('a5a5a5a5-0000-4000-8000-0000000000a4', 'pgtap-rc-a4@pgtap.invalid', 'authenticated', 'authenticated'),   -- linked to nobody
  ('a5a5a5a5-0000-4000-8000-0000000000a5', 'pgtap-rc-a5@pgtap.invalid', 'authenticated', 'authenticated'),   -- deactivated alias of emp 1
  ('a5a5a5a5-0000-4000-8000-0000000000b1', 'pgtap-rc-b1@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 2
  ('a5a5a5a5-0000-4000-8000-0000000000c1', 'pgtap-rc-c1@pgtap.invalid', 'authenticated', 'authenticated');   -- changed_by
update public.profiles set roles = array['guard'],                                                   status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard', 'department_manager', 'admin'],                   status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'],                                                   status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['guard'],                                                   status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['guard'],                                                   status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['guard'],                                                   status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000b1';

insert into public.clients (id, name, gapless_store_groups) values
  ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP RC Client',          false),
  ('c5c5c5c5-0000-4000-8000-000000000002', 'pgTAP RC Client Gapless',  false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'pgTAP RC D1', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'operational', null),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'pgTAP RC D2', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'operational', null),
  ('d5d5d5d5-0000-4000-8000-000000000003', 'pgTAP RC D3', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'operational', null),
  ('d5d5d5d5-0000-4000-8000-000000000004', 'pgTAP RC D4 closed', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-06-30'),
  ('d5d5d5d5-0000-4000-8000-000000000005', 'pgTAP RC D5 gapless', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000002', '2025-01-01', 'operational', null),
  ('d5d5d5d5-0000-4000-8000-000000000006', 'pgTAP RC D6', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'operational', null);
-- one store per detachment 1 and 2, so the SA mirror (sa_store_assignments) has something to mirror
insert into public.stores (id, name, area, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000a1', 'pgTAP RC Store 1', 'NCR', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-0000000000a2', 'pgTAP RC Store 2', 'NCR', 'd5d5d5d5-0000-4000-8000-000000000002');

-- ---- helpers ------------------------------------------------------------------------------------------------------------
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('f5f5f5f5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d5d5d5d5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.acc(c text) returns uuid language sql immutable as $f$ select ('a5a5a5a5-0000-4000-8000-0000000000' || c)::uuid $f$;
create function pg_temp.mk(n int, p_type text, p_status text default 'on_duty', p_pos text default null,
                           p_user uuid default null, p_alias uuid[] default '{}') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, position, user_id, linked_user_ids)
  values (pg_temp.e(n), p_type, p_status, 'PGT-RC-' || n, p_pos, p_user, p_alias);
  return pg_temp.e(n);
end $f$;
create function pg_temp.slot(n int, p_det int, p_pos text) returns void language sql as $f$
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(p_det), pg_temp.e(n), p_pos)
$f$;
-- the RPC, as the privileged connection
create function pg_temp.rc(p_emp int, p_from text, p_to text, p_accts uuid[] default '{}', p_det int default null,
                           p_title text default null, p_reason text default 'pgtap', p_ctx int default null) returns jsonb language sql as $f$
  select public.reclassify_employee(pg_temp.e(p_emp), p_from, p_to, p_reason, pg_temp.acc('c1'), p_accts,
                                    case when p_det is null then null else pg_temp.d(p_det) end, p_title,
                                    case when p_ctx is null then null else pg_temp.d(p_ctx) end)
$f$;
create function pg_temp.etype(n int) returns text language sql as $f$ select employee_type from public.employees where id = pg_temp.e(n) $f$;
create function pg_temp.epos(n int)  returns text language sql as $f$ select position      from public.employees where id = pg_temp.e(n) $f$;
create function pg_temp.nslots(n int) returns int language sql as $f$ select count(*)::int from public.detachment_supervisors where employee_id = pg_temp.e(n) $f$;
create function pg_temp.nhist(n int)  returns int language sql as $f$ select count(*)::int from public.employee_classification_changes where employee_id = pg_temp.e(n) $f$;
create function pg_temp.roles(c text) returns text[] language sql as $f$ select roles from public.profiles where id = pg_temp.acc(c) $f$;
create function pg_temp.nmirror(n int) returns int language sql as $f$ select count(*)::int from public.sa_store_assignments where sa_id = pg_temp.e(n) $f$;
create temp table t_r(k text primary key, r jsonb);
grant all on t_r to service_role;

-- employees: 1 guard (accounts a1 primary; a2, a3, a5 aliases)   2 guard (primary b1; alias a3)   3 sa with slot at D1
--            4 supervisor with slot at D2   5 guard   6 guard (resigned)   7 sa (resigned) with a slot   8 guard   9 sa without slots
-- Employees 1 and 2 deliberately share alias a3 (the ambiguous-alias case, section 11); trg_employees_one_holder_per_account (20261230100000)
-- would refuse that seed, so it is off for these two seed statements only and back on before any behaviour under test runs.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(1, 'guard', 'on_duty', 'Security Guard', pg_temp.acc('a1'),
                  array[pg_temp.acc('a2'), pg_temp.acc('a3'), pg_temp.acc('a5')]);
select pg_temp.mk(2, 'guard', 'on_duty', 'Security Guard', pg_temp.acc('b1'), array[pg_temp.acc('a3')]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(3, 'sa',         'on_duty', 'Security Assistant');
select pg_temp.mk(4, 'supervisor', 'on_duty', 'Supervisor');
select pg_temp.mk(5, 'guard');
select pg_temp.mk(6, 'guard', 'resigned');
select pg_temp.mk(7, 'sa', 'resigned', 'Security Assistant');
select pg_temp.mk(8, 'guard');
select pg_temp.mk(9, 'sa', 'on_duty', 'Security Assistant');
select pg_temp.slot(3, 1, 'Security Assistant');
select pg_temp.slot(4, 2, 'Supervisor');
select pg_temp.slot(7, 3, 'Security Assistant');
-- the rest of D1's roster: a commander who must survive everything below
select pg_temp.mk(20, 'supervisor', 'on_duty', 'Detachment Commander');
select pg_temp.slot(20, 1, 'Detachment Commander');

-- ===== 1. shape and grants ===================================================================================================
select is((select prosecdef from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)'::regprocedure),
          false, 'reclassify_employee is SECURITY INVOKER');
select ok((select proconfig from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)'::regprocedure)
          @> array['search_path=public, pg_temp'], 'search_path is pinned to public, pg_temp');
select is(has_function_privilege('service_role', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE'), true,  'service_role may execute');
select is(has_function_privilege('authenticated', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE'), false, 'authenticated may not execute');
select is(has_function_privilege('anon',          'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE'), false, 'anon may not execute');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)'::regprocedure and a.grantee = 0),
          0, 'no PUBLIC grant is left on the function');
select is(has_function_privilege('authenticated', 'public.operational_roles_for_employee_type(text)', 'EXECUTE'), false, 'the role helper is closed to authenticated too');
select is(has_function_privilege('service_role',  'public.operational_roles_for_employee_type(text)', 'EXECUTE'), true,  'the role helper is open to service_role');
-- the lock-order contract in the SOURCE: the advisory lock is taken before the employee row is locked
select ok(position('pg_advisory_xact_lock(hashtext(''store_group_renumber''))' in (select prosrc from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)'::regprocedure))
          between 1 and position('FOR UPDATE' in (select prosrc from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)'::regprocedure)) - 1,
          'the store-group advisory lock appears BEFORE the employee FOR UPDATE in the function body');

set local role authenticated;
select throws_ok($$ select public.reclassify_employee(pg_temp.e(5), 'guard', 'sa') $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select public.reclassify_employee(pg_temp.e(5), 'guard', 'sa') $$, '42501', null, 'anon is refused (42501)');
reset role;
set local role service_role;
select lives_ok($$ insert into t_r select 'svc', public.reclassify_employee(pg_temp.e(8), 'guard', 'supervisor', null, null, '{}', null, 'Supervisor') $$,
                'service_role executes it (under its own table grants and the real triggers)');
reset role;
select is(pg_temp.etype(8), 'supervisor', 'the service_role call changed the type');

-- ===== 2. the SQL mirror of computeRolesForEmployeeType =========================================================================
select is(public.operational_roles_for_employee_type('sa'),         array['guard','supervisor','sa'], 'sa -> guard, supervisor, sa');
select is(public.operational_roles_for_employee_type('supervisor'), array['guard','supervisor'],      'supervisor -> guard, supervisor');
select is(public.operational_roles_for_employee_type('guard'),      array['guard'],                   'guard -> guard');
select is(public.operational_roles_for_employee_type('office'),     array[]::text[],                  'office -> nothing');
select is(public.operational_roles_for_employee_type(null),         array['guard'],                   'null -> guard (the TS fallback)');

-- ===== 3. direction CHECK ====================================================================================================
select is((select count(*)::int from pg_constraint where conrelid = 'public.employee_classification_changes'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ~ '\mdirection\M'), 1, 'exactly one CHECK mentions direction');
select ok((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.employee_classification_changes'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ~ '\mdirection\M') ~ 'lateral', 'it allows lateral');
select throws_ok($$ insert into public.employee_classification_changes (employee_id, from_type, to_type, direction)
                    values (pg_temp.e(5), 'guard', 'sa', 'sideways') $$, '23514', null, 'an unknown direction is still refused');

-- ===== 4. guard -> sa with a slot (and the accounts) ===========================================================================
-- emp 1 owns leftover slot at D3 (F1) and its three aliases/primary are linked; a1 primary, a2 alias (own), a3 alias (shared with emp 2),
-- a4 not linked, a5 deactivated alias, plus an id that has no profile
select pg_temp.slot(1, 3, 'Supervisor');
insert into t_r select 'g2sa', pg_temp.rc(1, 'guard', 'sa',
  array[pg_temp.acc('a1'), pg_temp.acc('a2'), pg_temp.acc('a3'), pg_temp.acc('a4'), pg_temp.acc('a5')], 2, 'Supervisor');
select is((select r->>'from_type' from t_r where k = 'g2sa'), 'guard', 'reply: from_type');
select is((select r->>'to_type'   from t_r where k = 'g2sa'), 'sa',    'reply: to_type');
select is((select r->>'direction' from t_r where k = 'g2sa'), 'promote', 'reply: direction promote');
select is(pg_temp.etype(1), 'sa', 'employee_type is sa');
select is(pg_temp.epos(1), 'Security Assistant', 'position is Security Assistant');
select is((select count(*)::int from public.supervisor_profiles where employee_id = pg_temp.e(1)), 1, 'a supervisor_profiles row exists');
select is((select r->'slot_added'->>'position' from t_r where k = 'g2sa'), 'Security Assistant', 'the slot title is forced to Security Assistant (caller sent Supervisor)');
select is((select position from public.detachment_supervisors where employee_id = pg_temp.e(1) and detachment_id = pg_temp.d(2)), 'Security Assistant',
          'the slot row carries the forced title');
-- D2 was held by supervisor emp 4: untouched (additive slot, no roster replacement)
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(2)), 2, 'D2 roster: the existing supervisor is still there beside the new SA');
select is(pg_temp.nslots(1), 1, 'F1: the leftover slot at D3 was removed; only the new slot remains');
select is((select r->'slots_removed'->0->>'detachment_id' from t_r where k = 'g2sa'), pg_temp.d(3)::text, 'reply lists the removed slot');
select is(pg_temp.nmirror(1), 1, 'the SA mirror (sa_store_assignments) follows the new slot (D2 has one store)');
select is((select direction || ':' || from_type || '>' || to_type || ':' || coalesce(detachment_id::text, '-') || ':' || changed_by::text
             from public.employee_classification_changes where employee_id = pg_temp.e(1)),
          'promote:guard>sa:' || pg_temp.d(2)::text || ':' || pg_temp.acc('c1')::text, 'one history row: promote, detachment, changed_by');
select is(pg_temp.roles('a1'), array['guard','supervisor','sa'], 'primary login: guard-only -> guard, supervisor, sa');
select is(pg_temp.roles('a2'), array['guard','supervisor','sa','department_manager','admin'], 'alias login: operational set first, RBAC roles kept after it');

-- ===== 11a. eligibility (F4), same call =========================================================================================
select is((select jsonb_agg(x->>'account_id' order by x->>'account_id') from t_r, jsonb_array_elements(r->'roles') x where k = 'g2sa'),
          to_jsonb(array[pg_temp.acc('a1')::text, pg_temp.acc('a2')::text]), 'only the primary and the own-only alias were processed');
select is((select x->>'reason' from t_r, jsonb_array_elements(r->'skipped_accounts') x where k = 'g2sa' and x->>'account_id' = pg_temp.acc('a3')::text),
          'linked_to_other_employee', 'an alias that also belongs to another employee is skipped');
select is((select x->>'reason' from t_r, jsonb_array_elements(r->'skipped_accounts') x where k = 'g2sa' and x->>'account_id' = pg_temp.acc('a4')::text),
          'not_linked_to_employee', 'an unlinked account id is ignored and reported');
select is((select x->>'reason' from t_r, jsonb_array_elements(r->'skipped_accounts') x where k = 'g2sa' and x->>'account_id' = pg_temp.acc('a5')::text),
          'account_deactivated', 'a deactivated alias is skipped and reported');
select is(pg_temp.roles('a3'), array['guard'], 'the shared alias keeps its roles');
select is(pg_temp.roles('a4'), array['guard'], 'the unlinked account keeps its roles');
select is(pg_temp.roles('a5'), array['guard'], 'the deactivated account keeps its roles (nothing granted)');
select is((select x->'before' from t_r, jsonb_array_elements(r->'roles') x where k = 'g2sa' and x->>'account_id' = pg_temp.acc('a1')::text),
          '["guard"]'::jsonb, 'reply carries the before roles');

-- an alias id with no profile row at all (the trigger would refuse this seed, so it is off for the one seed statement; ALTER TABLE needs the
-- deferred store-group triggers flushed first, and they go back to deferred afterwards)
set constraints all immediate;
alter table public.employees disable trigger trg_employees_one_holder_per_account;
update public.employees set linked_user_ids = linked_user_ids || 'a5a5a5a5-0000-4000-8000-0000000000e9'::uuid where id = pg_temp.e(5);
set constraints all immediate;
alter table public.employees enable trigger trg_employees_one_holder_per_account;
set constraints all deferred;
insert into t_r select 'noprof', pg_temp.rc(5, 'guard', 'supervisor', array['a5a5a5a5-0000-4000-8000-0000000000e9']::uuid[], null, 'Supervisor');
select is((select r->'skipped_accounts'->0->>'reason' from t_r where k = 'noprof'), 'no_profile', 'an eligible id without a profile row is reported no_profile');

-- ===== 4b. sa -> guard (demote) ================================================================================================
insert into t_r select 'sa2g', pg_temp.rc(3, 'sa', 'guard');
select is(pg_temp.etype(3), 'guard', 'sa -> guard: type');
select is(pg_temp.epos(3), 'Security Guard', 'sa -> guard: position');
select is(pg_temp.nslots(3), 0, 'sa -> guard: slots removed first');
select is(pg_temp.nmirror(3), 0, 'sa -> guard: the SA mirror is un-mirrored by the slot delete');
select is((select direction from public.employee_classification_changes where employee_id = pg_temp.e(3)), 'demote', 'sa -> guard: history demote');
select is((select r->'slots_removed'->0->>'position' from t_r where k = 'sa2g'), 'Security Assistant', 'sa -> guard: reply lists the removed slot');
-- D1 still has its commander
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(1)), 1, 'D1: only the commander is left, untouched');

-- ===== 4c. lateral: sa -> supervisor, supervisor -> sa ==========================================================================
select pg_temp.slot(9, 1, 'Security Assistant');
select is(pg_temp.nmirror(9), 1, 'setup: emp 9 is mirrored as D1''s SA');
insert into t_r select 'sa2sup', pg_temp.rc(9, 'sa', 'supervisor', '{}', 2, 'Supervisor Reliever');
select is(pg_temp.etype(9), 'supervisor', 'sa -> supervisor: type');
select is(pg_temp.epos(9), 'Supervisor Reliever', 'sa -> supervisor: position is the chosen title');
select is((select direction from public.employee_classification_changes where employee_id = pg_temp.e(9)), 'lateral', 'sa -> supervisor: history lateral');
select is((select position from public.detachment_supervisors where employee_id = pg_temp.e(9)), 'Supervisor Reliever', 'sa -> supervisor: the one slot carries the title, the SA slot at D1 is gone');
select is(pg_temp.nmirror(9), 0, 'sa -> supervisor: un-mirrored');
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(2)), 3, 'sa -> supervisor: D2 roster = emp 4, emp 1, emp 9');

insert into t_r select 'sup2sa', pg_temp.rc(4, 'supervisor', 'sa', '{}', 1);
select is(pg_temp.etype(4), 'sa', 'supervisor -> sa: type');
select is(pg_temp.epos(4), 'Security Assistant', 'supervisor -> sa: position');
select is((select direction from public.employee_classification_changes where employee_id = pg_temp.e(4)), 'lateral', 'supervisor -> sa: history lateral');
select is(pg_temp.nslots(4), 1, 'supervisor -> sa: the old D2 slot was removed, the new D1 slot added');
select is(pg_temp.nmirror(4), 1, 'supervisor -> sa: mirrored at D1');
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(1)), 2, 'D1 roster = commander + the new SA');
select is((select count(*)::int from public.supervisor_profiles where employee_id = pg_temp.e(4)), 1, 'supervisor -> sa: supervisor_profiles row exists');

-- ===== 11b. login roles through the whole cycle on emp 2 (primary b1; a3 is shared with emp 1) =====================================
-- checkbox off: no account ids -> roles untouched
insert into t_r select 'r1', pg_temp.rc(2, 'guard', 'supervisor', '{}', null, 'Supervisor');
select is(pg_temp.roles('b1'), array['guard'], 'no account ids: login roles are untouched');
insert into t_r select 'r2', pg_temp.rc(2, 'supervisor', 'sa', array[pg_temp.acc('b1'), pg_temp.acc('a3')]);
select is(pg_temp.roles('b1'), array['guard','supervisor','sa'], 'supervisor -> sa: + sa');
select is((select r->'skipped_accounts'->0->>'reason' from t_r where k = 'r2'), 'linked_to_other_employee', 'a3 (also emp 1''s alias) is skipped for emp 2 as well');
insert into t_r select 'r3', pg_temp.rc(2, 'sa', 'supervisor', array[pg_temp.acc('b1')], null, 'Supervisor');
select is(pg_temp.roles('b1'), array['guard','supervisor'], 'sa -> supervisor: - sa');
insert into t_r select 'r4', pg_temp.rc(2, 'supervisor', 'guard', array[pg_temp.acc('b1')]);
select is(pg_temp.roles('b1'), array['guard'], 'supervisor -> guard: guard only');
-- an account that carries ONLY the sa role: demoting still leaves it a guard (the operational set is never empty)
update public.profiles set roles = array['sa'] where id = pg_temp.acc('b1');
update public.employees set employee_type = 'sa' where id = pg_temp.e(2);
insert into t_r select 'r5', pg_temp.rc(2, 'sa', 'guard', array[pg_temp.acc('b1')]);
select is(pg_temp.roles('b1'), array['guard'], 'sa-only account: demote leaves guard');
-- RBAC roles survive (a2 holds department_manager + admin)
select is(pg_temp.roles('a2'), array['guard','supervisor','sa','department_manager','admin'], 'RBAC roles are still there after the earlier promotion');
select is((select count(*)::int from public.employee_classification_changes where employee_id = pg_temp.e(2)), 5, 'emp 2: one history row per call');

-- ===== 6. slot title rules (F2) =================================================================================================
select pg_temp.mk(11, 'guard');
select throws_like($$ select pg_temp.rc(11, 'guard', 'supervisor', '{}', 3, 'Security Assistant') $$, 'reclassify_slot_title_invalid%', 'a supervisor cannot take the Security Assistant title');
select throws_like($$ select pg_temp.rc(11, 'guard', 'supervisor', '{}', null, 'Security Assistant') $$, 'reclassify_slot_title_invalid%', '... with or without a slot');
select throws_like($$ select pg_temp.rc(11, 'guard', 'supervisor', '{}', 3, null) $$, 'reclassify_slot_title_required%', 'a supervisor slot needs a title');
select throws_like($$ select pg_temp.rc(11, 'guard', 'supervisor', '{}', 3, 'Safety Marshal') $$, 'reclassify_slot_title_invalid%', 'a guard-level title is not a chain-of-command title');
select throws_like($$ select pg_temp.rc(11, 'guard', 'supervisor', '{}', 3, '   ') $$, 'reclassify_slot_title_required%', 'a blank title counts as none');
select pg_temp.mk(15, 'sa');
select throws_like($$ select public.reclassify_employee(pg_temp.e(15), 'sa', 'guard', 'x', null, '{}', pg_temp.d(3), null, null) $$, 'reclassify_slot_not_allowed%', 'a guard target cannot take a slot');
select is(pg_temp.etype(11) || pg_temp.nhist(11)::text, 'guard0', 'all of the refusals wrote nothing');
select pg_temp.mk(12, 'guard');
insert into t_r select 'dc', pg_temp.rc(12, 'guard', 'supervisor', '{}', 3, 'Detachment Commander');
select is(pg_temp.epos(12), 'Detachment Commander', 'a supervisor with a slot: the position is the chosen title');
select is((select position from public.detachment_supervisors where employee_id = pg_temp.e(12)), 'Detachment Commander', '... and so is the slot');
select is((select position from public.employee_classification_changes where employee_id = pg_temp.e(12)), 'Detachment Commander', '... and the history row');
select is(pg_temp.epos(5), 'Supervisor', 'a supervisor without a title: Supervisor');
select is(pg_temp.epos(8), 'Supervisor', 'the service_role call (title Supervisor, no slot): Supervisor');

-- ===== 7. stale / unsupported / not found =======================================================================================
select throws_like($$ select pg_temp.rc(5, 'guard', 'sa') $$, 'reclassify_stale%', 'a stale expected type is refused');
select is(pg_temp.etype(5) || pg_temp.nhist(5)::text, 'supervisor1', 'stale: nothing was written (type and history count unchanged)');
select pg_temp.mk(13, 'office', 'on_duty', 'Administrator');
select throws_like($$ select pg_temp.rc(13, 'office', 'sa') $$, 'reclassify_unsupported%', 'office cannot be reclassified');
select throws_like($$ select pg_temp.rc(11, 'guard', 'office') $$, 'reclassify_unsupported%', 'nobody becomes office here');
select throws_ok($$ select pg_temp.rc(11, 'guard', 'guard') $$, '22023', null, 'same type is refused (22023)');
select throws_ok($$ select public.reclassify_employee(pg_temp.e(11), null, 'sa') $$, '22023', null, 'a missing expected type is refused (22023)');
select throws_like($$ select public.reclassify_employee('f5f5f5f5-0000-4000-8000-0000000fffff', 'guard', 'sa') $$, 'reclassify_not_found%', 'an unknown employee is refused');

-- ===== 8. F7: terminal status and terminated detachment =========================================================================
select throws_like($$ select pg_temp.rc(6, 'guard', 'supervisor', '{}', null, 'Supervisor') $$, 'reclassify_terminal_status%', 'a resigned guard cannot be promoted');
select throws_like($$ select pg_temp.rc(6, 'guard', 'sa', '{}', 1) $$, 'reclassify_terminal_status%', '... nor given a slot');
select is(pg_temp.etype(6) || pg_temp.nhist(6)::text || pg_temp.nslots(6)::text, 'guard00', 'nothing written for the resigned guard');
select throws_like($$ select pg_temp.rc(7, 'sa', 'supervisor', '{}', null, 'Supervisor') $$, 'reclassify_terminal_status%', 'a resigned SA cannot move laterally');
select is(pg_temp.nslots(7), 1, '... and the refusal left its slot alone');
insert into t_r select 'term_demote', pg_temp.rc(7, 'sa', 'guard', array[pg_temp.acc('a4')]);
select is(pg_temp.etype(7) || pg_temp.nslots(7)::text, 'guard0', 'a demote of a separated employee is still allowed and clears the slot');
select is((select r->'skipped_accounts'->0->>'reason' from t_r where k = 'term_demote'), 'not_linked_to_employee', '... and an unlinked account id is still not touched');
select pg_temp.mk(14, 'guard');
select throws_like($$ select pg_temp.rc(14, 'guard', 'sa', '{}', 4) $$, 'reclassify_detachment_terminated%', 'a terminated store takes no slot');
select is(pg_temp.etype(14) || pg_temp.nhist(14)::text, 'guard0', '... and nothing else was written');
select throws_like($$ select public.reclassify_employee(pg_temp.e(14), 'guard', 'sa', 'x', null, '{}', 'd5d5d5d5-0000-4000-8000-0000000fffff', null, null) $$,
                   'reclassify_detachment_not_found%', 'an unknown slot detachment is refused cleanly');
select throws_like($$ select public.reclassify_employee(pg_temp.e(14), 'guard', 'supervisor', 'x', null, '{}', null, 'Supervisor', 'd5d5d5d5-0000-4000-8000-0000000fffff') $$,
                   'reclassify_detachment_not_found%', 'an unknown context detachment is refused cleanly');
insert into t_r select 'ctx', pg_temp.rc(14, 'guard', 'supervisor', '{}', null, 'Supervisor', 'x', 4);
select is((select detachment_id from public.employee_classification_changes where employee_id = pg_temp.e(14)), pg_temp.d(4), 'the context detachment is recorded when no slot is added');

-- ===== 9. SA conflicts ==============================================================================================================
-- D1 holds emp 4 (sa) and the commander
select pg_temp.mk(16, 'guard');
select pg_temp.slot(16, 3, 'Supervisor');   -- a leftover slot that the failed call must NOT lose
select throws_like($$ select pg_temp.rc(16, 'guard', 'sa', '{}', 1) $$, 'reclassify_sa_conflict%', 'a second SA at a store is a clean conflict');
select is(pg_temp.etype(16) || pg_temp.nslots(16)::text || pg_temp.nhist(16)::text, 'guard10', 'conflict: the type, the history and the leftover slot are all as before (whole call rolled back)');
select is((select count(*)::int from public.detachment_supervisors where detachment_id = pg_temp.d(1)), 2, 'conflict: D1''s roster is untouched');
-- the same refusal with the guard's own login selected: a promotion from a site's list must not leave the roles changed
insert into auth.users (id, email, aud, role) values (pg_temp.acc('a6'), 'pgtap-rc-a6@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.acc('a6');
select pg_temp.mk(22, 'guard', 'on_duty', 'Security Guard', pg_temp.acc('a6'));
select throws_like($$ select pg_temp.rc(22, 'guard', 'sa', array[pg_temp.acc('a6')], 1) $$, 'reclassify_sa_conflict%', 'a second SA with a login selected is refused too');
select is(pg_temp.etype(22) || pg_temp.roles('a6')::text, 'guard{guard}', 'conflict: still a guard, login roles unchanged');
-- a legacy holder: supervisor-typed, but sitting in the Security Assistant slot
select pg_temp.mk(17, 'supervisor', 'on_duty', 'Supervisor');
select pg_temp.slot(17, 6, 'Security Assistant');
select pg_temp.mk(18, 'guard');
select throws_like($$ select pg_temp.rc(18, 'guard', 'sa', '{}', 6) $$, 'reclassify_sa_conflict%', 'a non-sa holder of the Security Assistant slot counts as the SA');
delete from public.detachment_supervisors where employee_id = pg_temp.e(17);
insert into t_r select 'sa_ok', pg_temp.rc(18, 'guard', 'sa', '{}', 6);
select is(pg_temp.etype(18), 'sa', 'once the slot is free the same call succeeds');

-- ===== 10. exactly one row, and rollback when the history insert fails ==========================================================
select pg_temp.mk(19, 'guard', 'on_duty', 'Security Guard', pg_temp.acc('a4'));
select pg_temp.slot(19, 3, 'Supervisor');
create function public.rc_t_skip_update() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger rc_t_skip_update before update of employee_type on public.employees for each row
  when (new.id = 'f5f5f5f5-0000-4000-8000-000000000019'::uuid) execute function public.rc_t_skip_update();
select throws_like($$ select pg_temp.rc(19, 'guard', 'supervisor', array[pg_temp.acc('a4')], null, 'Supervisor') $$, 'reclassify_update_failed%',
                   'a swallowed UPDATE (zero rows) is not reported as success');
select is(pg_temp.etype(19) || pg_temp.nslots(19)::text || pg_temp.nhist(19)::text, 'guard10', 'zero-row UPDATE: the leftover slot delete was rolled back with it');
select is(pg_temp.roles('a4'), array['guard'], 'zero-row UPDATE: login roles untouched');
drop trigger rc_t_skip_update on public.employees;

create function public.rc_t_fail_history() returns trigger language plpgsql as $f$ begin raise exception 'rc test: history boom' using errcode = 'P0001'; end $f$;
create trigger rc_t_fail_history before insert on public.employee_classification_changes for each row execute function public.rc_t_fail_history();
select throws_ok($$ select pg_temp.rc(19, 'guard', 'sa', array[pg_temp.acc('a4')], 3) $$, 'P0001', 'rc test: history boom', 'a failing history insert fails the call');
select is(pg_temp.etype(19), 'guard', 'history failure: the type change is rolled back');
select is(pg_temp.epos(19), 'Security Guard', 'history failure: the position is rolled back');
select is(pg_temp.nslots(19), 1, 'history failure: the leftover slot is back and no new slot exists');
select is((select count(*)::int from public.supervisor_profiles where employee_id = pg_temp.e(19)), 0, 'history failure: no supervisor_profiles row');
select is(pg_temp.roles('a4'), array['guard'], 'history failure: login roles untouched');
drop trigger rc_t_fail_history on public.employee_classification_changes;

-- ===== 12. store groups enabled =====================================================================================================
-- before any gapless client exists the RPC takes no advisory lock (same condition as store_groups_lock_first)
select is((select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and objid::bigint = (hashtext('store_group_renumber')::bigint & 4294967295)),
          0, 'no gapless client: the transaction holds no store-group advisory lock so far');
update public.clients set gapless_store_groups = true where id = 'c5c5c5c5-0000-4000-8000-000000000002';
select pg_temp.mk(21, 'guard');
select lives_ok($$ insert into t_r select 'gapless', pg_temp.rc(21, 'guard', 'sa', '{}', 5) $$, 'a promotion with a slot succeeds when store groups are enabled');
select is((select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and objid::bigint = (hashtext('store_group_renumber')::bigint & 4294967295)),
          1, 'with a gapless client the RPC holds the store-group advisory lock');
select lives_ok($$ set constraints all immediate $$, 'the deferred store-group flush passes after the reclassify');
select is(pg_temp.etype(21) || pg_temp.nslots(21)::text, 'sa1', 'and the change stands');

select * from finish();
rollback;

