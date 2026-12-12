-- Proof for 20261113100000_reclassify_employee_audit_in_txn.sql, run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Under test: the 10-argument public.reclassify_employee(..., p_audit jsonb): a thin wrapper over the 9-argument core
-- (20261112100000, proved by reclassify_employee_atomic.test.sql) that writes the employee.reclassify / user.role.grant /
-- user.role.revoke audit rows in the SAME transaction as the change. The cross-session race proof is
-- scripts/sql-arms/20261113100000-reclassify-audit-in-txn.mjs.
--
--   1. shape: exactly 2 overloads, no defaults on the 10-arg, SECURITY INVOKER, search_path, grants
--   2. success under service_role: exact metadata, exact actor columns, created_at strictly increasing in the stated order,
--      added/removed ordering, grant+revoke on one account, a NULL profiles.roles account, app_skipped projected and merged first
--   3. a missing / JSON-null app_skipped_accounts is []
--   4. refusals: every bad p_audit (and a NULL p_changed_by) is refused with the constant message and NOTHING changed
--   5. a refused change (stale, SA conflict) writes no audit row; an actor_role outside the audit_log CHECK rolls everything back
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(63);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a6a6a6a6-0000-4000-8000-0000000000a1', 'pgtap-ra-a1@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 1
  ('a6a6a6a6-0000-4000-8000-0000000000a2', 'pgtap-ra-a2@pgtap.invalid', 'authenticated', 'authenticated'),   -- alias of emp 1
  ('a6a6a6a6-0000-4000-8000-0000000000a3', 'pgtap-ra-a3@pgtap.invalid', 'authenticated', 'authenticated'),   -- alias of emp 1, roles NULL
  ('a6a6a6a6-0000-4000-8000-0000000000a4', 'pgtap-ra-a4@pgtap.invalid', 'authenticated', 'authenticated'),   -- linked to nobody
  ('a6a6a6a6-0000-4000-8000-0000000000b2', 'pgtap-ra-b2@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 2
  ('a6a6a6a6-0000-4000-8000-0000000000b5', 'pgtap-ra-b5@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 5
  ('a6a6a6a6-0000-4000-8000-0000000000b6', 'pgtap-ra-b6@pgtap.invalid', 'authenticated', 'authenticated'),   -- primary login of emp 6
  ('a6a6a6a6-0000-4000-8000-0000000000c1', 'pgtap-ra-c1@pgtap.invalid', 'authenticated', 'authenticated');   -- the acting admin (changed_by)
-- profiles.roles is NOT NULL here; the core still coalesces it, so the test drops the constraint (rolled back with everything
-- else) to prove a NULL-roles account gets its grant row.
alter table public.profiles alter column roles drop not null;
update public.profiles set roles = array['guard'],                                       status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard', 'admin'],                              status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a2';
update public.profiles set roles = null,                                                 status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['guard'],                                       status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['sa', 'supervisor', 'admin'],                    status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000b2';
update public.profiles set roles = array['guard'],                                       status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000b5';
update public.profiles set roles = array['guard'],                                       status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000b6';

insert into public.clients (id, name, gapless_store_groups) values ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP RA Client', false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d6d6d6d6-0000-4000-8000-000000000001', 'pgTAP RA D1', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'operational', null),
  ('d6d6d6d6-0000-4000-8000-000000000002', 'pgTAP RA D2', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'operational', null),
  ('d6d6d6d6-0000-4000-8000-000000000003', 'pgTAP RA D3', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', 'operational', null);

-- ---- helpers ------------------------------------------------------------------------------------------------------------
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('f6f6f6f6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d6d6d6d6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.acc(c text) returns uuid language sql immutable as $f$ select ('a6a6a6a6-0000-4000-8000-0000000000' || c)::uuid $f$;
create function pg_temp.mk(n int, p_type text, p_pos text default null, p_user uuid default null, p_alias uuid[] default '{}') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, position, user_id, linked_user_ids)
  values (pg_temp.e(n), p_type, 'on_duty', 'PGT-RA-' || n, p_pos, p_user, p_alias);
  return pg_temp.e(n);
end $f$;
create function pg_temp.slot(n int, p_det int, p_pos text) returns void language sql as $f$
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(p_det), pg_temp.e(n), p_pos)
$f$;
-- a complete, valid p_audit; the tests override single keys
create function pg_temp.aud(p_extra jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('actor_email', 'Admin.PgTap@Pgtap.Invalid', 'actor_role', 'super_admin', 'ip', '203.0.113.7', 'user_agent', 'pgtap-ua/1.0',
                            'login_update_requested', true, 'app_skipped_accounts', '[]'::jsonb) || p_extra
$f$;
-- state signature of one employee: type | slots | history rows | primary account roles | audit rows that name it
create function pg_temp.sig(n int) returns text language sql as $f$
  select (select employee_type from public.employees where id = pg_temp.e(n)) || '|'
      || (select count(*) from public.detachment_supervisors where employee_id = pg_temp.e(n)) || '|'
      || (select count(*) from public.employee_classification_changes where employee_id = pg_temp.e(n)) || '|'
      || coalesce((select p.roles::text from public.profiles p join public.employees e on e.user_id = p.id where e.id = pg_temp.e(n)), '-') || '|'
      || (select count(*) from public.audit_log where action in ('employee.reclassify', 'user.role.grant', 'user.role.revoke')
                                                  and (resource_id = pg_temp.e(n)::text or metadata ->> 'employee_id' = pg_temp.e(n)::text))
$f$;
-- one call of the 10-arg wrapper as the privileged connection; 'SQLSTATE:MESSAGE:DETAIL / signature-after' (the exception block rolls
-- the attempt back exactly as the RPC's own transaction would), or 'ok / signature-after' when it did not raise
create function pg_temp.attempt(p_emp int, p_from text, p_to text, p_det int, p_audit jsonb, p_by uuid default 'a6a6a6a6-0000-4000-8000-0000000000c1')
returns text language plpgsql as $f$
declare v_state text; v_msg text; v_detail text;
begin
  begin
    perform public.reclassify_employee(pg_temp.e(p_emp), p_from, p_to, 'attempt', p_by, array[pg_temp.acc('b5')],
                                       case when p_det is null then null else pg_temp.d(p_det) end,
                                       case when p_to = 'supervisor' then 'Supervisor' end, null, p_audit);
    return 'ok / ' || pg_temp.sig(p_emp);
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text, v_detail = pg_exception_detail;
  end;
  return v_state || ':' || v_msg || ':' || coalesce(v_detail, '') || ' / ' || pg_temp.sig(p_emp);
end $f$;
create temp table t_r(k text primary key, r jsonb);
grant all on t_r to service_role;

-- employees: 1 guard (primary a1; aliases a2, a3), leftover slot at D3     2 sa (primary b2), slot at D3
--            4 sa at D2 (the store's Security Assistant)   5 guard (primary b5), leftover slot at D3   6 guard (primary b6)
--            7, 8, 9 guards (no accounts)
select pg_temp.mk(1, 'guard', 'Security Guard', pg_temp.acc('a1'), array[pg_temp.acc('a2'), pg_temp.acc('a3')]);
select pg_temp.mk(2, 'sa', 'Security Assistant', pg_temp.acc('b2'));
select pg_temp.mk(4, 'sa', 'Security Assistant');
select pg_temp.mk(5, 'guard', 'Security Guard', pg_temp.acc('b5'));
select pg_temp.mk(6, 'guard', 'Security Guard', pg_temp.acc('b6'));
select pg_temp.mk(7, 'guard');
select pg_temp.mk(8, 'guard');
select pg_temp.mk(9, 'guard');
select pg_temp.slot(1, 3, 'Supervisor');
select pg_temp.slot(2, 3, 'Security Assistant');
select pg_temp.slot(4, 2, 'Security Assistant');
select pg_temp.slot(5, 3, 'Supervisor');

-- ===== 1. shape and grants ===================================================================================================
select is((select count(*)::int from pg_proc where proname = 'reclassify_employee' and pronamespace = 'public'::regnamespace), 2,
          'exactly two reclassify_employee overloads exist (the 9-arg core and the 10-arg wrapper)');
select is((select array_agg(pronargs::int order by pronargs) from pg_proc where proname = 'reclassify_employee' and pronamespace = 'public'::regnamespace),
          array[9, 10], 'the overloads take 9 and 10 arguments');
select is((select pg_get_function_identity_arguments(oid) from pg_proc
            where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)'::regprocedure),
          'p_employee_id uuid, p_expected_type text, p_to_type text, p_reason text, p_changed_by uuid, p_update_login_account_ids uuid[], p_detachment_id uuid, p_slot_position text, p_context_detachment_id uuid, p_audit jsonb',
          'the 10-arg parameter names are the contract with the app');
select is((select pronargdefaults::int from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)'::regprocedure),
          0, 'the 10-arg has NO parameter defaults (PostgREST matches it only on the full key set: no PGRST203 in the deploy window)');
select is((select prosecdef from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)'::regprocedure),
          false, 'the 10-arg is SECURITY INVOKER');
select ok((select proconfig from pg_proc where oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)'::regprocedure)
          @> array['search_path=public, pg_temp'], 'the 10-arg search_path is pinned to public, pg_temp');
select is(has_function_privilege('service_role',  'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE'), true,  'service_role may execute the 10-arg');
select is(has_function_privilege('authenticated', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE'), false, 'authenticated may not execute the 10-arg');
select is(has_function_privilege('anon',          'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE'), false, 'anon may not execute the 10-arg');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
            where p.oid = 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)'::regprocedure and a.grantee = 0),
          0, 'no PUBLIC grant is left on the 10-arg');
set local role authenticated;
select throws_ok($$ select public.reclassify_employee(pg_temp.e(7), 'guard', 'sa', null, null, '{}', null, null, null, pg_temp.aud()) $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select public.reclassify_employee(pg_temp.e(7), 'guard', 'sa', null, null, '{}', null, null, null, pg_temp.aud()) $$, '42501', null, 'anon is refused (42501)');
reset role;
select is(pg_temp.sig(7), 'guard|0|0|-|0', 'the refused callers changed nothing');

-- ===== 2. success under service_role: promote emp 1 guard -> sa with a slot, three accounts ===================================
-- a1 [guard] and a2 [guard, admin] and a3 (roles NULL) are processed in account-id order; a4 is not linked (the core skips it);
-- the app-skipped list carries an extra key that must be projected away. The reason is padded to prove the trim.
set local role service_role;
select lives_ok($$ insert into t_r select 'main', public.reclassify_employee(pg_temp.e(1), 'guard', 'sa', '  pgtap reason  ', pg_temp.acc('c1'),
                     array[pg_temp.acc('a1'), pg_temp.acc('a2'), pg_temp.acc('a3'), pg_temp.acc('a4')], pg_temp.d(1), null, null,
                     pg_temp.aud(jsonb_build_object('app_skipped_accounts',
                       jsonb_build_array(jsonb_build_object('account_id', 'a6a6a6a6-0000-4000-8000-0000000000e9', 'reason', 'no_profile', 'extra', 'dropped'))))) $$,
                'service_role executes the 10-arg (its own table grants, the real triggers, an audit_log INSERT grant)');
reset role;
select is(pg_temp.sig(1), 'sa|1|1|{guard,supervisor,sa}|4', 'the change committed with exactly four audit rows naming the employee');
select is((select r->>'to_type' from t_r where k = 'main'), 'sa', 'the core result is returned');
select is((select r - 'roles' - 'skipped_accounts' - 'slots_removed' - 'slot_added' from t_r where k = 'main'),
          jsonb_build_object('from_type', 'guard', 'to_type', 'sa', 'direction', 'promote', 'position', 'Security Assistant'),
          'the returned jsonb is the core''s, unchanged (top-level keys)');
select is((select count(distinct created_at)::int from public.audit_log where action in ('employee.reclassify', 'user.role.grant', 'user.role.revoke')), 4,
          'no two audit rows share a timestamp (clock_timestamp, not the transaction start)');
select is((select array_agg(action || ':' || resource_id order by created_at, id) from public.audit_log
            where action in ('employee.reclassify', 'user.role.grant', 'user.role.revoke')),
          array['employee.reclassify:' || pg_temp.e(1)::text,
                'user.role.grant:' || pg_temp.acc('a1')::text, 'user.role.grant:' || pg_temp.acc('a2')::text, 'user.role.grant:' || pg_temp.acc('a3')::text],
          'rows are ordered by created_at: employee.reclassify first, then one grant per account in account-id order (no revoke here)');
select ok((select bool_and(created_at < next_at) from (select created_at, lead(created_at) over (order by created_at) as next_at
             from public.audit_log where action in ('employee.reclassify', 'user.role.grant', 'user.role.revoke')) s where next_at is not null),
          'created_at is strictly increasing across the rows');
select is((select metadata from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(1)::text),
          jsonb_build_object(
            'from_type', 'guard', 'to_type', 'sa', 'direction', 'promote', 'position', 'Security Assistant',
            'detachment_id', pg_temp.d(1), 'slots_removed', 1, 'slot_added', true, 'reason', 'pgtap reason',
            'login_update_requested', true, 'accounts_updated', 3,
            'skipped_accounts', jsonb_build_array(
              jsonb_build_object('account_id', 'a6a6a6a6-0000-4000-8000-0000000000e9', 'reason', 'no_profile'),
              jsonb_build_object('account_id', pg_temp.acc('a4'), 'reason', 'not_linked_to_employee'))),
          'employee.reclassify metadata: exactly today''s keys; trimmed reason; app-skipped projected to {account_id, reason} and first, the core''s skipped after');
select is((select row(actor_id, actor_email, actor_role, ip, user_agent, resource_type)::text from public.audit_log where action = 'employee.reclassify'),
          row(pg_temp.acc('c1'), 'admin.pgtap@pgtap.invalid', 'super_admin', '203.0.113.7', 'pgtap-ua/1.0', 'employee')::text,
          'employee.reclassify actor columns: actor_id, lower-cased email, role, ip, user agent, resource type');
select is((select count(*)::int from public.audit_log where action <> 'employee.reclassify' and action like 'user.role.%'
            and (actor_id, actor_email, actor_role, ip, user_agent, resource_type)
                is not distinct from (pg_temp.acc('c1'), 'admin.pgtap@pgtap.invalid', 'super_admin', '203.0.113.7', 'pgtap-ua/1.0', 'profile')), 3,
          'the three grant rows carry the same actor columns and resource_type profile');
select is((select metadata from public.audit_log where action = 'user.role.grant' and resource_id = pg_temp.acc('a1')::text),
          jsonb_build_object('added', jsonb_build_array('supervisor', 'sa'), 'before', jsonb_build_array('guard'),
                             'after', jsonb_build_array('guard', 'supervisor', 'sa'), 'source', 'employee_reclassify', 'employee_id', pg_temp.e(1)),
          'grant metadata: added in after''s order, before, after, source, employee_id');
select is((select metadata from public.audit_log where action = 'user.role.grant' and resource_id = pg_temp.acc('a2')::text),
          jsonb_build_object('added', jsonb_build_array('supervisor', 'sa'), 'before', jsonb_build_array('guard', 'admin'),
                             'after', jsonb_build_array('guard', 'supervisor', 'sa', 'admin'), 'source', 'employee_reclassify', 'employee_id', pg_temp.e(1)),
          'grant metadata: an RBAC role (admin) kept after the operational set is not "added"');
select is((select metadata from public.audit_log where action = 'user.role.grant' and resource_id = pg_temp.acc('a3')::text),
          jsonb_build_object('added', jsonb_build_array('guard', 'supervisor', 'sa'), 'before', jsonb_build_array(),
                             'after', jsonb_build_array('guard', 'supervisor', 'sa'), 'source', 'employee_reclassify', 'employee_id', pg_temp.e(1)),
          'an account whose profiles.roles was NULL still gets its grant row (before = [])');
select is((select count(*)::int from public.audit_log where action = 'user.role.revoke'), 0, 'no revoke row when nothing was removed');
select is((select count(*)::int from public.audit_log where resource_id = pg_temp.acc('a4')::text), 0, 'the skipped (unlinked) account has no role audit row');

-- ----- demote emp 2 (sa, primary b2 [sa, supervisor, admin]) -> guard: one grant AND one revoke on the same account ------------
set local role service_role;
select lives_ok($$ insert into t_r select 'demote', public.reclassify_employee(pg_temp.e(2), 'sa', 'guard', null, pg_temp.acc('c1'),
                     array[pg_temp.acc('b2')], null, null, null, pg_temp.aud(jsonb_build_object('actor_role', 'department_manager', 'login_update_requested', false))) $$,
                'service_role demotes emp 2 (a revoke and a grant on one account)');
reset role;
select is((select array_agg(action order by created_at, id) from public.audit_log where metadata ->> 'employee_id' = pg_temp.e(2)::text or resource_id = pg_temp.e(2)::text),
          array['employee.reclassify', 'user.role.grant', 'user.role.revoke'], 'order for one account: employee.reclassify, then grant, then revoke');
select is((select metadata from public.audit_log where action = 'user.role.grant' and resource_id = pg_temp.acc('b2')::text),
          jsonb_build_object('added', jsonb_build_array('guard'), 'before', jsonb_build_array('sa', 'supervisor', 'admin'),
                             'after', jsonb_build_array('guard', 'admin'), 'source', 'employee_reclassify', 'employee_id', pg_temp.e(2)),
          'demote: the grant row (guard added)');
select is((select metadata from public.audit_log where action = 'user.role.revoke' and resource_id = pg_temp.acc('b2')::text),
          jsonb_build_object('removed', jsonb_build_array('sa', 'supervisor'), 'before', jsonb_build_array('sa', 'supervisor', 'admin'),
                             'after', jsonb_build_array('guard', 'admin'), 'source', 'employee_reclassify', 'employee_id', pg_temp.e(2)),
          'demote: the revoke row (removed in before''s order)');
select is((select metadata from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(2)::text),
          jsonb_build_object('from_type', 'sa', 'to_type', 'guard', 'direction', 'demote', 'position', 'Security Guard',
                             'detachment_id', null, 'slots_removed', 1, 'slot_added', false, 'reason', null,
                             'login_update_requested', false, 'accounts_updated', 1, 'skipped_accounts', jsonb_build_array()),
          'demote metadata: JSON null detachment and reason, slot_added false, login_update_requested the boolean from p_audit');
select is((select actor_role from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(2)::text), 'department_manager',
          'a department_manager actor role is accepted (audit_log CHECK)');
select ok((select (select created_at from public.audit_log where action = 'user.role.grant' and resource_id = pg_temp.acc('b2')::text)
               < (select created_at from public.audit_log where action = 'user.role.revoke' and resource_id = pg_temp.acc('b2')::text)),
          'grant is stamped before revoke');

-- ===== 3. a missing or JSON-null app_skipped_accounts is [] ========================================================================
set local role service_role;
select lives_ok($$ insert into t_r select 'noskip', public.reclassify_employee(pg_temp.e(8), 'guard', 'supervisor', null, pg_temp.acc('c1'), '{}', null, 'Supervisor', null,
                     pg_temp.aud() - 'app_skipped_accounts') $$, 'a missing app_skipped_accounts is accepted');
select lives_ok($$ insert into t_r select 'nullskip', public.reclassify_employee(pg_temp.e(9), 'guard', 'supervisor', null, pg_temp.acc('c1'), '{}', null, 'Supervisor', null,
                     pg_temp.aud(jsonb_build_object('app_skipped_accounts', null))) $$, 'a JSON-null app_skipped_accounts is accepted');
reset role;
select is((select metadata -> 'skipped_accounts' from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(8)::text), '[]'::jsonb,
          'missing app_skipped_accounts -> skipped_accounts []');
select is((select metadata -> 'skipped_accounts' from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(9)::text), '[]'::jsonb,
          'JSON-null app_skipped_accounts -> skipped_accounts []');
select is((select row(actor_email, ip, user_agent)::text from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(8)::text),
          row('admin.pgtap@pgtap.invalid', '203.0.113.7', 'pgtap-ua/1.0')::text, 'actor columns come from p_audit');
select is(pg_temp.sig(8), 'supervisor|0|1|-|1', 'no-account employee: change and exactly one audit row');

-- optional keys may be missing: actor_email / ip / user_agent -> NULL columns
set local role service_role;
select lives_ok($$ insert into t_r select 'minimal', public.reclassify_employee(pg_temp.e(7), 'guard', 'supervisor', null, pg_temp.acc('c1'), '{}', null, 'Supervisor', null,
                     jsonb_build_object('actor_role', 'admin', 'login_update_requested', false)) $$, 'only actor_role and login_update_requested are required');
reset role;
select is((select row(actor_email, ip, user_agent, actor_role)::text from public.audit_log where action = 'employee.reclassify' and resource_id = pg_temp.e(7)::text),
          row(null, null, null, 'admin')::text, 'missing actor_email / ip / user_agent are NULL');

-- ===== 4. refusals: the constant message, nothing changed ===============================================================================
-- emp 5: guard, primary b5 [guard], leftover slot at D3. Every call below would otherwise change the type, the slot, the history, the roles
-- and the audit log, so the signature after each refusal proves the whole change rolled back.
select is(pg_temp.sig(5), 'guard|1|0|{guard}|0', 'emp 5 before the refusals');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, null),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_audit SQL NULL is refused, nothing changed');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, 'null'::jsonb),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_audit JSON null is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, '{}'::jsonb),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_audit {} is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, '[]'::jsonb),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_audit as an array is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, '"x"'::jsonb),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_audit as a string is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(), null),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'p_changed_by NULL is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('actor_role', 'anonymous'))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'actor_role anonymous is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('actor_role', 'system'))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'actor_role system is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('actor_role', null))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'actor_role JSON null is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud() - 'actor_role'),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'a missing actor_role is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('login_update_requested', 'true'))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'a string login_update_requested is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud() - 'login_update_requested'),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'a missing login_update_requested is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('app_skipped_accounts', '{}'::jsonb))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'a non-array (object) app_skipped_accounts is refused');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('app_skipped_accounts', 'x'))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'a non-array (string) app_skipped_accounts is refused');
-- the message and detail never carry a payload value
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('actor_role', 'anonymous', 'actor_email', 'secret-marker@pgtap.invalid'))),
          'P0001:reclassify_bad_audit: / guard|1|0|{guard}|0', 'the refusal message is constant: no payload value in MESSAGE or DETAIL');

-- ===== 5. a refused change writes no audit row; a CHECK failure rolls everything back =============================================
select is(pg_temp.attempt(5, 'sa', 'guard', null, pg_temp.aud()),
          'P0001:reclassify_stale: the employee changed since it was read: / guard|1|0|{guard}|0', 'a stale expected type is refused by the core: no audit row');
-- emp 6 -> sa at D2, where emp 4 is already the Security Assistant
select is(pg_temp.attempt(6, 'guard', 'sa', 2, pg_temp.aud()),
          'P0001:reclassify_sa_conflict: that store already has a Security Assistant: / guard|0|0|{guard}|0', 'an SA conflict (raised after the slot write) is refused: no audit row, nothing left');
-- an actor_role outside the audit_log CHECK passes validation, the core runs in full, then the INSERT fails: everything rolls back
select ok(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(jsonb_build_object('actor_role', 'not_a_role'))) like '23514:%/ guard|1|0|{guard}|0',
          'an actor_role outside the CHECK set (23514) rolls back the type, slots, history, roles and audit rows');
select is(pg_temp.attempt(5, 'guard', 'supervisor', 1, pg_temp.aud(), 'a6a6a6a6-0000-4000-8000-0000000000c1'),
          'ok / supervisor|1|1|{guard,supervisor}|2', 'control: the same call with a valid audit commits (type, one slot, history, roles, 2 audit rows)');

select * from finish();
rollback;
