-- Proof for the atomic admin movement filing (#1623, PR 4, migration 20261108120000_gm_file_movement.sql), executed as the REAL
-- session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test: public.gm_file_movement(jsonb), SECURITY INVOKER. One call = one transaction: lock the guard's employees row, compare
-- the status the app read (`expected_status`), duplicate check, INSERT the movement, flip employees.status. Every statement runs as
-- the signed-in caller, so the same RLS that judged the old two-request path judges these.
--
--   1. shape and grants (INVOKER, both SET clauses in proconfig, authenticated-only EXECUTE, service_role explicitly revoked)
--   2. allow: an admin files; prior_* come from the locked row; the status audit and the movement INSERT audit share one clock
--   3. derivation: the status is derived in SQL; a loop over EVERY movement type the live CHECK allows is compared with
--      _movement_target_status (the service_role-only function the inline CASE mirrors); the refused set is pinned
--   4. deny (42501): supervisor, guard role, inactive admin, no user, service_role, anon
--   5. refused payloads (22023): RPC-owned columns, unknown keys, `employee`, a forged import note, an RBTD
--   6. defaults kept, JSON nulls dropped, fully populated rows, PHT round trips under both session time zones
--   7. duplicate: parked behind a live canonical; system-filed AOs, cancelled and withdrawn rows are NOT duplicates (Q-A); a parity
--      loop over every review_status the live CHECK allows; the end-to-end file / cancel / file schedule
--   8. conflict (nothing written), the interleaving with a simulated import return, the per-caller-kind loop (confirm, batch
--      seq 1 + 4, clear-with-leave) with a CONTROL that the matching expected_status commits
--   9. rollback: a failed status CHECK, a zero-row UPDATE (test-local BEFORE UPDATE trigger), a raising trigger, a missing guard
--  10. triggers + RLS under INVOKER: terminal status with a linked account and episodes, AWOL return / notice, the import-return guard
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create extension if not exists pgtap with schema extensions;
select plan(235);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; the roles / status below are set by hand.
insert into auth.users (id, email, aud, role) values
  ('a4a4a4a4-0000-4000-8000-0000000000a1', 'pgtap-gmf-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a4a4a4a4-0000-4000-8000-0000000000a2', 'pgtap-gmf-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a4a4a4a4-0000-4000-8000-0000000000b1', 'pgtap-gmf-guard@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a4a4a4a4-0000-4000-8000-0000000000b2', 'pgtap-gmf-linked@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a4a4a4a4-0000-4000-8000-0000000000c1', 'pgtap-gmf-super@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active'   where id = 'a4a4a4a4-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'a4a4a4a4-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'],      status = 'active'   where id in ('a4a4a4a4-0000-4000-8000-0000000000b1', 'a4a4a4a4-0000-4000-8000-0000000000b2');
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'a4a4a4a4-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('c4c4c4c4-0000-4000-8000-000000000001', 'pgTAP GMF Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d4d4d4d4-0000-4000-8000-000000000001', 'pgTAP GMF D1', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01'),
  ('d4d4d4d4-0000-4000-8000-000000000002', 'pgTAP GMF D2', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01'),
  ('d4d4d4d4-0000-4000-8000-000000000003', 'pgTAP GMF D3', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01');

-- replies of the RPC calls below, keyed by a label; the session roles write here
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;

-- ---- helpers (pg_temp; callable by the session roles because they are INVOKER functions) ----------------------------------
create function pg_temp.g(n int)   returns uuid language sql immutable as $f$ select ('e4e4e4e4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;  -- a guard
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('f4f4f4f4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;  -- a fixture movement
-- one guard at D1 (or p_det) in p_status; run as the privileged connection
create function pg_temp.mk(n int, p_status text default 'on_duty', p_det uuid default 'd4d4d4d4-0000-4000-8000-000000000001') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, p_det);
  return pg_temp.g(n);
end $f$;
-- the `row` of a payload: the four required keys for guard n, plus p_extra
create function pg_temp.mrow(n int, p_type text, p_det uuid default 'd4d4d4d4-0000-4000-8000-000000000001',
                             p_eff date default '2026-11-01', p_extra jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', p_type, 'detachment_id', p_det, 'effective_date', p_eff) || p_extra
$f$;
-- the RPC with the payload shape the app sends: {row, expected_status[, dup_notes]}
create function pg_temp.fm(p_row jsonb, p_expected text) returns jsonb language sql as $f$
  select public.gm_file_movement(jsonb_build_object('row', p_row, 'expected_status', p_expected))
$f$;
create function pg_temp.fmd(p_row jsonb, p_expected text, p_dup text) returns jsonb language sql as $f$
  select public.gm_file_movement(jsonb_build_object('row', p_row, 'expected_status', p_expected, 'dup_notes', p_dup))
$f$;
-- the raw RPC call with an arbitrary payload, for the refusal cases
create function pg_temp.raw(p jsonb) returns jsonb language sql as $f$ select public.gm_file_movement(p) $f$;
-- the claims of the signed-in admin (the sub is what auth.uid() reads)
create function pg_temp.as_admin() returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000a1","role":"authenticated"}', true)
$f$;
-- The roster import's two writes for guard n, as the no-claims role: the status flip to on_duty (audit changed_by NULL; the AWOL
-- off-ramp fires) and, when p_file_return, the system actor's acknowledged return linked to that flip through
-- eaglewatch.return_audit_id (fixtures of deployment_stats_import_returns.test.sql). Restores the caller's claims.
create function pg_temp.import_return(n int, p_prior text, p_eff date, p_file_return boolean default true) returns void language plpgsql as $f$
declare
  v_claims text := current_setting('request.jwt.claims', true);
  v_audit  bigint;
begin
  perform set_config('request.jwt.claims', '', true);
  update public.employees set status = 'on_duty' where id = pg_temp.g(n);
  if p_file_return then
    select max(a.id) into v_audit from public.employees_status_audit a where a.employee_id = pg_temp.g(n) and a.new_status = 'on_duty';
    perform set_config('eaglewatch.return_audit_id', v_audit::text, true);
    insert into public.guard_movement_reports
      (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at,
       applied_to_status, prior_status, notes)
    values (pg_temp.mid(n), pg_temp.g(n), 'd4d4d4d4-0000-4000-8000-000000000001', 'assignment_order', p_eff, 'acknowledged',
            '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', now(), true, p_prior,
            'Auto-filed by roster reseed — pgTAP import return');
    perform set_config('eaglewatch.return_audit_id', '', true);
  end if;
  perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
end $f$;

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'gm_file_movement', array['jsonb'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = 'public.gm_file_movement(jsonb)'::regprocedure), true,
          'it is SECURITY DEFINER behind _gm_require(deployment_edit) (#2900 PR 5)');
select is((select provolatile from pg_proc where oid = 'public.gm_file_movement(jsonb)'::regprocedure), 'v', 'it is VOLATILE');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_file_movement(jsonb)'::regprocedure),
          'proconfig pins search_path = public, pg_temp (h33)');
select ok((select 'lock_timeout=5s' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_file_movement(jsonb)'::regprocedure),
          'proconfig carries lock_timeout = 5s (a bounded lock wait, shorter than the 8 s PostgREST statement timeout)');
select is(has_function_privilege('anon', 'public.gm_file_movement(jsonb)', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.gm_file_movement(jsonb)', 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', 'public.gm_file_movement(jsonb)', 'EXECUTE'), false, 'service_role cannot execute (revoked explicitly)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.gm_file_movement(jsonb)'::regprocedure and a.grantee = 0),
          0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.gm_file_movement(jsonb)'::regprocedure),
          array['authenticated', 'postgres'], 'the ACL is exactly the owner and authenticated');
select is((select count(*)::int from pg_proc where proname = 'gm_file_movement' and pronamespace = 'public'::regnamespace), 1,
          'exactly one gm_file_movement overload exists');

-- ===== 2. allow: an admin files ============================================================================================
select pg_temp.mk(1, 'on_duty');                                  -- sick leave, on duty at D1
select pg_temp.mk(2, 'reserve');                                  -- assignment order moves him to D2
select pg_temp.mk(3, 'on_duty');                                  -- borrowed to D3
select pg_temp.mk(4, 'on_duty');                                  -- borrowed without a borrowed_to detachment

set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('sl', pg_temp.fm(pg_temp.mrow(1, 'on_sick_leave', 'd4d4d4d4-0000-4000-8000-000000000001', '2026-11-01',
                                                      '{"expected_return":"2026-11-04","notes":"pgTAP sick leave"}'), 'on_duty'));
insert into t_r values ('ao', pg_temp.fm(pg_temp.mrow(2, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-01'), 'reserve'));
insert into t_r values ('bor', pg_temp.fm(pg_temp.mrow(3, 'on_duty_borrowed', 'd4d4d4d4-0000-4000-8000-000000000001', '2026-11-01',
                                                       '{"borrowed_to_detachment_id":"d4d4d4d4-0000-4000-8000-000000000003"}'), 'on_duty'));
insert into t_r values ('bor0', pg_temp.fm(pg_temp.mrow(4, 'on_duty_borrowed', 'd4d4d4d4-0000-4000-8000-000000000001', '2026-11-01'), 'on_duty'));
reset role;

select is((select reply->>'status' from t_r where k = 'sl'), 'committed', 'admin: sick leave committed');
select is((select (reply->>'applied')::boolean from t_r where k = 'sl'), true, 'admin: applied');
select is((select reply->'duplicate_of' from t_r where k = 'sl'), 'null'::jsonb, 'admin: not a duplicate (duplicate_of is JSON null)');
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.prior_status, m.prior_detachment_id::text, m.submitted_by::text, m.reviewer_id::text,
            m.reviewed_at = now(), m.created_at = now(), (m.id::text = (select reply->>'id' from t_r where k = 'sl')), m.duplicate_of is null
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(1) $$,
  $$ values ('acknowledged'::text, true, 'on_duty'::text, 'd4d4d4d4-0000-4000-8000-000000000001'::text,
             'a4a4a4a4-0000-4000-8000-0000000000a1'::text, 'a4a4a4a4-0000-4000-8000-0000000000a1'::text, true, true, true, true) $$,
  'admin: acknowledged + applied, prior_* from the locked row, filer = reviewer = the admin, reviewed_at and created_at = the DB clock');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = pg_temp.g(1) $$,
  $$ values ('on_sick_leave'::text, 'd4d4d4d4-0000-4000-8000-000000000001'::text) $$,
  'admin: the guard is on_sick_leave, the detachment is kept');
select results_eq(
  $$ select a.old_status, a.new_status, a.changed_by::text from public.employees_status_audit a where a.employee_id = pg_temp.g(1) $$,
  $$ values ('on_duty'::text, 'on_sick_leave'::text, 'a4a4a4a4-0000-4000-8000-0000000000a1'::text) $$,
  'admin: the status audit row names the admin');
select is(
  (select ma.changed_at from public.guard_movement_audit ma where ma.movement_id = (select reply->>'id' from t_r where k = 'sl')::uuid and ma.op = 'insert'),
  (select a.changed_at from public.employees_status_audit a where a.employee_id = pg_temp.g(1)),
  'admin: the movement INSERT audit entry and the status audit row carry the same moment (one transaction clock)');
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.prior_status, m.prior_detachment_id::text
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(2) $$,
  $$ values ('deployed'::text, true, 'reserve'::text, 'd4d4d4d4-0000-4000-8000-000000000001'::text) $$,
  'assignment_order: deployed + applied, prior snapshot = reserve at D1');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = pg_temp.g(2) $$,
  $$ values ('on_duty'::text, 'd4d4d4d4-0000-4000-8000-000000000002'::text) $$,
  'assignment_order: on_duty and moved to the order''s detachment (D2)');
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.prior_status from public.guard_movement_reports m where m.guard_id = pg_temp.g(3) $$,
  $$ values ('borrowed'::text, true, 'on_duty'::text) $$,
  'on_duty_borrowed: review_status borrowed, applied');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = pg_temp.g(3) $$,
  $$ values ('borrowed'::text, 'd4d4d4d4-0000-4000-8000-000000000003'::text) $$,
  'on_duty_borrowed: borrowed and moved to the borrowed_to detachment (D3)');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = pg_temp.g(4) $$,
  $$ values ('borrowed'::text, 'd4d4d4d4-0000-4000-8000-000000000001'::text) $$,
  'on_duty_borrowed without borrowed_to: status only, the detachment is kept');

-- ===== 3. derivation: the status is derived in SQL, never supplied ======================================================
-- Loop over EVERY movement type the live CHECK allows (read from the catalog, never hard-coded): each gets its own on_duty guard.
create temp table t_mt as
  select (row_number() over (order by t) + 100)::int as n, t as movement_type, null::text as res
    from (select (regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g'))[1] as t
            from pg_constraint c
           where c.conrelid = 'public.guard_movement_reports'::regclass and c.conname = 'guard_movement_reports_movement_type_check') s;
grant all on t_mt to authenticated;
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd4d4d4d4-0000-4000-8000-000000000001' from t_mt;
-- one attempt per type: the reply status, or the SQLSTATE of the refusal (the sub-transaction undoes a refused attempt)
create function pg_temp.try_type(p_n int, p_type text) returns text language plpgsql as $f$
begin
  return pg_temp.fm(pg_temp.mrow(p_n, p_type), 'on_duty')->>'status';
exception when others then
  return sqlstate;
end $f$;

set local role authenticated;
select pg_temp.as_admin();
update t_mt set res = pg_temp.try_type(n, movement_type);
reset role;

select cmp_ok((select count(*)::int from t_mt), '>=', 25, 'the loop covers every movement type of the live CHECK (not vacuous)');
select is((select array_agg(movement_type order by movement_type) from t_mt where res = '22023'), array['request_back_to_duty'],
          'request_back_to_duty applies no status and is refused (22023)');
select is((select coalesce(array_agg(movement_type order by movement_type), '{}'::text[]) from t_mt where res not in ('committed', '22023')),
          '{}'::text[],
          'PIN: no movement type is refused by employees_status_check or anything else (a type that is not a valid status would have filed with a silent statusSyncFailed before)');
select is((select count(*)::int from t_mt where res = 'committed'), (select count(*)::int from t_mt) - 1, 'every other type commits');
select is((select count(*)::int
             from t_mt m join public.employees e on e.id = pg_temp.g(m.n)
            where m.res = 'committed' and e.status is distinct from public._movement_target_status(m.movement_type)),
          0, 'for EVERY type the guard ends in _movement_target_status(type) (the inline CASE mirrors the service_role-only function)');
select is((select count(*)::int from public.guard_movement_reports r where r.guard_id in (select pg_temp.g(n) from t_mt)),
          (select count(*)::int from t_mt where res = 'committed'), 'one movement row per committed type; the refused RBTD wrote nothing');
select is((select e.status from public.employees e where e.id = (select pg_temp.g(n) from t_mt where movement_type = 'request_back_to_duty')),
          'on_duty', 'the refused RBTD left its guard untouched');

-- ===== 4. deny (42501), nothing written ======================================================================================
select pg_temp.mk(10, 'on_duty');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'Admin access required', 'a supervisor is refused');
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'Admin access required', 'a guard-role user is refused');
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'Not signed in or the account is not active', 'an inactive admin is refused');
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'Not signed in or the account is not active', 'authenticated with no user (auth.uid() null) is refused');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'permission denied for function gm_file_movement', 'service_role is refused (no EXECUTE)');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave'), 'on_duty') $$, '42501', 'permission denied for function gm_file_movement', 'anon is refused');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(10)), 0, 'after every refusal no movement exists');
select is((select status from public.employees where id = pg_temp.g(10)), 'on_duty', 'after every refusal the guard is untouched');

-- ===== 5. refused payloads (22023), nothing written ==========================================================================
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"submitted_by":"a4a4a4a4-0000-4000-8000-0000000000b1"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "submitted_by" is set by the function and may not be supplied', 'forged submitted_by is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"review_status":"cancelled"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "review_status" is set by the function and may not be supplied', 'forged review_status is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"prior_status":"resigned"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "prior_status" is set by the function and may not be supplied', 'forged prior_status is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"applied_to_status":false}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "applied_to_status" is set by the function and may not be supplied', 'forged applied_to_status is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"reviewer_id":null}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "reviewer_id" is set by the function and may not be supplied', 'an RPC-owned key is refused even with a JSON null value');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"duplicate_of":"f4f4f4f4-0000-4000-8000-000000000001"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "duplicate_of" is set by the function and may not be supplied', 'forged duplicate_of is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"id":"f4f4f4f4-0000-4000-8000-000000000002"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "id" is set by the function and may not be supplied', 'a caller-chosen id is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"created_at":"2020-01-01T00:00:00Z"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: column "created_at" is set by the function and may not be supplied', 'a caller-chosen created_at is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"not_a_column":1}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: "not_a_column" is not a column of guard_movement_reports', 'a key that is not a column is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'request_back_to_duty'), 'on_duty') $$,
                 '22023', 'gm_file_movement: movement type "request_back_to_duty" applies no status', 'request_back_to_duty applies no status: refused');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(10, 'on_sick_leave'), 'expected_status', 'on_duty',
                                                           'employee', '{"status":"resigned"}'::jsonb)) $$,
                 '22023', 'gm_file_movement: top-level key "employee" is not allowed', 'a top-level `employee` patch (an old client) is refused');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(10, 'on_sick_leave'), 'expected_status', 'on_duty',
                                                           'apply_review_status', 'acknowledged')) $$,
                 '22023', 'gm_file_movement: top-level key "apply_review_status" is not allowed', 'any other top-level key is refused');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(10, 'on_sick_leave'))) $$,
                 '22023', 'gm_file_movement: expected_status is required (text or null)', 'a payload without the expected_status key is refused');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(10)), 'expected_status', 'on_duty')) $$,
                 '22023', 'gm_file_movement: row needs guard_id, movement_type, detachment_id and effective_date', 'a row without movement_type, detachment_id and effective_date is refused');
select throws_ok($$ select pg_temp.raw('[]'::jsonb) $$, '22023', 'gm_file_movement: payload must be a JSON object', 'a payload that is not an object is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"notes":"Auto-filed by roster reseed — forged"}'), 'on_duty') $$,
                 '22023', 'gm_file_movement: the roster-import note prefix is reserved', 'a hand-filed note with the roster-import provenance prefix is refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(10, 'on_sick_leave', p_extra => '{"notes":"x"}') || '{"guard_id":"not-a-uuid"}', 'on_duty') $$,
                 '22P02', null, 'a malformed guard id raises 22P02 before any write');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(10)), 0, 'after every refused payload no movement exists');
select is((select status from public.employees where id = pg_temp.g(10)), 'on_duty', 'after every refused payload the guard is untouched');

-- ===== 6. defaults kept, nulls dropped, fully populated rows, PHT ==========================================================
select pg_temp.mk(11, 'on_duty');
select pg_temp.mk(12, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('plain', pg_temp.fm(pg_temp.mrow(11, 'on_sick_leave', p_extra => '{"photo_urls":null,"expected_return":null,"notes":null}'), 'on_duty'));
reset role;
select results_eq(
  $$ select m.id is not null, m.created_at = now(), m.updated_at is not null, m.photo_urls, m.expected_return is null, m.notes is null, m.ao_sounded_off
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(11) $$,
  $$ values (true, true, true, '{}'::text[], true, true, false) $$,
  'defaults kept (id, created_at, updated_at, photo_urls, ao_sounded_off); JSON nulls are dropped, no 23502');

-- The attachment columns below carry PRIVATE movement-document refs. Since 20261019122100 (PR #1533) an authenticated writer may only
-- reference an object it uploaded (enforce_movement_attachment_ref), so the admin's own uploads are seeded first.
insert into storage.objects (bucket_id, name, owner_id)
select 'movement-documents', 'guard-movements/pgtap/' || n, 'a4a4a4a4-0000-4000-8000-0000000000a1'
  from unnest(array['a.jpg', 'b.jpg', 'awol.pdf', 'e.pdf', 'i.pdf', 'o.pdf']) as n;
-- sick leave with every sl_* column, photos, rbtd-style columns on a non-RBTD type
select pg_temp.mk(13, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('sl_full', pg_temp.fm(pg_temp.mrow(13, 'on_sick_leave', p_extra => $j$
  {"expected_return":"2026-11-10","notes":"pgTAP full sick leave","photo_urls":["movement-documents/guard-movements/pgtap/a.jpg","movement-documents/guard-movements/pgtap/b.jpg"],
   "sl_time_texted_supv":"2026-11-01T06:15:00+08:00","sl_time_called_supv":"2026-11-01T06:20:00+08:00","sl_called_by":"Guard",
   "sl_answered_by":"Supervisor","sl_called_at":"2026-11-01T06:21:00+08:00","sl_sakit":"fever","sl_planned_medicine":"a","sl_used_medicine":"b",
   "sl_count_3mo":2,"sl_duty_count_before_leave":"5","sl_kailangan":"rest","sl_evidence":"certificate","shift":"NS",
   "recalled_guard_data":{"k":[1,2]}}$j$::jsonb), 'on_duty'));
reset role;
select results_eq(
  $$ select m.expected_return::text, m.photo_urls, (m.sl_time_texted_supv at time zone 'UTC')::text, (m.sl_called_at at time zone 'UTC')::text,
            m.sl_called_by, m.sl_count_3mo, m.sl_duty_count_before_leave, m.shift, m.recalled_guard_data
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(13) $$,
  $$ values ('2026-11-10'::text, array['movement-documents/guard-movements/pgtap/a.jpg', 'movement-documents/guard-movements/pgtap/b.jpg'], '2026-10-31 22:15:00'::text, '2026-10-31 22:21:00'::text,
             'Guard'::text, 2, '5'::text, 'NS'::text, '{"k":[1,2]}'::jsonb) $$,
  'a fully populated sick leave: text[], timestamptz, date, integer and jsonb columns round-trip');

-- AWOL, under investigation, suspension: their own attachment / deviation columns
select pg_temp.mk(14, 'on_duty'); select pg_temp.mk(15, 'on_duty'); select pg_temp.mk(16, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('awol', pg_temp.fm(pg_temp.mrow(14, 'awol_unverified', p_extra => '{"awol_attachment_url":"movement-documents/guard-movements/pgtap/awol.pdf","notes":"no show"}'), 'on_duty'));
insert into t_r values ('ui', pg_temp.fm(pg_temp.mrow(15, 'under_investigation', p_extra =>
  '{"ui_deviation":"late","ui_recommended_return_date":"2026-11-20","ui_explanation_url":"movement-documents/guard-movements/pgtap/e.pdf","ui_ias_url":"movement-documents/guard-movements/pgtap/i.pdf","ui_others_url":"movement-documents/guard-movements/pgtap/o.pdf"}'), 'on_duty'));
insert into t_r values ('susp', pg_temp.fm(pg_temp.mrow(16, 'suspended', p_extra => '{"susp_deviation":"policy","susp_return_after":true,"expected_return":"2026-11-30"}'), 'on_duty'));
reset role;
select results_eq(
  $$ select m.awol_attachment_url, m.review_status from public.guard_movement_reports m where m.guard_id = pg_temp.g(14) $$,
  $$ values ('movement-documents/guard-movements/pgtap/awol.pdf'::text, 'acknowledged'::text) $$, 'AWOL: the attachment column is stored');
select results_eq(
  $$ select m.ui_deviation, m.ui_recommended_return_date::text, m.ui_explanation_url, m.ui_ias_url, m.ui_others_url
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(15) $$,
  $$ values ('late'::text, '2026-11-20'::text, 'movement-documents/guard-movements/pgtap/e.pdf'::text, 'movement-documents/guard-movements/pgtap/i.pdf'::text, 'movement-documents/guard-movements/pgtap/o.pdf'::text) $$,
  'under investigation: the ui_* columns are stored');
select results_eq(
  $$ select m.susp_deviation, m.susp_return_after, m.expected_return::text from public.guard_movement_reports m where m.guard_id = pg_temp.g(16) $$,
  $$ values ('policy'::text, true, '2026-11-30'::text) $$, 'suspension: the susp_* columns are stored');

-- assignment order with every ao_* column and a training warning; borrowed with its detachment
select pg_temp.mk(17, 'for_ojt'); select pg_temp.mk(18, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('ao_full', pg_temp.fm(pg_temp.mrow(17, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-02', $j$
  {"ao_report_time":"21:30","ao_shift":"NS","ao_sounded_off":true,"ao_sounded_off_at":"2026-11-02T21:35:00+08:00",
   "ao_sic_id":"e4e4e4e4-0000-4000-8000-000000000018","ao_control_no":"AO-PGTAP-1","ao_firearm_kind":"shotgun","ao_firearm_make_cal":"x/12",
   "ao_firearm_serial":"SN-1","ao_firearm_lic_validity":"2027-01-01",
   "training_warning":{"reason":"overdue","curriculum_id":"c1","curriculum_name":"Basic","past_grace":false,"mode":"warn","worst_due_at":"2026-12-01","grace_ends_at":"2026-12-08","checked_at":"2026-11-02T00:00:00Z"}}$j$::jsonb),
  'for_ojt'));
reset role;
select results_eq(
  $$ select m.ao_report_time::text, m.ao_shift, m.ao_sounded_off, (m.ao_sounded_off_at at time zone 'UTC')::text, m.ao_sic_id::text, m.ao_control_no,
            m.ao_firearm_kind, m.ao_firearm_make_cal, m.ao_firearm_serial, m.ao_firearm_lic_validity,
            m.training_warning->>'curriculum_name', (m.training_warning->>'past_grace')::boolean
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(17) $$,
  $$ values ('21:30:00'::text, 'NS'::text, true, '2026-11-02 13:35:00'::text, 'e4e4e4e4-0000-4000-8000-000000000018'::text, 'AO-PGTAP-1'::text,
             'shotgun'::text, 'x/12'::text, 'SN-1'::text, '2027-01-01'::text, 'Basic'::text, false) $$,
  'an assignment order with every ao_* column and the training_warning jsonb is stored');

-- PHT round trips near Manila midnight, under both session time zones: the instant survives, the Manila wall clock reads back
select pg_temp.mk(19, 'on_duty'); select pg_temp.mk(20, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
set local timezone = 'UTC';
insert into t_r values ('pht_utc', pg_temp.fm(pg_temp.mrow(19, 'on_sick_leave', p_eff => '2026-11-06', p_extra =>
  '{"scr_called_at":"2026-11-05T23:59:30+08:00","scr_texted_at":"2026-11-06T00:00:30+08:00"}'), 'on_duty'));
set local timezone = 'Asia/Manila';
insert into t_r values ('pht_mnl', pg_temp.fm(pg_temp.mrow(20, 'on_sick_leave', p_eff => '2026-11-06', p_extra =>
  '{"scr_called_at":"2026-11-05T23:59:30+08:00","scr_texted_at":"2026-11-06T00:00:30+08:00"}'), 'on_duty'));
reset timezone;
reset role;
select results_eq(
  $$ select (m.scr_called_at at time zone 'Asia/Manila')::text, (m.scr_texted_at at time zone 'Asia/Manila')::text, m.effective_date::text,
            (m.reviewed_at at time zone 'Asia/Manila')::date = (now() at time zone 'Asia/Manila')::date, m.reviewed_at = now()
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(19) $$,
  $$ values ('2026-11-05 23:59:30'::text, '2026-11-06 00:00:30'::text, '2026-11-06'::text, true, true) $$,
  'PHT, session TimeZone UTC: both instants read back as the same Manila wall clock, effective_date untouched, reviewed_at = DB now()');
select results_eq(
  $$ select (m.scr_called_at at time zone 'Asia/Manila')::text, (m.scr_texted_at at time zone 'Asia/Manila')::text, m.effective_date::text,
            (m.reviewed_at at time zone 'Asia/Manila')::date = (now() at time zone 'Asia/Manila')::date, m.reviewed_at = now()
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(20) $$,
  $$ values ('2026-11-05 23:59:30'::text, '2026-11-06 00:00:30'::text, '2026-11-06'::text, true, true) $$,
  'PHT, session TimeZone Asia/Manila: the same result');

-- ===== 7. duplicates ========================================================================================================
-- parked behind a live canonical: needs_review, applied false, employee unchanged, notes = dup_notes, prior_* null
select pg_temp.mk(30, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('dup1', pg_temp.fm(pg_temp.mrow(30, 'on_sick_leave'), 'on_duty'));
insert into t_r values ('dup2', pg_temp.fmd(pg_temp.mrow(30, 'on_sick_leave'), 'on_sick_leave', 'auto-flagged duplicate (pgTAP)'));
reset role;
select is((select reply->>'duplicate_of' from t_r where k = 'dup2'), (select reply->>'id' from t_r where k = 'dup1'), 'duplicate: duplicate_of points at the canonical');
select is((select (reply->>'applied')::boolean from t_r where k = 'dup2'), false, 'duplicate: reply says not applied');
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.duplicate_of::text, m.reviewer_notes, m.prior_status, m.prior_detachment_id,
            m.submitted_by::text, m.reviewer_id::text
       from public.guard_movement_reports m where m.id = (select reply->>'id' from t_r where k = 'dup2')::uuid $$,
  $$ values ('needs_review'::text, false, (select reply->>'id' from t_r where k = 'dup1'), 'auto-flagged duplicate (pgTAP)'::text, null::text, null::uuid,
             'a4a4a4a4-0000-4000-8000-0000000000a1'::text, 'a4a4a4a4-0000-4000-8000-0000000000a1'::text) $$,
  'duplicate: parked needs_review, nothing applied, notes = dup_notes, prior_* null');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(30)), 1, 'duplicate: the guard status was NOT flipped again (one audit row, from the canonical)');

-- the tuple is (guard, type, effective_date, detachment): a different date or detachment is NOT a duplicate
select pg_temp.mk(29, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('tup1', pg_temp.fm(pg_temp.mrow(29, 'on_sick_leave', p_eff => '2026-11-01'), 'on_duty'));
insert into t_r values ('tup2', pg_temp.fm(pg_temp.mrow(29, 'on_sick_leave', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-01'), 'on_sick_leave'));
insert into t_r values ('tup3', pg_temp.fm(pg_temp.mrow(29, 'on_sick_leave', p_eff => '2026-11-02'), 'on_sick_leave'));
reset role;
select is((select count(*)::int from t_r where k in ('tup1', 'tup2', 'tup3') and reply->'duplicate_of' = 'null'::jsonb and (reply->>'applied')::boolean), 3,
          'a different detachment or a different effective_date is NOT a duplicate (all three filings commit)');

-- system-filed assignment orders never make a real AO a duplicate; a system-filed NON-AO row does count
select pg_temp.mk(31, 'on_duty'); select pg_temp.mk(32, 'on_duty');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, applied_to_status, notes) values
  (pg_temp.mid(31), pg_temp.g(31), 'd4d4d4d4-0000-4000-8000-000000000001', 'assignment_order', '2026-11-01', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', true, 'Auto-filed: closes overdue leave (pgTAP)'),
  (pg_temp.mid(32), pg_temp.g(32), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', true, 'cron');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('sysao', pg_temp.fm(pg_temp.mrow(31, 'assignment_order'), 'on_duty'));
insert into t_r values ('syssl', pg_temp.fm(pg_temp.mrow(32, 'on_sick_leave'), 'on_duty'));
reset role;
select is((select reply->'duplicate_of' from t_r where k = 'sysao'), 'null'::jsonb, 'a system-filed AO on the same tuple is NOT a duplicate');
select is((select reply->>'duplicate_of' from t_r where k = 'syssl'), pg_temp.mid(32)::text, 'a system-filed non-AO row on the same tuple IS a duplicate');

-- Q-A: cancelled and withdrawn canonicals are NOT duplicates; live ones are
select pg_temp.mk(33, 'on_duty'); select pg_temp.mk(34, 'on_duty'); select pg_temp.mk(35, 'on_duty'); select pg_temp.mk(36, 'on_duty'); select pg_temp.mk(37, 'on_duty');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status) values
  (pg_temp.mid(33), pg_temp.g(33), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'cancelled',    'a4a4a4a4-0000-4000-8000-0000000000a1', false),
  (pg_temp.mid(34), pg_temp.g(34), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'withdrawn',    'a4a4a4a4-0000-4000-8000-0000000000a1', false),
  (pg_temp.mid(35), pg_temp.g(35), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'needs_review', 'a4a4a4a4-0000-4000-8000-0000000000a1', false),
  (pg_temp.mid(36), pg_temp.g(36), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged', 'a4a4a4a4-0000-4000-8000-0000000000a1', true),
  (pg_temp.mid(37), pg_temp.g(37), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'cancelled',    'a4a4a4a4-0000-4000-8000-0000000000a1', false),
  (pg_temp.mid(38), pg_temp.g(37), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'flagged',      'a4a4a4a4-0000-4000-8000-0000000000a1', true);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('qa_cancelled', pg_temp.fm(pg_temp.mrow(33, 'on_sick_leave'), 'on_duty'));
insert into t_r values ('qa_withdrawn', pg_temp.fm(pg_temp.mrow(34, 'on_sick_leave'), 'on_duty'));
insert into t_r values ('qa_needs_review', pg_temp.fm(pg_temp.mrow(35, 'on_sick_leave'), 'on_duty'));
insert into t_r values ('qa_acknowledged', pg_temp.fm(pg_temp.mrow(36, 'on_sick_leave'), 'on_duty'));
insert into t_r values ('qa_both', pg_temp.fm(pg_temp.mrow(37, 'on_sick_leave'), 'on_duty'));
reset role;
select results_eq(
  $$ select r.reply->'duplicate_of', (r.reply->>'applied')::boolean, e.status
       from t_r r join public.employees e on e.id = pg_temp.g(33) where r.k = 'qa_cancelled' $$,
  $$ values ('null'::jsonb, true, 'on_sick_leave'::text) $$, 'Q-A: a cancelled canonical is ignored: the filing commits, applied, the guard flips');
select results_eq(
  $$ select r.reply->'duplicate_of', (r.reply->>'applied')::boolean, e.status
       from t_r r join public.employees e on e.id = pg_temp.g(34) where r.k = 'qa_withdrawn' $$,
  $$ values ('null'::jsonb, true, 'on_sick_leave'::text) $$, 'Q-A: a withdrawn canonical is ignored too');
select is((select reply->>'duplicate_of' from t_r where k = 'qa_needs_review'), pg_temp.mid(35)::text, 'CONTROL: a live needs_review canonical (duplicate_of null) IS a duplicate');
select is((select reply->>'duplicate_of' from t_r where k = 'qa_acknowledged'), pg_temp.mid(36)::text, 'CONTROL: an applied acknowledged canonical IS a duplicate');
select is((select reply->>'duplicate_of' from t_r where k = 'qa_both'), pg_temp.mid(38)::text, 'a cancelled canonical PLUS a live one: duplicate_of is the live one');

-- the end-to-end schedule: file M1, cancel M1 through gm_commit_transition's revert path, file M2 -> a normal filing
select pg_temp.mk(39, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('m1', pg_temp.fm(pg_temp.mrow(39, 'on_sick_leave'), 'on_duty'));
select pg_temp.core_ct(jsonb_build_object(
  'id', (select reply->>'id' from t_r where k = 'm1'), 'from', 'acknowledged',
  'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', 'a4a4a4a4-0000-4000-8000-0000000000a1'),
  'employee', jsonb_build_object('id', pg_temp.g(39), 'status', 'on_duty'),
  'linked', null,
  'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a4a4a4a4-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', null)));
insert into t_r values ('m2', pg_temp.fm(pg_temp.mrow(39, 'on_sick_leave'), 'on_duty'));
reset role;
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.duplicate_of is null, m.prior_status
       from public.guard_movement_reports m where m.id = (select reply->>'id' from t_r where k = 'm2')::uuid $$,
  $$ values ('acknowledged'::text, true, true, 'on_duty'::text) $$,
  'schedule: file M1, cancel M1, file M2 -> M2 commits as a normal applied filing (not a duplicate)');
select is((select review_status from public.guard_movement_reports where id = (select reply->>'id' from t_r where k = 'm1')::uuid), 'cancelled', 'schedule: M1 stays cancelled');

-- PARITY LOOP: for every review_status the live CHECK allows, a canonical row of that status on a fresh tuple; the RPC treats the tuple
-- as a duplicate iff the status is not cancelled / withdrawn. (The Vitest side, duplicate-predicate-parity.test.ts, pins the same pair.)
create temp table t_rs as
  select (row_number() over (order by s) + 200)::int as n, s as review_status, null::jsonb as reply
    from (select (regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g'))[1] as s
            from pg_constraint c
           where c.conrelid = 'public.guard_movement_reports'::regclass and c.conname = 'guard_movement_reports_review_status_check') x;
grant all on t_rs to authenticated;
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd4d4d4d4-0000-4000-8000-000000000001' from t_rs;
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by)
  select pg_temp.mid(n), pg_temp.g(n), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-02', review_status, 'a4a4a4a4-0000-4000-8000-0000000000a1'
    from t_rs;
set local role authenticated;
select pg_temp.as_admin();
update t_rs set reply = pg_temp.fm(pg_temp.mrow(n, 'on_sick_leave', p_eff => '2026-11-02'), 'on_duty');
reset role;
select cmp_ok((select count(*)::int from t_rs), '>=', 8, 'the parity loop covers every review_status of the live CHECK (not vacuous)');
select is((select array_agg(review_status order by review_status) from t_rs where reply->'duplicate_of' = 'null'::jsonb),
          array['cancelled', 'withdrawn'], 'PARITY: exactly cancelled and withdrawn are ignored by the duplicate step');
select is((select count(*)::int from t_rs where reply->>'duplicate_of' = pg_temp.mid(n)::text),
          (select count(*)::int from t_rs) - 2, 'PARITY: every other review_status makes the tuple a duplicate of that very row');
select is((select count(*)::int from t_rs where (reply->>'applied')::boolean is distinct from (reply->'duplicate_of' = 'null'::jsonb)), 0,
          'PARITY: applied is exactly "not a duplicate" for every status');

-- ===== 8. conflict and the interleaving with the roster import ===============================================================
select pg_temp.mk(40, 'on_duty');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('conf', pg_temp.fm(pg_temp.mrow(40, 'on_sick_leave'), 'on_sick_leave'));
insert into t_r values ('conf_null', pg_temp.fm(pg_temp.mrow(40, 'on_sick_leave'), null));
reset role;
select is((select reply from t_r where k = 'conf'), '{"status":"conflict","current_status":"on_duty"}'::jsonb, 'conflict: expected on_sick_leave vs actual on_duty -> conflict + current_status');
select is((select reply->>'status' from t_r where k = 'conf_null'), 'conflict', 'conflict: expected_status JSON null never matches a guard (employees.status is NOT NULL)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(40)), 0, 'conflict: no movement was written');
select is((select status from public.employees where id = pg_temp.g(40)), 'on_duty', 'conflict: the guard is untouched');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(40)), 0, 'conflict: no status audit row');

-- interleaving: the guard is on L1; the app read L1; the roster import returns him to duty (flip + filed return) before the RPC runs
select pg_temp.mk(41, 'on_sick_leave');
select pg_temp.import_return(41, 'on_sick_leave', '2026-11-03');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('il_stale', pg_temp.fm(pg_temp.mrow(41, 'on_sick_leave', p_eff => '2026-11-04'), 'on_sick_leave'));
reset role;
select is((select reply from t_r where k = 'il_stale'), '{"status":"conflict","current_status":"on_duty"}'::jsonb, 'interleaving: the stale L1 payload gets conflict (the guard is on_duty now)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(41) and submitted_by = 'a4a4a4a4-0000-4000-8000-0000000000a1'), 0,
          'interleaving: the refused call wrote no admin movement');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('il_retry', pg_temp.fm(pg_temp.mrow(41, 'on_sick_leave', p_eff => '2026-11-04'), 'on_duty'));
reset role;
select results_eq(
  $$ select m.prior_status, e.status from public.guard_movement_reports m join public.employees e on e.id = m.guard_id
      where m.id = (select reply->>'id' from t_r where k = 'il_retry')::uuid $$,
  $$ values ('on_duty'::text, 'on_sick_leave'::text) $$, 'interleaving: the retry that expects on_duty snapshots on_duty (the import''s result) as its prior, final L2');
select is(
  public._movement_moved_at((select reply->>'id' from t_r where k = 'il_retry')::uuid,
                            (select created_at from public.guard_movement_reports where id = (select reply->>'id' from t_r where k = 'il_retry')::uuid), false),
  (select a.changed_at from public.employees_status_audit a where a.employee_id = pg_temp.g(41) and a.new_status = 'on_sick_leave'),
  'interleaving: the stats reader dates the RPC filing at the very moment of its status flip');

-- lifecycle guard untouched: an AO on the same tuple as an import-filed return succeeds and leaves the return row as it was
select pg_temp.mk(42, 'on_sick_leave');
select pg_temp.import_return(42, 'on_sick_leave', '2026-11-03');
create temp table t_ret as select to_jsonb(m) as snap from public.guard_movement_reports m where m.id = pg_temp.mid(42);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('lc', pg_temp.fm(pg_temp.mrow(42, 'assignment_order', p_eff => '2026-11-03'), 'on_duty'));
reset role;
select results_eq(
  $$ select r.reply->>'status', r.reply->'duplicate_of' from t_r r where r.k = 'lc' $$,
  $$ values ('committed'::text, 'null'::jsonb) $$, 'lifecycle guard: an AO on the same tuple as an import-filed return commits, not a duplicate');
select is((select to_jsonb(m) from public.guard_movement_reports m where m.id = pg_temp.mid(42)), (select snap from t_ret),
          'lifecycle guard: the import-filed return row is unchanged');
select is((select count(*)::int from public.roster_import_movements where movement_id = pg_temp.mid(42) and status_audit_id is not null), 1,
          'lifecycle guard: the return is still linked to its status flip');

-- the per-caller-kind loop (T17): the caller loaded the pre-move status in the same read that proved its case open; the import then
-- returned the guard (status -> on_duty, the off-ramp closes the case); the RPC must answer conflict, write nothing, and the guard
-- and the closed case stay as the import left them. CONTROL: with the matching expected_status the very same call commits.
create temp table t_caller as
  select kind, n, pre_status, mtype, null::jsonb as reply, null::jsonb as ctrl from (values
    ('confirm',                     301, 'awol_unverified',  'awol_confirmed'),
    ('batch seq 1',                 302, 'awol_confirmed',   'awol_notice_sent'),
    ('batch seq 4',                 303, 'awol_notice_sent', 'awol_permanent'),
    ('clear on_vacation_leave',     304, 'awol_confirmed',   'on_vacation_leave'),
    ('clear on_sick_leave',         305, 'awol_confirmed',   'on_sick_leave'),
    ('clear on_emergency_leave',    306, 'awol_confirmed',   'on_emergency_leave'),
    ('clear on_maternity_leave',    307, 'awol_confirmed',   'on_maternity_leave'),
    ('clear on_paternity_leave',    308, 'awol_confirmed',   'on_paternity_leave'),
    ('clear on_201_completion_leave', 309, 'awol_confirmed', 'on_201_completion_leave'),
    ('clear on_educational_leave',  310, 'awol_confirmed',   'on_educational_leave')
  ) v(kind, n, pre_status, mtype);
grant all on t_caller to authenticated;
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', pre_status, 'd4d4d4d4-0000-4000-8000-000000000001' from t_caller;
insert into public.awol_cases (employee_id, detachment_id, confirmed_at)
  select pg_temp.g(n), 'd4d4d4d4-0000-4000-8000-000000000001', now() from t_caller;
select set_config('request.jwt.claims', '', true);                                     -- the import: no JWT claims
update public.employees set status = 'on_duty' where id in (select pg_temp.g(n) from t_caller);
select pg_temp.as_admin();
select is((select count(*)::int from public.awol_cases c where c.employee_id in (select pg_temp.g(n) from t_caller) and c.closed_at is not null and c.outcome = 'returned'),
          (select count(*)::int from t_caller), 'per-caller loop setup: the import return closed every open case (outcome returned)');
set local role authenticated;
update t_caller set reply = pg_temp.fm(pg_temp.mrow(n, mtype, p_eff => '2026-11-05'), pre_status);
reset role;
select is((select count(*)::int from t_caller where reply = '{"status":"conflict","current_status":"on_duty"}'::jsonb), (select count(*)::int from t_caller),
          'per-caller loop: confirm, batch seq 1 + 4 and every clear-with-leave type get conflict + current_status on_duty');
select is((select count(*)::int from public.guard_movement_reports r where r.guard_id in (select pg_temp.g(n) from t_caller)), 0,
          'per-caller loop: no movement row was written for any caller kind');
select is((select count(*)::int from public.employees e where e.id in (select pg_temp.g(n) from t_caller) and e.status = 'on_duty'), (select count(*)::int from t_caller),
          'per-caller loop: every guard is still on_duty');
select is((select count(*)::int from public.awol_cases c where c.employee_id in (select pg_temp.g(n) from t_caller) and c.closed_at is null), 0,
          'per-caller loop: every case is still closed (no approved notice or confirmation can follow)');
set local role authenticated;
update t_caller set ctrl = pg_temp.fm(pg_temp.mrow(n, mtype, p_eff => '2026-11-05'), 'on_duty');
reset role;
select is((select count(*)::int from t_caller c join public.employees e on e.id = pg_temp.g(c.n)
            where c.ctrl->>'status' = 'committed' and e.status = c.mtype), (select count(*)::int from t_caller),
          'CONTROL: the same calls with the matching expected_status commit (only expected_status stood between the caller and the retry hazard)');

-- the explicit AWOL stale-snapshot regression (one guard, awol_notice_sent)
select pg_temp.mk(43, 'awol_confirmed');
insert into public.awol_cases (id, employee_id, detachment_id, confirmed_at) values (pg_temp.mid(43), pg_temp.g(43), 'd4d4d4d4-0000-4000-8000-000000000001', now());
select pg_temp.import_return(43, 'awol_confirmed', '2026-11-03', false);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('awol_stale', pg_temp.fm(pg_temp.mrow(43, 'awol_notice_sent', p_eff => '2026-11-05'), 'awol_confirmed'));
reset role;
select is((select reply->>'status' from t_r where k = 'awol_stale'), 'conflict', 'AWOL stale snapshot: awol_notice_sent expecting awol_confirmed is a conflict after the import return');
select results_eq(
  $$ select e.status, (select count(*)::int from public.guard_movement_reports m where m.guard_id = e.id),
            c.closed_at is not null, c.outcome
       from public.employees e join public.awol_cases c on c.employee_id = e.id where e.id = pg_temp.g(43) $$,
  $$ values ('on_duty'::text, 0, true, 'returned'::text) $$,
  'AWOL stale snapshot: no movement, the guard stays on_duty, the case stays closed (returned)');

-- ===== 9. rollback ==========================================================================================================
-- (a) a status the employees CHECK refuses: a movement type that is not a valid status. None exists today (pinned in section 3), so a
--     temporary stricter CHECK stands in for it: the whole filing is refused, nothing is left behind.
select pg_temp.mk(50, 'on_duty');
alter table public.employees add constraint gm_t_no_ojt check (status <> 'for_ojt') not valid;
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(50, 'for_ojt'), 'on_duty') $$, '23514', 'new row for relation "employees" violates check constraint "gm_t_no_ojt"', 'a status refused by an employees CHECK raises 23514');
reset role;
alter table public.employees drop constraint gm_t_no_ojt;
select results_eq(
  $$ select (select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(50)),
            (select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(50)),
            (select status from public.employees where id = pg_temp.g(50)) $$,
  $$ values (0, 0, 'on_duty'::text) $$, '23514: no movement, no audit row, the guard unchanged');

-- (b) a zero-row UPDATE after the INSERT (a test-local BEFORE UPDATE trigger that swallows the row): P0002, whole filing rolled back
select pg_temp.mk(51, 'on_duty');
create function public.gm_t_skip_update() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger gm_t_skip_update before update on public.employees for each row
  when (old.id = 'e4e4e4e4-0000-4000-8000-000000000051') execute function public.gm_t_skip_update();
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(51, 'on_sick_leave'), 'on_duty') $$, 'P0002', 'gm_file_movement: the guard record was not updated', 'a zero-row status UPDATE raises P0002');
reset role;
drop trigger gm_t_skip_update on public.employees;
select results_eq(
  $$ select (select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(51)),
            (select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(51)),
            (select status from public.employees where id = pg_temp.g(51)) $$,
  $$ values (0, 0, 'on_duty'::text) $$, 'zero-row UPDATE: no movement, no audit row, the guard unchanged');

-- (c) a trigger on employees that raises: same rollback
select pg_temp.mk(52, 'on_duty');
create function public.gm_t_raise_update() returns trigger language plpgsql as $f$ begin raise exception 'gm test boom' using errcode = 'P0001'; end $f$;
create trigger gm_t_raise_update before update on public.employees for each row
  when (old.id = 'e4e4e4e4-0000-4000-8000-000000000052') execute function public.gm_t_raise_update();
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(52, 'on_sick_leave'), 'on_duty') $$, 'P0001', 'gm test boom', 'a status trigger that raises aborts the filing');
reset role;
drop trigger gm_t_raise_update on public.employees;
select results_eq(
  $$ select (select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(52)),
            (select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(52)),
            (select status from public.employees where id = pg_temp.g(52)) $$,
  $$ values (0, 0, 'on_duty'::text) $$, 'raising trigger: no movement, no audit row, the guard unchanged');
drop function public.gm_t_skip_update();
drop function public.gm_t_raise_update();

-- (d) a guard that does not exist
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(9999, 'on_sick_leave'), 'on_duty') $$, 'P0002', 'gm_file_movement: the guard record was not found', 'a missing guard raises P0002');
reset role;

-- ===== 10. triggers and RLS under INVOKER (proof the lifecycle triggers work for an `authenticated` admin) ==================
-- terminal status on a guard with a linked account and employment episodes: the offboarding revoke and the episode close fire,
-- the movement is kept
select pg_temp.mk(60, 'on_duty');
update public.employees set user_id = 'a4a4a4a4-0000-4000-8000-0000000000b2' where id = pg_temp.g(60);
select cmp_ok((select count(*)::int from public.employee_employment_episodes where employee_id = pg_temp.g(60) and exit_reason is null), '>=', 1,
              'terminal fixture: the guard has an open employment episode');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('resign', pg_temp.fm(pg_temp.mrow(60, 'resigned', p_extra => '{"exit_sub_reason":"pay","desirable":true}'), 'on_duty'));
reset role;
select is((select reply->>'status' from t_r where k = 'resign'), 'committed', 'terminal: a resignation commits for an authenticated admin');
select results_eq(
  $$ select e.status, e.detachment_id is null, p.status
       from public.employees e join public.profiles p on p.id = 'a4a4a4a4-0000-4000-8000-0000000000b2' where e.id = pg_temp.g(60) $$,
  $$ values ('resigned'::text, true, 'inactive'::text) $$,
  'terminal: the guard is resigned, the detachment cleared by the lifecycle trigger, the linked account revoked');
select results_eq(
  $$ select ep.exit_reason, ep.exit_movement_id::text, ep.exit_sub_reason
       from public.employee_employment_episodes ep where ep.employee_id = pg_temp.g(60) and ep.exit_reason is not null $$,
  $$ values ('resigned'::text, (select reply->>'id' from t_r where k = 'resign'), 'pay'::text) $$,
  'terminal: the episode closes pointing at the NEW movement (insert-before-flip order) and its exit sub-reason');
select results_eq(
  $$ select m.review_status, m.applied_to_status, m.prior_status, m.prior_detachment_id::text
       from public.guard_movement_reports m where m.id = (select reply->>'id' from t_r where k = 'resign')::uuid $$,
  $$ values ('acknowledged'::text, true, 'on_duty'::text, 'd4d4d4d4-0000-4000-8000-000000000001'::text) $$,
  'terminal: the movement is kept with the pre-flip detachment snapshot');

-- AWOL return: an open case closes through the off-ramp, pointing at the NEW movement (cleared for a leave, returned for an order)
select pg_temp.mk(61, 'awol_confirmed'); select pg_temp.mk(62, 'awol_confirmed'); select pg_temp.mk(63, 'awol_confirmed');
insert into public.awol_cases (id, employee_id, detachment_id, confirmed_at) values
  (pg_temp.mid(61), pg_temp.g(61), 'd4d4d4d4-0000-4000-8000-000000000001', now()),
  (pg_temp.mid(62), pg_temp.g(62), 'd4d4d4d4-0000-4000-8000-000000000001', now()),
  (pg_temp.mid(63), pg_temp.g(63), 'd4d4d4d4-0000-4000-8000-000000000001', now());
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('awol_ao', pg_temp.fm(pg_temp.mrow(61, 'assignment_order', p_eff => '2026-11-05'), 'awol_confirmed'));
insert into t_r values ('awol_sl', pg_temp.fm(pg_temp.mrow(62, 'on_sick_leave', p_eff => '2026-11-05'), 'awol_confirmed'));
insert into t_r values ('awol_ns', pg_temp.fm(pg_temp.mrow(63, 'awol_notice_sent', p_eff => '2026-11-05'), 'awol_confirmed'));
reset role;
select results_eq(
  $$ select c.closed_at is not null, c.outcome, c.closing_movement_id::text from public.awol_cases c where c.id = pg_temp.mid(61) $$,
  $$ values (true, 'returned'::text, (select reply->>'id' from t_r where k = 'awol_ao')) $$,
  'AWOL return by an assignment order: the case closes (returned) with closing_movement_id = the NEW movement');
select results_eq(
  $$ select c.closed_at is not null, c.outcome, c.closing_movement_id::text from public.awol_cases c where c.id = pg_temp.mid(62) $$,
  $$ values (true, 'cleared'::text, (select reply->>'id' from t_r where k = 'awol_sl')) $$,
  'AWOL cleared by a leave: the case closes (cleared) with closing_movement_id = the NEW movement');
select results_eq(
  $$ select e.status, c.closed_at is null, c.current_notice_sequence::int, e.awol_notice_sequence::int
       from public.employees e join public.awol_cases c on c.employee_id = e.id where e.id = pg_temp.g(63) $$,
  $$ values ('awol_notice_sent'::text, true, 0, 0) $$,
  'an awol_notice_sent filing keeps the case open and leaves the sequence mirror untouched (the batch bumps it separately)');

-- ===== 11. closed-store guard (issue #1778, PR 3a; migration 20261111210000_gm_closed_store_conflict.sql) ==========================
-- gm_file_movement asks public.gm_closed_store_conflict(status, current store, target status, COALESCE(v_new_det, v_cur_det)) AFTER the
-- duplicate check and BEFORE the INSERT, only when v_dup IS NULL (a duplicate parks the row and writes nothing to the employee). A hit is
-- {status:'conflict', reason:'store_closed', detachment_id, detachment_name, end_date}, nothing written. Filing onto a closed store is a
-- mistake, so there is no confirm flag on this path.
-- The ACL (authenticated only; anon, service_role and PUBLIC refused) is asserted exactly in section 1 and must stay as it is.
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d4d4d4d4-0000-4000-8000-0000000000c1', 'pgTAP GMF Closed', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');   -- the normal DATED path

-- the filing, wrapped so a raise shows as a value instead of aborting the file
create function pg_temp.csf(p_row jsonb, p_expected text) returns jsonb language plpgsql as $f$
begin
  return public.gm_file_movement(jsonb_build_object('row', p_row, 'expected_status', p_expected));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
-- 'guard status|guard store|movement rows of the guard'
create function pg_temp.csfs(n int) returns text language sql as $f$
  select e.status || '|' || coalesce(case e.detachment_id when 'd4d4d4d4-0000-4000-8000-0000000000c1' then 'closed'
                                                          when 'd4d4d4d4-0000-4000-8000-000000000001' then 'D1'
                                                          when 'd4d4d4d4-0000-4000-8000-000000000002' then 'D2' end, '-')
         || '|' || (select count(*) from public.guard_movement_reports r where r.guard_id = e.id)::text
    from public.employees e where e.id = pg_temp.g(n)
$f$;
create function pg_temp.csf_refused() returns jsonb language sql as $f$
  select jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', 'd4d4d4d4-0000-4000-8000-0000000000c1'::uuid,
                            'detachment_name', 'pgTAP GMF Closed', 'end_date', to_jsonb('2026-10-31'::text))
$f$;

-- fixtures: 200 a stranded (legacy) resigned guard still on the closed store, built by INSERT (the lifecycle trigger is AFTER UPDATE only);
-- 201 an active guard at D1 (AO onto the closed store); 202 a resigned guard on the closed store with a LIVE canonical for_interview
-- (a duplicate would park); 203 an active guard at D1 (AO onto an open store, the control); 204 an active guard at D1 (borrowed to the closed store)
select pg_temp.mk(900, 'resigned', 'd4d4d4d4-0000-4000-8000-0000000000c1');
select pg_temp.mk(901, 'on_duty');
select pg_temp.mk(902, 'resigned', 'd4d4d4d4-0000-4000-8000-0000000000c1');
select pg_temp.mk(903, 'on_duty');
select pg_temp.mk(904, 'on_duty');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
values (pg_temp.mid(902), 'a4a4a4a4-0000-4000-8000-0000000000a1', pg_temp.g(902), 'd4d4d4d4-0000-4000-8000-000000000001', 'for_interview', '2026-11-01', 'pending');

set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('cs_status_only', pg_temp.csf(pg_temp.mrow(900, 'for_interview'), 'resigned')),
  ('cs_ao',          pg_temp.csf(pg_temp.mrow(901, 'assignment_order', 'd4d4d4d4-0000-4000-8000-0000000000c1'), 'on_duty')),
  ('cs_dup',         pg_temp.csf(pg_temp.mrow(902, 'for_interview'), 'resigned')),
  ('cs_open',        pg_temp.csf(pg_temp.mrow(903, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002'), 'on_duty')),
  ('cs_borrowed',    pg_temp.csf(pg_temp.mrow(904, 'on_duty_borrowed', 'd4d4d4d4-0000-4000-8000-000000000001', '2026-11-01',
                                              '{"borrowed_to_detachment_id":"d4d4d4d4-0000-4000-8000-0000000000c1"}'), 'on_duty'));
reset role;

select is((select reply from t_r where k = 'cs_status_only'), pg_temp.csf_refused(),
          'a status-only filing (for_interview) for a stranded resigned guard sitting on the closed store is refused: the predicate sees COALESCE(v_new_det, v_cur_det)');
select is(pg_temp.csfs(900), 'resigned|closed|0', 'status-only refusal: no movement row inserted, the guard is untouched');
select is((select reply from t_r where k = 'cs_ao'), pg_temp.csf_refused(), 'an assignment order onto the closed store is refused');
select is(pg_temp.csfs(901), 'on_duty|D1|0', 'AO refusal: no movement row inserted, the guard is unmoved');
select is((select reply->>'status' from t_r where k = 'cs_dup'), 'committed',
          'a DUPLICATE filing for a guard on the closed store is NOT refused (it only parks; the helper is not asked when v_dup is set)');
select is((select reply->>'duplicate_of' from t_r where k = 'cs_dup'), pg_temp.mid(902)::text, 'the duplicate parks behind the live canonical');
select is(pg_temp.csfs(902), 'resigned|closed|2', 'duplicate: the employee is untouched (still resigned on the closed store); the parked row is the second movement');
select is((select reply->>'status' from t_r where k = 'cs_open'), 'committed', 'CONTROL: an assignment order onto an OPEN store still commits');
select is(pg_temp.csfs(903), 'on_duty|D2|1', 'CONTROL: the guard moved to the open store and the movement was inserted');
select is((select reply from t_r where k = 'cs_borrowed'), pg_temp.csf_refused(), 'an on-duty-borrowed filing whose borrowed-to store is closed is refused');
select is(pg_temp.csfs(904), 'on_duty|D1|0', 'borrowed refusal: nothing written');

-- ---- 12. opt-in require_no_tracker_report (R3-B1, migration 20270104110000): the tracker backfill's lock-time guard -------------------------
-- fixtures: 950 no report (allow); 951 an ACKNOWLEDGED tracker report on another date (deny); 952 the same report but the key absent (old
-- behaviour); 953 only a NON-tracker report (for_interview: allow); 954 only a CANCELLED tracker report (allow)
select pg_temp.mk(950, 'awol_unverified');
select pg_temp.mk(951, 'awol_unverified');
select pg_temp.mk(952, 'awol_unverified');
select pg_temp.mk(953, 'awol_unverified');
select pg_temp.mk(954, 'awol_unverified');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  (pg_temp.mid(951), 'a4a4a4a4-0000-4000-8000-0000000000a1', pg_temp.g(951), 'd4d4d4d4-0000-4000-8000-000000000001', 'awol_unverified', '2026-10-01', 'acknowledged'),
  (pg_temp.mid(952), 'a4a4a4a4-0000-4000-8000-0000000000a1', pg_temp.g(952), 'd4d4d4d4-0000-4000-8000-000000000001', 'awol_unverified', '2026-10-01', 'acknowledged'),
  (pg_temp.mid(953), 'a4a4a4a4-0000-4000-8000-0000000000a1', pg_temp.g(953), 'd4d4d4d4-0000-4000-8000-000000000001', 'for_interview',   '2026-10-01', 'acknowledged'),
  (pg_temp.mid(954), 'a4a4a4a4-0000-4000-8000-0000000000a1', pg_temp.g(954), 'd4d4d4d4-0000-4000-8000-000000000001', 'awol_unverified', '2026-10-01', 'cancelled');
create function pg_temp.fmr(n int, p_flag boolean) returns jsonb language sql as $f$
  select public.gm_file_movement(jsonb_build_object('row', pg_temp.mrow(n, 'awol_unverified'), 'expected_status', 'awol_unverified')
                                 || case when p_flag then '{"require_no_tracker_report":true}'::jsonb else '{}'::jsonb end)
$f$;
create function pg_temp.nrep(n int) returns bigint language sql as $f$ select count(*) from public.guard_movement_reports where guard_id = pg_temp.g(n) $f$;

set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('nr_allow',   pg_temp.fmr(950, true)),
  ('nr_deny',    pg_temp.fmr(951, true)),
  ('nr_noflag',  pg_temp.fmr(952, false)),
  ('nr_nontrk',  pg_temp.fmr(953, true)),
  ('nr_cancel',  pg_temp.fmr(954, true));
reset role;

select is((select reply->>'status' from t_r where k = 'nr_allow'), 'committed', 'flag set and no report: the backfill filing commits');
select is(pg_temp.nrep(950), 1::bigint, 'flag set and no report: the movement row was inserted');
select is((select reply from t_r where k = 'nr_deny'), '{"status":"conflict","reason":"report_exists"}'::jsonb,
          'flag set and an acknowledged tracker report: conflict report_exists');
select is(pg_temp.nrep(951), 1::bigint, 'report_exists: nothing inserted (only the pre-existing report remains)');
select is((select status from public.employees where id = pg_temp.g(951)), 'awol_unverified', 'report_exists: the employee is untouched');
select is((select reply->>'status' from t_r where k = 'nr_noflag'), 'committed', 'flag absent and an existing tracker report: unchanged behaviour, the filing commits');
select is(pg_temp.nrep(952), 2::bigint, 'flag absent: the second record is inserted as before');
select is((select reply->>'status' from t_r where k = 'nr_nontrk'), 'committed', 'flag set and only a non-tracker report: not a conflict');
select is((select reply->>'status' from t_r where k = 'nr_cancel'), 'committed', 'flag set and only a cancelled tracker report: not a conflict');

-- ===== 11. #1751: the database hands out the AO control number (20270109100200) =========================================
-- Failure caught: two admins filing AOs on one day (or a day where AO rows were deleted) get a number that is already used; a deleted report's
-- number is issued again; a refused filing burns a number; a direct call to the allocator by a non-filer burns numbers.
create function pg_temp.fma(p_row jsonb, p_expected text) returns jsonb language sql as $f$
  select public.gm_file_movement(jsonb_build_object('row', p_row, 'expected_status', p_expected, 'assign_ao_control_no', true))
$f$;
select pg_temp.mk(n) from generate_series(2001, 2024) n;

set local role authenticated;
select pg_temp.as_admin();
-- A. first of the day
insert into t_r values ('n1', pg_temp.fma(pg_temp.mrow(2001, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-10'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'n1'), '31-01-10-1', 'ao_no_first_of_day: an empty day starts at YY-MM-DD-1');
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'n1')),
          '31-01-10-1', 'ao_no_first_of_day: the STORED row carries the number the reply names');

-- B. voided and system-filed AO-like rows count
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by) values
  (pg_temp.g(2002), 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-11', 'cancelled', 'a4a4a4a4-0000-4000-8000-0000000000a1'),
  (pg_temp.g(2002), 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-11', 'acknowledged', '00000000-0000-0000-0000-0000000005a5');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('n2', pg_temp.fma(pg_temp.mrow(2003, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-11'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'n2'), '31-01-11-3', 'ao_no_counts_voided_and_system: one cancelled + one system-filed AO (no number) -> the next is -3');

-- C. a deleted highest number is never issued again
set local role authenticated;
select pg_temp.as_admin();
insert into t_r select 'c' || n, pg_temp.fma(pg_temp.mrow(2003 + n, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-12'), 'on_duty') from generate_series(1, 4) n;
reset role;
select is((select array_agg(reply->>'ao_control_no' order by k) from t_r where k in ('c1', 'c2', 'c3', 'c4')),
          array['31-01-12-1', '31-01-12-2', '31-01-12-3', '31-01-12-4'], 'fixture: -1 .. -4 issued through the RPC');
delete from public.guard_movement_reports where ao_control_no = '31-01-12-4';
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('c5', pg_temp.fma(pg_temp.mrow(2008, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-12'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'c5'), '31-01-12-5', 'ao_no_deleted_highest_not_reused: after deleting -4 the next is -5 (the old count rule gives -4 again)');

-- D. every number of the day deleted
set local role authenticated;
select pg_temp.as_admin();
insert into t_r select 'd' || n, pg_temp.fma(pg_temp.mrow(2008 + n, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-13'), 'on_duty') from generate_series(1, 2) n;
reset role;
delete from public.guard_movement_reports where ao_control_no in ('31-01-13-1', '31-01-13-2');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('d3', pg_temp.fma(pg_temp.mrow(2011, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-13'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'd3'), '31-01-13-3', 'ao_no_all_deleted_not_reused: -1 and -2 issued then deleted -> the next is -3');

-- E. the seed reads the movement audit's delete snapshots
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields)
  values (gen_random_uuid(), 'delete', jsonb_build_object('ao_control_no', '31-01-14-7'), null, null);
delete from public.ao_control_no_days where day = '2031-01-14';
select public._seed_ao_control_no_days();
select is((select last_seq from public.ao_control_no_days where day = '2031-01-14'), 7, 'ao_no_seed_from_audit: a day whose only trace of -7 is an audit delete snapshot is seeded to 7');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e1', pg_temp.fma(pg_temp.mrow(2012, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-14'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'e1'), '31-01-14-8', 'ao_no_seed_from_audit: the next number is -8');

-- F. numbers the OLD app stores feed the counter (observe trigger)
insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by, ao_control_no)
  values (pg_temp.mid(9901), pg_temp.g(2013), 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-15', 'deployed', 'a4a4a4a4-0000-4000-8000-0000000000a1', '31-01-15-1');
select is((select last_seq from public.ao_control_no_days where day = '2031-01-15'), 1, 'ao_no_legacy_issue_then_delete: an INSERT with a well-formed number raises the day counter');
delete from public.guard_movement_reports where id = pg_temp.mid(9901);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('f1', pg_temp.fma(pg_temp.mrow(2014, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-15'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'f1'), '31-01-15-2', 'ao_no_legacy_issue_then_delete: after the legacy report is deleted a new filing gets -2, never -1');
insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by)
  values (pg_temp.mid(9902), pg_temp.g(2015), 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-16', 'deployed', 'a4a4a4a4-0000-4000-8000-0000000000a1');
update public.guard_movement_reports set ao_control_no = '31-01-16-5' where id = pg_temp.mid(9902);
delete from public.guard_movement_reports where id = pg_temp.mid(9902);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('f2', pg_temp.fma(pg_temp.mrow(2016, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-16'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'f2'), '31-01-16-6', 'ao_no_legacy_issue_then_delete: an UPDATE setting -5, then a delete -> the next is -6');

-- G. odd suffixes and impossible dates are ignored, never an error
select lives_ok($$ insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by, ao_control_no) values
    (pg_temp.g(2017), 'on_sick_leave', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-17', 'pending', 'a4a4a4a4-0000-4000-8000-0000000000a1', '31-01-17-x1'),
    (pg_temp.g(2017), 'on_vacation_leave', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-17', 'pending', 'a4a4a4a4-0000-4000-8000-0000000000a1', '31-01-17-99999999999'),
    (pg_temp.g(2017), 'on_emergency_leave', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-02-28', 'pending', 'a4a4a4a4-0000-4000-8000-0000000000a1', '31-02-30-1') $$,
  'ao_no_ignores_odd_suffix: a non-numeric suffix, a too-long suffix and an impossible date (31-02-30-1) are stored without an error');
select is((select count(*)::int from public.ao_control_no_days where day in ('2031-01-17', '2031-02-28', '2031-03-02')), 0, 'ao_no_ignores_odd_suffix: none of them touched the counter');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('g1', pg_temp.fma(pg_temp.mrow(2018, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-17'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'g1'), '31-01-17-1', 'ao_no_ignores_odd_suffix: the day still starts at -1');

-- H. a parked duplicate is numbered too
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('h1', pg_temp.fma(pg_temp.mrow(2019, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-18'), 'on_duty'));
insert into t_r values ('h2', pg_temp.fma(pg_temp.mrow(2019, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-18'), 'on_duty'));
reset role;
select is((select reply->>'ao_control_no' from t_r where k = 'h2'), '31-01-18-2', 'ao_no_parked_duplicate_numbered: the parked duplicate gets the next number');
select is((select (reply->>'applied')::boolean from t_r where k = 'h2'), false, 'ao_no_parked_duplicate_numbered: it was parked, not applied');
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'h2')), '31-01-18-2',
          'ao_no_parked_duplicate_numbered: the STORED parked row carries the number');

-- I. deny side
insert into t_r select 'cnt0', to_jsonb(x) from (select count(*) n, coalesce(sum(last_seq), 0) s from public.ao_control_no_days) x;
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select public.gm_file_movement(jsonb_build_object('row', pg_temp.mrow(2020, 'on_sick_leave'), 'expected_status', 'on_duty', 'assign_ao_control_no', true)) $$,
                 '22023', null, 'the key on a non-AO type is refused 22023');
select throws_ok($$ select public.gm_file_movement(jsonb_build_object('row', pg_temp.mrow(2020, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-19', '{"ao_control_no":"31-01-19-9"}'), 'expected_status', 'on_duty', 'assign_ao_control_no', true)) $$,
                 '22023', null, 'the key together with a row ao_control_no is refused 22023');
select throws_ok($$ select public.gm_file_movement(jsonb_build_object('row', pg_temp.mrow(2020, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-19'), 'expected_status', 'on_duty', 'assign_ao_control_no', 'yes')) $$,
                 '22023', null, 'a non-boolean key is refused 22023');
insert into t_r values ('i1', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2021, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-19', '{"ao_control_no":"X-1"}'), 'expected_status', 'on_duty')));
reset role;
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'i1')), 'X-1', 'key absent + row ao_control_no: stored as given (unchanged behaviour)');
select is((select to_jsonb(x) from (select count(*) n, coalesce(sum(last_seq), 0) s from public.ao_control_no_days) x), (select reply from t_r where k = 'cnt0'),
          'the refused calls and the key-absent filing left the counter untouched (a refused filing never takes a number)');
insert into t_r select 'cnt1', to_jsonb(x) from (select count(*) n, coalesce(sum(last_seq), 0) s from public.ao_control_no_days) x;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select public._assign_ao_control_no(date '2031-01-20') $$, '42501', null, 'a supervisor calling the allocator directly is refused 42501');
select pg_temp.as_admin();
select throws_ok($$ select * from public.ao_control_no_days $$, '42501', null, 'authenticated cannot SELECT the counter table');
select throws_ok($$ insert into public.ao_control_no_days (day, last_seq) values ('2031-01-21', 99) $$, '42501', null, 'authenticated cannot INSERT into the counter table');
reset role;
select is((select to_jsonb(x) from (select count(*) n, coalesce(sum(last_seq), 0) s from public.ao_control_no_days) x), (select reply from t_r where k = 'cnt1'), 'the denied calls left the counter untouched');

-- K. round 1 review: what a caller may SUPPLY (R1-B8 / R1-B9) and which days can be numbered (R1-B10)
select pg_temp.mk(n) from generate_series(2031, 2036) n;
set local role authenticated;
select pg_temp.as_admin();
-- R1-B10: a day outside 2000..2099 would print the same YY-MM-DD prefix as a day a century away but use another counter
select throws_ok($$ select public._assign_ao_control_no(date '1926-01-09') $$, '22023', null, 'ao_no_century: the allocator refuses 1926-01-09 (22023)');
select throws_ok($$ select public._assign_ao_control_no(date '2100-01-01') $$, '22023', null, 'ao_no_century: the allocator refuses 2100-01-01 (22023)');
select throws_ok($$ select pg_temp.fma(pg_temp.mrow(2031, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '1926-01-09'), 'on_duty') $$, '22023', null,
                 'ao_no_century: an AO filed for 1926-01-09 is refused as a whole (22023), not numbered');
-- R1-B9: the old app (deploy overlap) supplies suffix 1 again after the day's first number was issued and its report deleted
insert into t_r values ('k1', pg_temp.fma(pg_temp.mrow(2032, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-23'), 'on_duty'));
reset role;
delete from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'k1');
select set_config('app.ao_issued', '', true);   -- the old app's filing is a LATER transaction: nothing was issued in it (this file runs in one)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('k2', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2033, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-23', '{"ao_control_no":"31-01-23-1"}'), 'expected_status', 'on_duty')));
insert into t_r values ('k3', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2034, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-23', '{"ao_control_no":"31-01-23-9"}'), 'expected_status', 'on_duty')));
reset role;
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'k2')), '31-01-23-2',
          'ao_no_supplied_reuse_replaced: a supplied number at or below the high-water mark (its report was deleted) is replaced by a fresh one');
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'k3')), '31-01-23-9',
          'ao_no_supplied_above_kept: a supplied number above the mark is kept as before');
select is((select last_seq from public.ao_control_no_days where day = '2031-01-23'), 9, 'ao_no_supplied_above_kept: ... and it raised the counter');
-- R1-B8: a report filer (not admin tier) cannot move the owner-only counter with a raw insert
-- #2900 PR 8: no session role holds INSERT on the table any more, so a raw insert is a 42501 before the gate trigger (which now passes every non-session writer) is reached; the counter stays owner-only
-- through the missing privilege, and an administrator's number reaches the counter through gm_file_movement (the supplied-number cases above and below).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by, ao_control_no)
                      values (pg_temp.mid(9910), pg_temp.g(2035), 'on_sick_leave', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-24', 'pending', 'a4a4a4a4-0000-4000-8000-0000000000c1', '31-01-24-99') $$,
                 '42501', 'permission denied for table guard_movement_reports', 'ao_no_filer_denied: a non-admin session role supplying ao_control_no on a raw INSERT is refused 42501 (no table privilege since PR 8)');
reset role;
select is((select count(*)::int from public.ao_control_no_days where day = '2031-01-24'), 0, 'ao_no_filer_denied: the refused insert did not touch the counter');
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by, ao_control_no)
                      values (pg_temp.mid(9911), pg_temp.g(2036), 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000001', '2031-01-25', 'pending', 'a4a4a4a4-0000-4000-8000-0000000000a1', '31-01-25-3') $$,
                 '42501', 'permission denied for table guard_movement_reports', 'ao_no_admin_raw_denied: even an active admin-tier session cannot raw-INSERT a numbered report (42501): gm_file_movement is the path');
select lives_ok($$ select pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2036, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-01-25', '{"ao_control_no":"31-01-25-3"}'), 'expected_status', 'on_duty')) $$,
                'ao_no_admin_allowed: an active admin-tier session may supply ao_control_no through gm_file_movement');
reset role;
select is((select last_seq from public.ao_control_no_days where day = '2031-01-25'), 3, 'ao_no_admin_allowed: ... and the counter observed it');
select ok((select pg_get_triggerdef(t.oid) like '%BEFORE INSERT ON public.guard_movement_reports%WHEN ((new.ao_control_no IS NOT NULL))%'
             from pg_trigger t where t.tgname = 'ao_control_no_days_gate_insert' and t.tgrelid = 'public.guard_movement_reports'::regclass)
          and (select pg_get_triggerdef(t.oid) like '%BEFORE INSERT ON public.guard_movement_reports%WHEN ((new.ao_control_no IS NOT NULL))%'
             from pg_trigger t where t.tgname = 'ao_control_no_days_unreused_insert' and t.tgrelid = 'public.guard_movement_reports'::regclass), 'both insert triggers are BEFORE INSERT with the not-null WHEN');
select ok((select not p.prosecdef from pg_proc p where p.oid = 'public.guard_movement_reports_guard_ao_control_no()'::regprocedure)
          and (select p.prosecdef from pg_proc p where p.oid = 'public.ao_control_no_days_unreused()'::regprocedure), 'the gate is SECURITY INVOKER, the re-use guard SECURITY DEFINER');
select ok(not has_function_privilege('authenticated', 'public.ao_control_no_days_unreused()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.ao_control_no_days_unreused()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.guard_movement_reports_guard_ao_control_no()', 'EXECUTE'), 'the trigger functions are not EXECUTE-able by anon / authenticated');

-- L. round 2 review
-- R2-B3. Failure caught: the allowance for "a number this transaction's allocator issued" was never used up, so inside ONE transaction an admin could file with
-- database numbering, delete that report and insert the same number again: the second row kept a number issued before (a number that exists twice in
-- the history). The first insert consumes the allowance; the same number supplied again is re-numbered.
select pg_temp.mk(n) from generate_series(2037, 2038) n;
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('l1', pg_temp.fma(pg_temp.mrow(2037, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-02-01'), 'on_duty'));
reset role;
delete from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'l1');
-- no set_config here: the very same transaction
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('l2', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2038, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-02-01',
  jsonb_build_object('ao_control_no', (select reply->>'ao_control_no' from t_r where k = 'l1'))), 'expected_status', 'on_duty')));
reset role;
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'l2')), '31-02-01-2',
          'ao_no_issued_consumed (R2-B3): a number the allocator issued, its report deleted, supplied again in the same transaction is replaced by a fresh one');
-- R2-B4. Failure caught: during the deploy overlap the old app logs its own computed number in the guard_movement.create audit event after the database
-- stored another one, so the event named a number that was discarded. The BEFORE INSERT trigger on audit_log rewrites that key to the stored number.
insert into public.audit_log (action, resource_type, resource_id, metadata)
  select 'guard_movement.create', 'guard_movement_report', (reply->>'id'), jsonb_build_object('movement_type', 'assignment_order', 'control_no', '31-02-01-1', 'is_duplicate', false)
    from t_r where k = 'l2';
insert into public.audit_log (action, resource_type, resource_id, metadata)
  select 'guard_movement.update', 'guard_movement_report', (reply->>'id'), jsonb_build_object('control_no', '31-02-01-1') from t_r where k = 'l2';
select is((select metadata->>'control_no' from public.audit_log where action = 'guard_movement.create' and resource_id = (select reply->>'id' from t_r where k = 'l2')), '31-02-01-2',
          'ao_no_audit_event_corrected (R2-B4): the create event names the stored number, not the one the old app computed');
select is((select metadata->>'control_no' from public.audit_log where action = 'guard_movement.update' and resource_id = (select reply->>'id' from t_r where k = 'l2')), '31-02-01-1',
          'ao_no_audit_event_corrected (R2-B4): an event of any other action is stored as given');
-- R3-B2. Failure caught: the renumbered row (l2 above, stored -2) left its replacement number in the transaction's issued list, so after that report was deleted
-- a second report supplying -2 was taken for the allocator's own and kept it: -2 twice in the history. The renumber consumes the allowance too.
select pg_temp.mk(2039);
delete from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'l2');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('l3', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(2039, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-02-01',
  jsonb_build_object('ao_control_no', '31-02-01-2')), 'expected_status', 'on_duty')));
reset role;
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'l3')), '31-02-01-3',
          'ao_no_renumber_consumed (R3-B2): a renumbered row''s replacement, its report deleted, supplied again in the same transaction is replaced by a fresh one');
-- R3-F2. Failure caught: the audit_log trigger must not raise on a resource_id that is not a uuid (a bad cast would block the audit insert of that event).
select lives_ok($$ insert into public.audit_log (action, resource_type, resource_id, metadata)
                     values ('guard_movement.create', 'guard_movement_report', 'not-a-uuid', '{"control_no":"X-9"}') $$,
                'ao_no_audit_event_corrected (R3-F2): a non-uuid resource_id is stored as given and does not raise');
select is((select metadata->>'control_no' from public.audit_log where action = 'guard_movement.create' and resource_id = 'not-a-uuid'), 'X-9', 'ao_no_audit_event_corrected (R3-F2): ... and its control_no is untouched');

-- J. shape: grants, RLS, trigger
select is((select relrowsecurity from pg_class where oid = 'public.ao_control_no_days'::regclass), true, 'the counter table has RLS enabled');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text) from pg_class c, aclexplode(c.relacl) a where c.oid = 'public.ao_control_no_days'::regclass),
          array['postgres'], 'relacl: only the owner holds any privilege on the counter table (service_role included: it bypasses RLS)');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text) from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public._assign_ao_control_no(date)'::regprocedure),
          array['authenticated', 'postgres'], 'proacl: the allocator is owner + authenticated');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid in ('public.ao_control_no_days_observe()'::regprocedure, 'public._seed_ao_control_no_days()'::regprocedure, 'public._ao_control_no_parse(text)'::regprocedure)
              and a.grantee <> p.proowner), 0, 'proacl: the trigger function, the seed and the parse helper have no EXECUTE for anyone but the owner');
select is((select p.prosecdef from pg_proc p where p.oid = 'public._assign_ao_control_no(date)'::regprocedure), true, 'the allocator is SECURITY DEFINER');
select ok((select 'lock_timeout=5s' = any (p.proconfig) and 'search_path=public, pg_temp' = any (p.proconfig) from pg_proc p where p.oid = 'public._assign_ao_control_no(date)'::regprocedure), 'the allocator pins search_path and lock_timeout');
select ok((select pg_get_triggerdef(t.oid) like '%AFTER INSERT OR UPDATE OF ao_control_no ON public.guard_movement_reports%WHEN ((new.ao_control_no IS NOT NULL))%'
             from pg_trigger t where t.tgname = 'ao_control_no_days_observe' and t.tgrelid = 'public.guard_movement_reports'::regclass), 'the observe trigger fires on INSERT / UPDATE OF ao_control_no with a non-null number');
select is((select o_day from public._ao_control_no_parse('31-02-30-1')), null::date, 'the parse helper answers NULL, not an error, for an impossible date');

-- K. applied_seq (20270109100240, R2-B2). Failure caught: "newer live movement" ordering read changed_at (the START of the writing transaction), so two
-- overlapping applications could be ordered backwards and a cancel of the really-older one reverted a guard under a live newer movement. The sequence
-- number is taken at row-write time, under the guard's lock; it must rise with each application and never be settable by a client.
select pg_temp.mk(9001);
select pg_temp.mk(9002);
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, applied_seq) values
  (pg_temp.mid(9001), pg_temp.g(9001), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged', 'a4a4a4a4-0000-4000-8000-0000000000a1', true, 777777),
  (pg_temp.mid(9002), pg_temp.g(9002), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged', 'a4a4a4a4-0000-4000-8000-0000000000a1', true, null),
  (pg_temp.mid(9003), pg_temp.g(9002), 'd4d4d4d4-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-02', 'needs_review', 'a4a4a4a4-0000-4000-8000-0000000000a1', false, 888888);
create temp table t_seq(k text primary key, v bigint);
insert into t_seq select 'ins1', applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001);
insert into t_seq select 'ins2', applied_seq from public.guard_movement_reports where id = pg_temp.mid(9002);
select ok((select v from t_seq where k = 'ins1') is not null and (select v from t_seq where k = 'ins1') <> 777777,
          'applied_seq_insert: an applied insert gets a sequence number; a client-supplied value is discarded');
select ok((select v from t_seq where k = 'ins2') > (select v from t_seq where k = 'ins1'), 'applied_seq_insert: the second application gets a higher number');
select is((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9003)), null::bigint, 'applied_seq_insert: a non-applied insert stores NULL whatever the client sent');
-- #2900 PR 8: a signed-in admin has no table UPDATE any more, so the same attempt is a 42501 and writes nothing (not even the ordinary edit sent with it)
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ update public.guard_movement_reports set applied_seq = 1, notes = 'k-edit' where id = pg_temp.mid(9001) $$,
                 '42501', 'permission denied for table guard_movement_reports', 'applied_seq_client_update_denied: a session UPDATE that carries applied_seq and an ordinary edit is refused 42501 (no table privilege since PR 8)');
reset role;
select is((select notes from public.guard_movement_reports where id = pg_temp.mid(9001)), null, 'applied_seq_client_update_denied: the ordinary edit sent with it was not written either');
-- the stamp trigger is SECURITY DEFINER and judges every writer (the owner, service_role, a DEFINER entry point), so the rule that a written applied_seq is discarded is still proven here, as the owner
update public.guard_movement_reports set applied_seq = 1, notes = 'k-edit' where id = pg_temp.mid(9001);
update public.guard_movement_reports set applied_seq = 2 where id = pg_temp.mid(9003);
select is((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001)), (select v from t_seq where k = 'ins1'), 'applied_seq_client_update: an UPDATE naming applied_seq (owner-run, as a DEFINER writer) cannot change a stamped number');
select is((select notes from public.guard_movement_reports where id = pg_temp.mid(9001)), 'k-edit', 'applied_seq_client_update: the rest of the same UPDATE is written');
select is((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9003)), null::bigint, 'applied_seq_client_update: such an UPDATE cannot give a never-applied row a number');
-- a re-flag (acknowledged -> flagged -> acknowledged) is not a new application
update public.guard_movement_reports set review_status = 'flagged' where id = pg_temp.mid(9001);
update public.guard_movement_reports set review_status = 'acknowledged' where id = pg_temp.mid(9001);
select is((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001)), (select v from t_seq where k = 'ins1'), 'applied_seq_reflag: a re-flag / re-acknowledge keeps the number');
-- back to pending keeps the old number; the next application takes a NEW, higher one; a first application by UPDATE is stamped too
update public.guard_movement_reports set applied_to_status = false, review_status = 'needs_review' where id = pg_temp.mid(9001);
select is((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001)), (select v from t_seq where k = 'ins1'), 'applied_seq_back_to_pending: un-applying does not touch the number');
update public.guard_movement_reports set applied_to_status = true, review_status = 'acknowledged' where id = pg_temp.mid(9001);
update public.guard_movement_reports set applied_to_status = true, review_status = 'acknowledged' where id = pg_temp.mid(9003);
select ok((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001)) > (select v from t_seq where k = 'ins2'), 'applied_seq_reapply: a re-application takes a new number above every earlier one');
select ok((select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9003)) > (select applied_seq from public.guard_movement_reports where id = pg_temp.mid(9001)), 'applied_seq_update_apply: a first application by UPDATE (not-applied -> applied) is stamped, higher again');
-- shape: the trigger function is closed to the session roles and the sequence has no grants
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.guard_movement_reports_stamp_applied_seq()'::regprocedure and a.grantee <> p.proowner), 0, 'applied_seq shape: the trigger function has no EXECUTE for anyone but the owner');
select is((select p.prosecdef from pg_proc p where p.oid = 'public.guard_movement_reports_stamp_applied_seq()'::regprocedure), true, 'applied_seq shape: the trigger function is SECURITY DEFINER');
select is((select count(*)::int from pg_class c, aclexplode(coalesce(c.relacl, acldefault('s', c.relowner))) a
            where c.oid = 'public.guard_movement_apply_seq'::regclass and a.grantee <> c.relowner), 0, 'applied_seq shape: only the owner holds a privilege on the sequence');

-- ===== 11. #2900 PR 5: the Deployment gate on generic filing, the blocking-tag refusal (#3285), the positive input list ================================
-- Fixtures: d2 = Deployment-read-only admin who edits Manhour (classification accounting), d3 = an HR-only editor (restricted from Deployment and Manhour). Restriction rows live in this transaction only.
insert into auth.users (id, email, aud, role) values
  ('a4a4a4a4-0000-4000-8000-0000000000d2', 'pgtap-gmf-manhour-only@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a4a4a4a4-0000-4000-8000-0000000000d3', 'pgtap-gmf-hr-only@pgtap.invalid',      'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a4a4a4a4-0000-4000-8000-0000000000d2';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'],         status = 'active' where id = 'a4a4a4a4-0000-4000-8000-0000000000d3';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('hr', 'deployment', 'write'), ('hr', 'manhour', 'write');
select pg_temp.mk(70, 'on_duty'); select pg_temp.mk(71, 'on_duty'); select pg_temp.mk(72, 'on_duty'); select pg_temp.mk(73, 'on_duty');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000d2","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(70, 'on_sick_leave', p_extra => '{"expected_return":"2026-11-04"}'), 'on_duty') $$, '42501', 'Deployment edit access required',
                 'PR 5: a Deployment-read-only admin (a Manhour-only editor) is refused by generic filing (catches a filing that only checks the admin tier)');
select set_config('request.jwt.claims', '{"sub":"a4a4a4a4-0000-4000-8000-0000000000d3","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(70, 'on_sick_leave', p_extra => '{"expected_return":"2026-11-04"}'), 'on_duty') $$, '42501', 'Deployment edit access required',
                 'PR 5: an HR-only editor is refused by generic filing');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(70)), 0, 'PR 5: the refused filings wrote no movement');

-- #3285: an assignment order for a guard with an unresolved blocking tag is refused with nothing written; resolved, it files; other types are not blocked
insert into public.non_conforming_tags (id, employee_id, label_id, blocks_assignment_orders, tagged_by)
  values ('a4a4a4a4-0000-4000-8000-0000000000f9', pg_temp.g(71), (select id from public.non_conforming_tag_labels order by sort_order, id limit 1), true, 'a4a4a4a4-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(71, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-03'), 'on_duty') $$, '22023', 'blocking_tag',
                 '#3285: an assignment order for a guard with an unresolved blocking tag is refused (catches the single filing never checking the tag the app pre-checks)');
select is(pg_temp.fm(pg_temp.mrow(71, 'on_sick_leave', p_extra => '{"expected_return":"2026-11-05"}'), 'on_duty')->>'status', 'committed',
          '#3285: the tag blocks assignment orders only: a sick leave for the same guard files');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(71) and movement_type = 'assignment_order'), 0, '#3285: the refused assignment order wrote no row');
update public.non_conforming_tags set resolved_at = now(), resolved_by = 'a4a4a4a4-0000-4000-8000-0000000000a1' where id = 'a4a4a4a4-0000-4000-8000-0000000000f9';
set local role authenticated;
select pg_temp.as_admin();
select is(pg_temp.fm(pg_temp.mrow(72, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-03'), 'on_duty')->>'status', 'committed',
          '#3285: a guard with no open blocking tag (the tag resolved or never there) files its assignment order');
select pg_temp.as_admin();
select is(pg_temp.fm(pg_temp.mrow(71, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-04'), 'on_sick_leave')->>'status', 'committed',
          '#3285: the same guard files its assignment order once the tag is resolved');

-- the positive input list and the accepted facts
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(73, 'on_sick_leave', p_extra => '{"expected_return":"2026-11-05","rbtd_leave_type":"sick"}'), 'on_duty') $$, '22023',
                 'gm_file_movement: column "rbtd_leave_type" is not accepted for this movement type', 'PR 5: a real column outside the type''s list is refused (catches a filing that accepts any column)');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(73, 'on_sick_leave', p_extra => jsonb_build_object('expected_return', '2026-11-05', 'photo_urls', (select jsonb_agg('p' || n) from generate_series(1, 51) n))), 'on_duty') $$, '22023',
                 'gm_file_movement: photo_urls must be an array of at most 50 strings', 'PR 5: 51 photo urls are refused');
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(73, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-03', '{"training_warning":{"reason":"x"}}'), 'on_duty') $$, '22023',
                 'gm_file_movement: training_warning must be an object with exactly the 8 snapshot keys, on an assignment order', 'PR 5: a training_warning without the 8 snapshot keys is refused');
reset role;

-- R1-B6: a permanently-out guard takes no assignment order: the locked status is the authority, so a matching expected_status does not let the filing return a resigned guard to duty (the
-- terminal-guard rule of lib/quick-file/available-types.ts, enforced where the status is read under lock); an exit correction for the same guard still files
select pg_temp.mk(2100, 'resigned');
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.fm(pg_temp.mrow(2100, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2026-11-03'), 'resigned') $$, '22023', 'terminal_guard',
                 'R1-B6: an assignment order for a resigned guard is refused (catches a filing that sets a permanently-out guard back to on_duty)');
select is(pg_temp.fm(pg_temp.mrow(2100, 'dismissed', p_extra => '{"exit_sub_reason":"pay"}'), 'resigned')->>'status', 'committed', 'R1-B6: an exit correction for the same resigned guard still files');
reset role;
select is((select status from public.employees where id = pg_temp.g(2100)), 'dismissed', 'R1-B6: ... and the refused assignment order changed nothing (the guard is only as the correction left it)');

-- the input list itself: every listed column exists on the table and none is one the function owns; types that cannot be filed have no list
select is((select count(*)::int from (select unnest(public.gm_input_columns('file', t)) as c from unnest(array['new_guard', 'for_interview', 'for_ojt', 'assignment_order', 'on_educational_leave', 'on_vacation_leave',
            'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave', 'on_emergency_leave', 'on_sick_leave', 'under_investigation', 'suspended', 'awol_confirmed',
            'awol_unverified', 'awol_notice_sent', 'awol_permanent', 'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation', 'on_duty_borrowed', 'backout', 'resigned', 'deceased',
            'dismissed', 'swap_day_off', 'consecutive_day_off']) t) l
           where l.c not in (select a.attname from pg_attribute a where a.attrelid = 'public.guard_movement_reports'::regclass and a.attnum > 0 and not a.attisdropped)), 0,
          'PR 5: every column gm_input_columns lists exists on guard_movement_reports');
select is((select count(*)::int from (select unnest(public.gm_input_columns('file', t)) as c from unnest(array['new_guard', 'for_interview', 'for_ojt', 'assignment_order', 'on_sick_leave', 'resigned', 'on_duty_borrowed']) t) l
           where l.c = any (array['id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status', 'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at',
             'cancelled_by', 'cancel_reason', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id', 'licence_override_reason', 'licence_override_by', 'licence_override_at',
             'applied_seq', 'source_leave_application_id', 'returned_by', 'returned_at', 'rbtd_violation_count', 'rbtd_is_discipline_case'])), 0,
          'PR 5: no list names a column the function owns or derives');
select is(public.gm_input_columns('file', 'request_back_to_duty'), null, 'PR 5: request_back_to_duty has no filing list');
select is(public.gm_input_columns('submit', 'new_guard'), null, 'PR 6: op submit has no list for new_guard (enrolment is not a supervisor submission); the rest of the submit lists are pinned in gm_submit_movement.test.sql');
select is(has_function_privilege('authenticated', 'public._gm_file_movement_core(jsonb)', 'EXECUTE') or has_function_privilege('service_role', 'public._gm_file_movement_core(jsonb)', 'EXECUTE'), false,
          'PR 5: the core is owner-only (no session role can call it around the gate)');

-- #396: every Assignment Order gets a number, whichever way it is stored
select pg_temp.mk(n) from generate_series(9060, 9065) n;
create function pg_temp.ins(n int, p_type text, p_day date) returns void language sql as $f$
  insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, review_status, submitted_by)
  values ((pg_temp.mrow(n, p_type)->>'guard_id')::uuid, p_type, 'd4d4d4d4-0000-4000-8000-000000000002', p_day, 'pending', auth.uid())
$f$;
create function pg_temp.rid(n int) returns uuid language sql as $f$
  select id from public.guard_movement_reports where guard_id = (pg_temp.mrow(n, 'x')->>'guard_id')::uuid
$f$;
create function pg_temp.no(n int) returns text language sql as $f$
  select coalesce(ao_control_no, '-') from public.guard_movement_reports where id = pg_temp.rid(n)
$f$;
select pg_temp.as_admin();
set local role service_role;
select pg_temp.ins(9060, 'assignment_order', '2031-04-01');
reset role;
select is(pg_temp.no(9060), '31-04-01-1', 'ao_every_order: a service-role insert is numbered');
set local role authenticated;
select pg_temp.as_admin();
select is((select count(*)::int from public.bulk_apply_guard_movement(array[(pg_temp.mrow(9061, 'x')->>'guard_id')::uuid, (pg_temp.mrow(9062, 'x')->>'guard_id')::uuid],
             'assignment_order', '2031-04-01', null, 'd4d4d4d4-0000-4000-8000-000000000002', null) where o_applied), 2, 'ao_every_order: bulk apply files both guards');
insert into t_r values ('n3', pg_temp.raw(jsonb_build_object('row', pg_temp.mrow(9063, 'assignment_order', 'd4d4d4d4-0000-4000-8000-000000000002', '2031-04-01'), 'expected_status', 'on_duty')));
select throws_ok($$ select public._next_ao_control_no(date '2031-04-01') $$, '42501', null, 'ao_every_order: even an admin cannot call the ungated allocator core');
reset role;
select is(pg_temp.no(9061) || ' ' || pg_temp.no(9062) || ' ' || pg_temp.no(9063), '31-04-01-2 31-04-01-3 31-04-01-4',
          'ao_every_order: bulk rows and a registry filing that asked for no number get consecutive ones');
select pg_temp.ins(9064, 'on_sick_leave', '2031-04-01');
select pg_temp.ins(9065, 'assignment_order', '1926-04-01');
select is(pg_temp.no(9064) || ' ' || pg_temp.no(9065), '- -', 'ao_every_order: a leave and an out-of-range date are stored without a number, not refused');
set local role authenticated;
select pg_temp.as_admin();
select public.gm_edit_movement(pg_temp.rid(9064), '{"movement_type":"assignment_order"}');
select public.gm_edit_movement(pg_temp.rid(9065), '{"notes":"pgTAP"}');
reset role;
select is(pg_temp.no(9064), '31-04-01-5', 'ao_every_order: a report edited into an Assignment Order is numbered');
select is(pg_temp.no(9065), '-', 'ao_every_order: an edit that changes neither type nor date numbers nothing');
set local role authenticated;
select pg_temp.as_admin();
select public.gm_edit_movement(pg_temp.rid(9064), '{"effective_date":"2031-04-02"}');
select public.gm_edit_movement(pg_temp.rid(9065), '{"effective_date":"2031-04-02"}');
reset role;
select is(pg_temp.no(9064), '31-04-01-5', 'ao_every_order: a changed date keeps the number');
select is(pg_temp.no(9065), '31-04-02-2', 'ao_every_order: correcting an out-of-range date numbers the order (the moved order counts on that day)');

select * from finish();
rollback;
