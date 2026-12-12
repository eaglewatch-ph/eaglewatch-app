-- Proof for the all-or-nothing Guard Movement transition (store-shift follow-ups 4, Task 1), executed as the real session
-- roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261012100000_gm_commit_transition.sql, replaced by 20261108120200_gm_commit_transition_expected_status.sql):
-- public.gm_commit_transition(jsonb), SECURITY INVOKER. Every statement runs as the signed-in caller, so the same RLS that judged the old cookie-client writes judges
-- these: an active admin SUCCEEDS end to end; a non-admin moves nothing (the admin-only UPDATE policy hits 0 rows, which is
-- the optimistic-lock 'conflict'); a forged audit actor is refused by the audit insert policy and rolls everything back.
--
-- The isolated mechanics (rollback on a CHECK violation, linked not_found, unknown keys) are also proven on synthetic tables
-- in scripts/sql-arms/20261012100000-gm-commit-transition.mjs; this file proves the REAL RLS, grants and triggers.
--
-- The last section is migration 20261108120200 (PR 4, #1623): the guard's employees row is locked FIRST for every payload with an
-- employee patch, and the keys employee.expected_status / employee.expected_detachment_id are compared under that lock (null-safe;
-- absent key = no check). The cross-session proofs (a waiting acknowledge, the revert lock order) are
-- scripts/sql-arms/20261108120000-gm-file-movement-race.mjs arms vi, vi-b and vi-c.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create function pg_temp.cs_rv(p jsonb) returns jsonb language plpgsql as $f$   -- gm_revert_movement as the caller, a raise shown as a value
begin
  return public.gm_revert_movement(p);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.cs_rw(p jsonb) returns jsonb language plpgsql as $f$   -- gm_review_movement as the caller, a raise shown as a value
begin
  return public.gm_review_movement(p);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create extension if not exists pgtap with schema extensions;
select plan(306);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; the roles / status below are set by hand.
insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-gm-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000b1', 'pgtap-gm-guard@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000c1', 'pgtap-gm-super@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active', admin_classifications = array['deployment'] where id = 'a1a1a1a1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'],      status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('c3c3c3c3-0000-4000-8000-000000000001', 'pgTAP GM Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000000001', 'pgTAP GM D1', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000002', 'pgTAP GM D2', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');

-- The guard: deployed at D1 now (the AO flipped him there); before the AO he was on leave at D2 (the snapshot to revert to).
insert into public.employees (id, employee_type, status, detachment_id)
values ('e3e3e3e3-0000-4000-8000-000000000001', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');

-- M1: an acknowledged + applied Assignment Order; R1: the Request Back to Duty it closed (back_to_duty, linked to M1).
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status,
   prior_status, prior_detachment_id)
values ('f3f3f3f3-0000-4000-8000-000000000001', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000001',
        'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-10-01', 'acknowledged', true,
        'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
values ('f3f3f3f3-0000-4000-8000-000000000002', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000001',
        'd3d3d3d3-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-09-20', 'back_to_duty',
        'f3f3f3f3-0000-4000-8000-000000000001', null);

-- A second guard with three more movements: M2 pending (acknowledge), M3 pending (duplicate park of M2's tuple), M4 flagged
-- (withdraw); and M5 / R5: an acknowledged AO whose linked RBTD has already moved on (linked not_found).
insert into public.employees (id, employee_type, status, detachment_id)
values ('e3e3e3e3-0000-4000-8000-000000000002', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f3f3f3f3-0000-4000-8000-000000000012', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000002',
   'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-05', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000013', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000002',
   'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-06', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000014', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000002',
   'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-07', 'flagged');
-- Guard 09 (own guard, #2609 PR 3a): M5 / R5 sit on a guard of their own because migration 20270115100300 allows ONE open back-to-duty request
-- per guard, and R5 (approved_back_to_duty) would otherwise be a second open one beside the request guard 01 walks back below.
insert into public.employees (id, employee_type, status, detachment_id)
values ('e3e3e3e3-0000-4000-8000-000000000009', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status)
values ('f3f3f3f3-0000-4000-8000-000000000015', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000009',
        'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-10-02', 'acknowledged', false, null);
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id)
values ('f3f3f3f3-0000-4000-8000-000000000016', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000009',
        'd3d3d3d3-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-09-21', 'approved_back_to_duty',
        'f3f3f3f3-0000-4000-8000-000000000015');

-- ===== shape and grants ====================================================================================================
select has_function('public', 'gm_commit_transition', array['jsonb'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure), false,
          'it is SECURITY INVOKER (RLS of the caller decides)');
select is(has_function_privilege('anon', 'public.gm_commit_transition(jsonb)', 'EXECUTE'), false, 'anon cannot execute');
-- #2900 PR 3 file B: the core is owner-only (the DEFINER entry points gm_revert_movement / gm_review_movement / gm_cancel_loan_safely / gm_return_borrowed reach it as the owner)
select is(has_function_privilege('authenticated', 'public.gm_commit_transition(jsonb)', 'EXECUTE'), false, 'authenticated cannot execute (owner-only core)');
select is(has_function_privilege('service_role', 'public.gm_commit_transition(jsonb)', 'EXECUTE'), false, 'service_role cannot execute (owner-only core)');
select is(has_function_privilege('anon', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE')
          or has_function_privilege('anon', 'public.gm_updatable_columns()', 'EXECUTE'), false, 'anon cannot execute either helper');
select is(has_function_privilege('authenticated', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE')
          or has_function_privilege('service_role', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE'), false,
          'neither authenticated nor service_role can execute gm_apply_update (owner-only since PR 3 file B; the core calls it as the owner)');
select is(has_function_privilege('authenticated', 'public.gm_updatable_columns()', 'EXECUTE'), true,
          'authenticated still executes the read-only allowlist helper gm_updatable_columns (not part of the lock)');
select is(
  (select array_agg(c order by c) from unnest(public.gm_updatable_columns()) c),
  array['applied_to_status','cancel_reason','cancelled_at','cancelled_by','duplicate_of','prior_detachment_id','prior_status',
        'resulting_movement_id','review_status','reviewed_at','reviewer_id','reviewer_notes','withdrawn_at','withdrawn_by','withdrawn_reason'],
  'the allowlist is the 15 columns transitionMovement writes (TS copy GM_UPDATABLE_COLUMNS is pinned to it by the SQL arm)');

-- ===== a non-admin moves NOTHING ===========================================================================================
-- Before PR 3 file B this block drove the INVOKER core as a guard / supervisor and the admin-only RLS refused it (P0002 at the guard row lock / conflict). The core now runs as the owner, so RLS no longer
-- judges the caller there: the same callers, with the same forged payloads, are refused at the gate of the entry point that replaced it (treatment (b) of the PR 3 conversion).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged","to_status":"cancelled",
     "update":{"review_status":"cancelled","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000b1"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000001","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
     "linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000b1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"42501"}'::jsonb, 'a guard-role caller with an employee patch is refused 42501 at the revert entry point gate (it was P0002 at the guard row lock under RLS), not a write');
reset role;
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000001'),
          'acknowledged', 'guard: the movement did not move');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000001'), 'on_duty', 'guard: the employee is untouched');
select is((select count(*)::int from public.guard_movement_transition_audit), 0, 'guard: no audit row written');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged","to_status":"cancelled",
     "update":{"review_status":"cancelled"},"employee":null,"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000c1","actor_role":"supervisor","reason":null}}'::jsonb),
  '{"sqlstate":"42501"}'::jsonb, 'a supervisor-role caller is refused 42501 at the revert entry point gate too (it was a conflict under RLS)');
reset role;
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000001'),
          'acknowledged', 'supervisor: the movement did not move');

-- ===== no session reaches the core directly: anon, a guard, a supervisor and the service role are all refused ==============
set local role anon;
select throws_ok(
  $$ select public.gm_commit_transition('{}'::jsonb) $$, '42501', null, 'anon: permission denied for function gm_commit_transition');
reset role;
set local role authenticated;
select throws_ok(
  $$ select public.gm_commit_transition('{}'::jsonb) $$, '42501', null, 'authenticated: permission denied for function gm_commit_transition (the audit-forging path of #3148)');
select throws_ok(
  $$ select public.gm_apply_update('f3f3f3f3-0000-4000-8000-000000000001', 'acknowledged', '{"reviewer_notes":"x"}'::jsonb) $$, '42501', null, 'authenticated: permission denied for function gm_apply_update');
select throws_ok(
  $$ select public.gm_commit_revert_checked('{}'::jsonb) $$, '42501', null, 'authenticated: permission denied for function gm_commit_revert_checked');
reset role;
set local role service_role;
select throws_ok(
  $$ select public.gm_commit_transition('{}'::jsonb) $$, '42501', null, 'service_role: permission denied for function gm_commit_transition (the cron paths call the DEFINER functions instead)');
reset role;

-- ===== an active admin: refusals leave NOTHING behind ======================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- a stale `from` => conflict, no write
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"pending",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000001","status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"pending","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"conflict"}'::jsonb, 'admin, stale from: conflict');

-- an unknown column in the update => 22023 before any write
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged",
       "update":{"review_status":"cancelled","submitted_by":"a1a1a1a1-0000-4000-8000-0000000000b1"},"employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'admin, unknown update column: refused (22023)');

-- the helper called DIRECTLY (it is executable by authenticated, so it must refuse on its own): a column outside the allowlist
select throws_ok(
  $$ select pg_temp.core_au('f3f3f3f3-0000-4000-8000-000000000001', 'acknowledged', '{"x":1}'::jsonb) $$,
  '22023', null, 'admin, gm_apply_update called directly with a key outside the allowlist: refused (22023)');

-- the employee write fails (a guard that does not exist => 0 rows) => the whole call rolls back
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000ff","status":"on_sick_leave"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'P0002', null, 'admin, employee write hits 0 rows: the call raises');

-- a forged audit actor: treatment (b). The core now runs as the owner, so the audit insert policy no longer judges it; the entry point refuses a caller-supplied audit / update / employee / linked
-- object outright (22023, nothing written): gm_revert_movement.test.sql 'a caller-supplied audit object is refused' (forged actor_id) and 'update / employee / linked payloads are refused'.
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged","to_status":"cancelled",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000001","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000b1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'admin, forged audit actor: refused 22023 by the entry point (it was refused by RLS at the audit insert)');

select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000001'),
          'acknowledged', 'after every refusal the movement is still acknowledged');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000001'), 'on_duty',
          'after every refusal the employee is untouched');
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000002'),
          'back_to_duty', 'after every refusal the linked RBTD is untouched');
select is((select count(*)::int from public.guard_movement_transition_audit), 0, 'after every refusal no audit row exists');

-- ===== an active admin SUCCEEDS end to end: AO cancel + employee revert + linked RBTD walk-back + both audit rows ==========
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-10-12T01:00:00Z","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000001","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
     "linked":{"id":"f3f3f3f3-0000-4000-8000-000000000002",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"committed","linked":"updated"}'::jsonb, 'admin: committed, linked updated');
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000001'),
          'cancelled', 'admin: the movement is cancelled');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000001' $$,
  $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::text) $$,
  'admin: the employee is reverted to the snapshot (status + detachment)');
select results_eq(
  $$ select review_status, prior_status, resulting_movement_id is null from public.guard_movement_reports
      where id = 'f3f3f3f3-0000-4000-8000-000000000002' $$,
  $$ values ('approved_back_to_duty'::text, 'on_sick_leave'::text, true) $$,
  'admin: the linked RBTD is walked back, prior_status set, the AO link cleared');
select is((select count(*)::int from public.guard_movement_transition_audit), 2, 'admin: both audit rows written in the same transaction');
select results_eq(
  $$ select movement_id::text, to_status from public.guard_movement_transition_audit order by to_status $$,
  $$ values ('f3f3f3f3-0000-4000-8000-000000000002'::text, 'approved_back_to_duty'::text),
            ('f3f3f3f3-0000-4000-8000-000000000001'::text, 'cancelled'::text) $$,
  'admin: one audit row per movement with the right edge');

-- a second AO-cancel replay finds the RBTD no longer back_to_duty: conflict on the parent (already cancelled), nothing more
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000001","from":"acknowledged",
     "update":{"review_status":"cancelled"},"employee":null,"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'conflict', 'admin: replaying the same transition is a conflict, not a second write');
select is((select count(*)::int from public.guard_movement_transition_audit), 2, 'admin: the replay wrote no extra audit row');

-- ===== real-schema value checks per transition kind (admin) ================================================================
-- acknowledge: the snapshot + reviewer stamp + applied flag land, the employee is flipped, the audit row says acknowledged
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000012","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T02:00:00Z",
               "prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","applied_to_status":true},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000002","status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"committed","linked":null}'::jsonb, 'acknowledge: committed');
select results_eq(
  $$ select review_status, applied_to_status, prior_status, prior_detachment_id::text, reviewer_id::text, reviewed_at is not null
       from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000012' $$,
  $$ values ('acknowledged'::text, true, 'on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::text,
             'a1a1a1a1-0000-4000-8000-0000000000a1'::text, true) $$,
  'acknowledge: review_status, applied_to_status, prior snapshot, reviewer_id and reviewed_at are stored');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000002' $$,
  $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::text) $$,
  'acknowledge: the employee status is flipped, the detachment (not in the patch) is kept');

-- duplicate park: needs_review, duplicate_of + the auto note, NOT applied, no employee patch, audit says needs_review
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000013","from":"pending",
     "update":{"review_status":"needs_review","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T02:05:00Z",
               "applied_to_status":false,"duplicate_of":"f3f3f3f3-0000-4000-8000-000000000012","reviewer_notes":"auto-flagged duplicate"},
     "employee":null,"linked":null,
     "audit":{"from_status":"pending","to_status":"needs_review","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'duplicate park: committed');
select results_eq(
  $$ select review_status, applied_to_status, duplicate_of::text, reviewer_notes from public.guard_movement_reports
      where id = 'f3f3f3f3-0000-4000-8000-000000000013' $$,
  $$ values ('needs_review'::text, false, 'f3f3f3f3-0000-4000-8000-000000000012'::text, 'auto-flagged duplicate'::text) $$,
  'duplicate park: needs_review, applied_to_status false, duplicate_of and the note are stored');
select is((select to_status from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-000000000013'),
          'needs_review', 'duplicate park: the audit row records the row''s ACTUAL new state');

-- withdraw: withdrawn_at / by / reason stored
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000014","from":"flagged",
     "update":{"review_status":"withdrawn","withdrawn_at":"2026-10-12T02:10:00Z","withdrawn_by":"a1a1a1a1-0000-4000-8000-0000000000a1","withdrawn_reason":"filed by mistake"},
     "employee":null,"linked":null,
     "audit":{"from_status":"flagged","to_status":"withdrawn","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"filed by mistake"}}'::jsonb))->>'status',
  'committed', 'withdraw: committed');
select results_eq(
  $$ select review_status, withdrawn_at is not null, withdrawn_by::text, withdrawn_reason from public.guard_movement_reports
      where id = 'f3f3f3f3-0000-4000-8000-000000000014' $$,
  $$ values ('withdrawn'::text, true, 'a1a1a1a1-0000-4000-8000-0000000000a1'::text, 'filed by mistake'::text) $$,
  'withdraw: withdrawn_at, withdrawn_by and withdrawn_reason are stored');

-- linked not_found: the AO commits, its linked RBTD already moved on -> untouched, NO audit row for it
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000015","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-10-12T02:15:00Z","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":null,
     "linked":{"id":"f3f3f3f3-0000-4000-8000-000000000016",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"committed","linked":"not_found"}'::jsonb, 'linked not_found: the parent commits, the walk-back reports not_found');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-000000000016'),
          0, 'linked not_found: NO audit row for the linked RBTD');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-000000000015'),
          1, 'linked not_found: the parent''s audit row is written');
select is((select resulting_movement_id::text from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000016'),
          'f3f3f3f3-0000-4000-8000-000000000015', 'linked not_found: the already-moved RBTD is not written');

-- ===== migration 20261108120200: the guard row lock first, the stale-guard compares, lock_timeout =============================
reset role;

-- fixtures. Guards 03-08 start on_duty at D1 (05 with NO detachment); each has one pending sick-leave movement (M21-M28). M30 is an
-- acknowledged + applied leave of guard 03 (the revert-shaped payload below).
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-000000000003', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'), ('e3e3e3e3-0000-4000-8000-000000000004', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'), ('e3e3e3e3-0000-4000-8000-000000000005', 'guard', 'on_duty', null),
  ('e3e3e3e3-0000-4000-8000-000000000006', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'), ('e3e3e3e3-0000-4000-8000-000000000007', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'), ('e3e3e3e3-0000-4000-8000-000000000008', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f3f3f3f3-0000-4000-8000-000000000021', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000003', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000022', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000004', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000025', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000005', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000026', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000006', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000027', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000007', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending'),
  ('f3f3f3f3-0000-4000-8000-000000000028', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000008', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-10', 'pending');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status)
values ('f3f3f3f3-0000-4000-8000-000000000030', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-000000000003', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_vacation_leave', '2026-10-09', 'acknowledged', true, 'on_duty');

-- ---- the function as built ----
select is((select array_agg(c order by c) from unnest((select proconfig from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure)) c),
          array['lock_timeout=5s', 'search_path=public, pg_temp'],
          'proconfig carries BOTH SET clauses: lock_timeout=5s and search_path=public, pg_temp (hard rule h33)');
select is((select count(*)::int from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.gm_commit_transition(jsonb)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
          0,
          'the ACL is owner-only: no EXECUTE grantee besides the owner (no PUBLIC, no anon, no authenticated, no service_role)');
select ok(position('FROM public.employees e WHERE e.id = (v_emp->>''id'')::uuid FOR UPDATE' in prosrc) > 0
          and position('FROM public.employees e WHERE e.id = (v_emp->>''id'')::uuid FOR UPDATE' in prosrc) < position('gm_apply_update(' in prosrc),
          'the guard''s employees FOR UPDATE comes BEFORE the first gm_apply_update( call (employees -> movement lock order)')
  from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure;
select ok(prosrc like '%expected_status%' and prosrc like '%expected_detachment_id%',
          'the body knows both employee.expected_status and employee.expected_detachment_id')
  from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure;

-- ---- status moved: conflict, nothing written, and the row lock WAS taken (FOR UPDATE, seen with pgrowlocks) before the compare ----
create extension if not exists pgrowlocks with schema extensions;
select is((select coalesce(bool_or('For Update' = any (l.modes)), false) from extensions.pgrowlocks('public.employees') l
             where l.locked_row = (select ctid from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000003')), false, 'guard 03: no FOR UPDATE lock on the row before the call (the inserts took only a FOR KEY SHARE), so the check below can fail');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000021","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_vacation_leave","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000003","status":"on_sick_leave","expected_status":"on_vacation_leave","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"conflict","reason":"guard_status","current_status":"on_duty","current_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"}'::jsonb, 'status moved (the caller read on_vacation_leave, the guard is on_duty): conflict with reason, current_status and current_detachment_id');
reset role;
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000021'), 'pending', 'status conflict: the movement is still pending');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-000000000021'), 0, 'status conflict: no transition-audit row');
select results_eq($$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000003' $$, $$ values ('on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::text) $$, 'status conflict: the employee is unchanged');
select is((select coalesce(bool_or('For Update' = any (l.modes)), false) from extensions.pgrowlocks('public.employees') l
             where l.locked_row = (select ctid from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000003')), true, 'status conflict: the guard row was locked FOR UPDATE before the compare answered (the lock precedes everything else)');

-- ---- SAME status, DIFFERENT detachment (an Assignment Order moved the guard only): conflict; the matching pair is the CONTROL ----
update public.employees set detachment_id = 'd3d3d3d3-0000-4000-8000-000000000002' where id = 'e3e3e3e3-0000-4000-8000-000000000004';   -- the AO-shaped move: status stays on_duty
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000022","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000004","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"conflict","reason":"guard_status","current_status":"on_duty","current_detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"}'::jsonb, 'detachment-only move (status matches, detachment differs): conflict, current_detachment_id is the new one');
reset role;
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000022'), 'pending', 'detachment conflict: the movement is still pending');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-000000000022'), 0, 'detachment conflict: no transition-audit row');
select results_eq($$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000004' $$, $$ values ('on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::text) $$, 'detachment conflict: the employee is unchanged');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000022","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000004","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'CONTROL: the matching pair (on_duty, D2) on the same movement commits');
reset role;
select results_eq($$ select review_status, applied_to_status, prior_status, prior_detachment_id::text from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000022' $$, $$ values ('acknowledged'::text, true, 'on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::text) $$,
  'CONTROL: the movement stores prior_status on_duty and prior_detachment_id D2 (the true prior, not the stale D1)');
select results_eq($$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000004' $$, $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::text) $$, 'CONTROL: the employee is flipped and its detachment kept');

-- ---- null safety (IS DISTINCT FROM both ways) ----
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000025","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":null},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000005","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"conflict","reason":"guard_status","current_status":"on_duty","current_detachment_id":null}'::jsonb, 'a guard with NO detachment conflicts with an expected uuid (current_detachment_id is JSON null)');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000025","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":null},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000005","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":null},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'a guard with NO detachment matches an expected JSON null and commits');
select is(
  pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000026","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000006","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":null},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"status":"conflict","reason":"guard_status","current_status":"on_duty","current_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"}'::jsonb, 'a guard AT a detachment conflicts with an expected JSON null');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000026'), (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000006') $$,
  $$ values ('pending'::text, 'on_duty'::text) $$, 'null conflict: the movement is still pending and the guard still on_duty');

-- ---- key absent = no check (an older client, revert patches and cron paths send none) ----
update public.employees set detachment_id = 'd3d3d3d3-0000-4000-8000-000000000002' where id = 'e3e3e3e3-0000-4000-8000-000000000008';   -- guard 08 moved to D2 after the (stale) read
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000027","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000007","status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'no expected keys at all: no optimistic-lock compare, it commits (R6-B1: the stored prior must still equal the locked guard status)');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000028","from":"pending",
     "update":{"review_status":"acknowledged","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-10-12T03:00:00Z","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000008","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'only expected_status (matching) while the detachment moved: key absent = no check for that key, it commits');
reset role;
select results_eq($$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000007' $$, $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::text) $$, 'no expected keys: the guard was flipped');
select results_eq($$ select status, detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-000000000008' $$, $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::text) $$, 'status-only compare: the guard was flipped, its moved detachment kept');

-- ---- refusals: nothing is written ----
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000030","from":"acknowledged",
       "update":{"review_status":"cancelled","cancelled_at":"2026-10-12T03:10:00Z","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000a1","cancel_reason":null},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000ff","status":"on_duty"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'P0002', null, 'a REVERT whose guard row is missing raises P0002 before any write (the lock comes first for reverts too)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000021","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000ff","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'P0002', null, 'a missing guard with the expected keys present: P0002, not a conflict');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000021","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000003","status":"on_sick_leave","expected_status":"on_duty","roles":["admin"]},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'an unknown employee key is still refused (22023) even next to the new keys');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-000000000021","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-000000000003","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"not-a-uuid"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22P02', null, 'a malformed expected_detachment_id raises 22P02 before any write');
reset role;
select results_eq(
  $$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000030'),
            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-000000000021'),
            (select count(*)::int from public.guard_movement_transition_audit where movement_id in ('f3f3f3f3-0000-4000-8000-000000000030', 'f3f3f3f3-0000-4000-8000-000000000021')) $$,
  $$ values ('acknowledged'::text, 'pending'::text, 0) $$,
  'after every refusal: M30 still acknowledged, M21 still pending, no audit row for either');

-- ===== closed-store guard (issue #1778, PR 3a; migration 20261111210000_gm_closed_store_conflict.sql) ==========================
-- gm_commit_transition asks public.gm_closed_store_conflict() under the guard's row lock, BEFORE any write, whenever the employee patch
-- would NEWLY put a not-permanently-out guard on a terminated store ("newly": the resulting store differs from the current one, or the
-- current status is permanent-out). A hit is a refusal reply {status:'conflict', reason:'store_closed', detachment_id, detachment_name,
-- end_date} with nothing written. The payload flag employee.unassign_if_store_closed (honored ONLY on a reverting transition) writes the
-- planned status with detachment_id = NULL instead and adds store_closed_unassigned to the committed reply.
-- Fixture ids live in the 1000+ / 2000+ / 3000+ ranges so they cannot collide with the sections above.
create temp table t_cs(k text primary key, reply jsonb);
grant all on t_cs to authenticated;

create function pg_temp.cs_g(n int) returns uuid language sql immutable as $f$ select ('e3e3e3e3-0000-4000-8000-' || lpad((1000 + n)::text, 12, '0'))::uuid $f$;   -- a guard
create function pg_temp.cs_m(n int) returns uuid language sql immutable as $f$ select ('f3f3f3f3-0000-4000-8000-' || lpad((2000 + n)::text, 12, '0'))::uuid $f$;   -- a movement
create function pg_temp.cs_s(p_label text) returns uuid language sql immutable as $f$
  select case p_label when 'open'    then 'd3d3d3d3-0000-4000-8000-000000003001'::uuid
                      when 'closed'  then 'd3d3d3d3-0000-4000-8000-000000003002'::uuid
                      when 'undated' then 'd3d3d3d3-0000-4000-8000-000000003003'::uuid
                      when 'home2'   then 'd3d3d3d3-0000-4000-8000-000000003004'::uuid
                      when 'unknown' then 'd3d3d3d3-0000-4000-8000-0000000030ee'::uuid end
$f$;
create function pg_temp.cs_lbl(p_id uuid) returns text language sql immutable as $f$
  select coalesce((select l from (values ('d3d3d3d3-0000-4000-8000-000000003001'::uuid, 'open'), ('d3d3d3d3-0000-4000-8000-000000003002', 'closed'),
                                         ('d3d3d3d3-0000-4000-8000-000000003003', 'undated'), ('d3d3d3d3-0000-4000-8000-000000003004', 'home2')) v(i, l)
                   where v.i = p_id), '-')
$f$;

insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000003001', 'pgTAP GM CS Open',    'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000003004', 'pgTAP GM CS Home2',   'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000003003', 'pgTAP GM CS Undated', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');
-- S_closed through the normal DATED path (an insert with an end_date; the termination trigger demands one)
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d3d3d3d3-0000-4000-8000-000000003002', 'pgTAP GM CS Closed', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');
-- S_closed_undated: a legacy undated termination, made through the termination trigger's own restore escape hatch (an active store going
-- to terminated with eaglewatch.restore_undated on) instead of plan A2's DISABLE TRIGGER, which would take an ACCESS EXCLUSIVE lock
-- on detachments on the shared stack. The state is identical.
select set_config('eaglewatch.restore_undated', 'on', true);
update public.detachments set status = 'terminated', end_date = null where id = 'd3d3d3d3-0000-4000-8000-000000003003';
select set_config('eaglewatch.restore_undated', 'off', true);

create function pg_temp.cs_mkg(n int, p_status text, p_store text) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.cs_g(n), 'guard', p_status, pg_temp.cs_s(p_store))
$f$;
-- one movement m of guard g (the movement's own store, and the prior snapshot when p_prior_status is given)
create function pg_temp.cs_mkm(n int, p_g int, p_type text, p_rs text, p_store text, p_prior_status text default null, p_prior_store text default null)
returns void language sql as $f$
  insert into public.guard_movement_reports
    (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
  values (pg_temp.cs_m(n), 'a1a1a1a1-0000-4000-8000-0000000000a1', pg_temp.cs_g(p_g), pg_temp.cs_s(p_store), p_type, '2026-10-01', p_rs,
          p_prior_status is not null, p_prior_status, pg_temp.cs_s(p_prior_store))
$f$;
-- a payload of the shape the app sends. p_det: 'absent' (no key) | 'null' (JSON null) | a store label. p_flag: 'absent' | raw JSON text.
create function pg_temp.cs_pl(p_m int, p_from text, p_to text, p_g int, p_status text, p_det text default 'absent', p_flag text default 'absent',
                              p_linked jsonb default null, p_emp_extra jsonb default '{}'::jsonb, p_upd jsonb default '{}'::jsonb)
returns jsonb language sql as $f$
  select jsonb_build_object('id', pg_temp.cs_m(p_m), 'from', p_from,
    'update', jsonb_build_object('review_status', p_to) || p_upd,
    'employee', jsonb_build_object('id', pg_temp.cs_g(p_g), 'status', p_status)
        || case p_det when 'absent' then '{}'::jsonb when 'null' then '{"detachment_id":null}'::jsonb
                      else jsonb_build_object('detachment_id', pg_temp.cs_s(p_det)) end
        || case p_flag when 'absent' then '{}'::jsonb else jsonb_build_object('unassign_if_store_closed', p_flag::jsonb) end
        || p_emp_extra,
    'linked', p_linked,
    'audit', jsonb_build_object('from_status', p_from, 'to_status', p_to, 'actor_id', 'a1a1a1a1-0000-4000-8000-0000000000a1',
                                'actor_role', 'admin', 'reason', null))
$f$;
create function pg_temp.cs_lk(p_m int) returns jsonb language sql as $f$   -- the linked RBTD walk-back
  select jsonb_build_object('id', pg_temp.cs_m(p_m), 'update', jsonb_build_object('review_status', 'approved_back_to_duty'),
    'audit', jsonb_build_object('from_status', 'back_to_duty', 'to_status', 'approved_back_to_duty',
                                'actor_id', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', null))
$f$;
-- the RPC / the helper, wrapped so a raise shows as a value ({"sqlstate": ...}) and rolls back its own writes
create function pg_temp.cs_ct(p jsonb) returns jsonb language plpgsql as $f$
begin
  return pg_temp.core_ct(p);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.cs_h(p_cs text, p_cd uuid, p_ns text, p_nd uuid) returns jsonb language plpgsql as $f$
begin
  return public.gm_closed_store_conflict(p_cs, p_cd, p_ns, p_nd);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
-- 'movement review_status|guard status|guard store label|transition-audit rows of the movement'
create function pg_temp.cs_st(p_m int, p_g int) returns text language sql as $f$
  select (select review_status from public.guard_movement_reports where id = pg_temp.cs_m(p_m)) || '|'
      || (select status from public.employees where id = pg_temp.cs_g(p_g)) || '|'
      || pg_temp.cs_lbl((select detachment_id from public.employees where id = pg_temp.cs_g(p_g))) || '|'
      || (select count(*) from public.guard_movement_transition_audit where movement_id = pg_temp.cs_m(p_m))::text
$f$;
-- the exact refusal reply for a store label
create function pg_temp.cs_refused(p_store text) returns jsonb language sql as $f$
  select jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', pg_temp.cs_s(p_store),
    'detachment_name', case p_store when 'closed' then 'pgTAP GM CS Closed' when 'undated' then 'pgTAP GM CS Undated' end,
    'end_date', case p_store when 'closed' then to_jsonb('2026-10-31'::text) else 'null'::jsonb end)
$f$;
create function pg_temp.cs_upd(p_g int) returns int language plpgsql as $f$   -- rows a plain employees UPDATE reaches for the current role
declare n int;
begin
  update public.employees set status = status where id = pg_temp.cs_g(p_g);
  get diagnostics n = row_count;
  return n;
end $f$;

-- ---- fixtures: one guard per case (g<n>), movements m<n> -------------------------------------------------------------------
select pg_temp.cs_mkg(1, 'on_duty', 'open');   select pg_temp.cs_mkm(1, 1, 'assignment_order', 'deployed', 'closed', 'on_duty', 'closed');     -- 1 deployed AO cancel
select pg_temp.cs_mkg(2, 'on_duty', 'open');   select pg_temp.cs_mkm(2, 2, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed');  -- 2 AO cancel + linked RBTD
select pg_temp.cs_mkm(3, 2, 'request_back_to_duty', 'back_to_duty', 'closed');
update public.guard_movement_reports set resulting_movement_id = pg_temp.cs_m(2) where id = pg_temp.cs_m(3);
select pg_temp.cs_mkg(3, 'on_duty', 'open');   select pg_temp.cs_mkm(4, 3, 'on_duty_borrowed', 'borrowed', 'closed', 'on_duty', 'closed');    -- 3 loan, stale write-back
select pg_temp.cs_mkg(4, 'resigned', 'closed');  select pg_temp.cs_mkm(5, 4, 'resigned', 'acknowledged', 'closed', 'on_duty', 'closed');       -- 4 LEGACY resigned on S_closed (inserted, the lifecycle trigger is AFTER UPDATE only)
select pg_temp.cs_mkg(5, 'resigned', 'undated'); select pg_temp.cs_mkm(6, 5, 'resigned', 'acknowledged', 'undated', 'on_duty', 'undated');     -- 5 same on the undated store
select pg_temp.cs_mkg(6, 'on_duty', 'closed');                                                                                                 -- 6 normal path: flipped to resigned below
select pg_temp.cs_mkg(7, 'on_duty', 'open');   select pg_temp.cs_mkm(8, 7, 'assignment_order', 'acknowledged', 'home2', 'on_duty', 'home2');    -- 7a revert onto an open store
select pg_temp.cs_mkg(8, 'on_duty', 'open');   select pg_temp.cs_mkm(9, 8, 'assignment_order', 'acknowledged', 'closed', 'resigned', 'closed');  -- 7b revert to a permanent-out status (R7-B3: the patch is the stored prior_status)
select pg_temp.cs_mkg(9, 'on_duty', 'open');   select pg_temp.cs_mkm(10, 9, 'assignment_order', 'acknowledged', 'closed', 'on_duty', null); -- 7c revert with NULL store (R7-B3: the stored prior_detachment_id is NULL, as the patch)
select pg_temp.cs_mkg(10, 'on_duty', 'closed'); select pg_temp.cs_mkm(11, 10, 'on_sick_leave', 'pending', 'closed');                          -- 7d leave acknowledgment for a guard already on S_closed
select pg_temp.cs_mkg(11, 'borrowed', 'closed'); select pg_temp.cs_mkm(12, 11, 'on_duty_borrowed', 'borrowed', 'closed', 'on_duty', 'closed');  -- 7e loan undo, store unchanged
select pg_temp.cs_mkg(12, 'on_duty', 'open');  select pg_temp.cs_mkm(13, 12, 'assignment_order', 'acknowledged', 'open', 'on_duty', 'open');    -- 8 unknown detachment through the RPC
select pg_temp.cs_mkg(13, 'on_duty', 'open');  select pg_temp.cs_mkm(14, 13, 'assignment_order', 'pending', 'closed');                        -- 9a apply: acknowledge
select pg_temp.cs_mkg(14, 'on_duty', 'open');  select pg_temp.cs_mkm(15, 14, 'assignment_order', 'pending', 'closed');                        -- 9b apply: flag
select pg_temp.cs_mkg(15, 'on_duty', 'open');  select pg_temp.cs_mkm(16, 15, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 10a confirmed AO cancel + linked RBTD
select pg_temp.cs_mkm(17, 15, 'request_back_to_duty', 'back_to_duty', 'closed');
update public.guard_movement_reports set resulting_movement_id = pg_temp.cs_m(16) where id = pg_temp.cs_m(17);
select pg_temp.cs_mkg(16, 'resigned', 'closed'); select pg_temp.cs_mkm(18, 16, 'resigned', 'acknowledged', 'closed', 'on_duty', 'closed');      -- 10b confirmed resignation undo
select pg_temp.cs_mkg(17, 'on_duty', 'open');  select pg_temp.cs_mkm(19, 17, 'assignment_order', 'acknowledged', 'home2', 'on_duty', 'home2');   -- 10c flag on a non-conflicting revert
select pg_temp.cs_mkg(18, 'on_duty', 'open');  select pg_temp.cs_mkm(20, 18, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 10d flag "maybe"
select pg_temp.cs_mkg(19, 'on_duty', 'open');  select pg_temp.cs_mkm(21, 19, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 10e unknown key
select pg_temp.cs_mkg(20, 'on_duty', 'open');  select pg_temp.cs_mkm(22, 20, 'assignment_order', 'pending', 'closed');                        -- 10f flag on an acknowledge
select pg_temp.cs_mkg(21, 'on_duty', 'open');  select pg_temp.cs_mkm(23, 21, 'assignment_order', 'pending', 'closed');                        -- 10g flag on a flag
select pg_temp.cs_mkg(22, 'on_duty', 'open');  select pg_temp.cs_mkm(24, 22, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 10h flag false
select pg_temp.cs_mkg(23, 'on_duty', 'open');  select pg_temp.cs_mkm(25, 23, 'on_sick_leave', 'pending', 'closed');                           -- 11a precedence
select pg_temp.cs_mkg(24, 'resigned', 'closed'); select pg_temp.cs_mkm(26, 24, 'resigned', 'acknowledged', 'closed', 'on_duty', 'closed');      -- 11b no employee patch
select pg_temp.cs_mkg(25, 'on_duty', 'open');  select pg_temp.cs_mkm(27, 25, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 12 supervisor
select pg_temp.cs_mkg(26, 'on_duty', 'open');  select pg_temp.cs_mkm(28, 26, 'assignment_order', 'acknowledged', 'closed', 'on_duty', 'closed'); -- 10i notes-only update + flag (R1-B3)

-- ---- refused, nothing written (admin, real role) ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values
  ('ao',       pg_temp.cs_ct(pg_temp.cs_pl(1, 'deployed', 'cancelled', 1, 'on_duty', 'closed'))),
  ('ao_link',  pg_temp.cs_ct(pg_temp.cs_pl(2, 'acknowledged', 'cancelled', 2, 'on_duty', 'closed', p_linked => pg_temp.cs_lk(3)))),
  ('loan',     pg_temp.cs_ct(pg_temp.cs_pl(4, 'borrowed', 'cancelled', 3, 'on_duty', 'closed'))),
  ('resign',   pg_temp.cs_ct(pg_temp.cs_pl(5, 'acknowledged', 'cancelled', 4, 'on_duty'))),
  ('undated',  pg_temp.cs_ct(pg_temp.cs_pl(6, 'acknowledged', 'cancelled', 5, 'on_duty'))),
  ('ack',      pg_temp.cs_ct(pg_temp.cs_pl(14, 'pending', 'acknowledged', 13, 'on_duty', 'closed',
                                          p_emp_extra => '{"expected_status":"on_duty"}'::jsonb,
                                          p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty')))),
  ('flag',     pg_temp.cs_ct(pg_temp.cs_pl(15, 'pending', 'flagged', 14, 'on_duty', 'closed',
                                          p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty')))),
  ('fl_ack',   pg_temp.cs_ct(pg_temp.cs_pl(22, 'pending', 'acknowledged', 20, 'on_duty', 'closed', 'true',
                                          p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty')))),
  ('fl_flag',  pg_temp.cs_ct(pg_temp.cs_pl(23, 'pending', 'flagged', 21, 'on_duty', 'closed', 'true',
                                          p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty')))),
  ('fl_false', pg_temp.cs_ct(pg_temp.cs_pl(24, 'acknowledged', 'cancelled', 22, 'on_duty', 'closed', 'false'))),
  -- R1-B3: an update WITHOUT review_status (a notes-only edit) leaves the target status NULL; the flag must not fail open on it
  ('fl_notes', pg_temp.cs_ct((pg_temp.cs_pl(28, 'acknowledged', 'cancelled', 26, 'on_duty', 'closed', 'true') #- '{update,review_status}')
                                  || jsonb_build_object('update', jsonb_build_object('reviewer_notes', 'x'))));
reset role;

select is((select reply from t_cs where k = 'ao'), pg_temp.cs_refused('closed'), 'deployed AO cancel onto S_closed: refused with the store named');
select is(pg_temp.cs_st(1, 1), 'deployed|on_duty|open|0', 'deployed AO cancel refused: the movement, the guard and the audit table are untouched');
select is((select reply from t_cs where k = 'ao_link'), pg_temp.cs_refused('closed'), 'AO cancel with a linked RBTD onto S_closed: refused');
select is(pg_temp.cs_st(2, 2), 'acknowledged|on_duty|open|0', 'linked refusal: the AO and the guard are untouched, no audit row');
select is((select review_status || '/' || (select count(*) from public.guard_movement_transition_audit where movement_id = pg_temp.cs_m(3))::text
             from public.guard_movement_reports where id = pg_temp.cs_m(3)), 'back_to_duty/0',
          'linked refusal: the RBTD walk-back was NOT applied (still back_to_duty, no audit row)');
select is((select reply from t_cs where k = 'loan'), pg_temp.cs_refused('closed'), 'borrowed -> cancelled stale write-back onto S_closed: refused');
select is(pg_temp.cs_st(4, 3), 'borrowed|on_duty|open|0', 'loan refusal: nothing written');
select is((select reply from t_cs where k = 'resign'), pg_temp.cs_refused('closed'),
          'resignation undo for a LEGACY resigned guard still on S_closed (patch {status:on_duty}): refused, the current-status arm');
select is(pg_temp.cs_st(5, 4), 'acknowledged|resigned|closed|0', 'resignation-undo refusal: the guard stays resigned, nothing written');
select is((select reply from t_cs where k = 'undated'), pg_temp.cs_refused('undated'), 'an undated closed store is refused with end_date JSON null');
select is(pg_temp.cs_st(6, 5), 'acknowledged|resigned|undated|0', 'undated refusal: nothing written');
select is((select reply from t_cs where k = 'ack'), pg_temp.cs_refused('closed'), 'APPLY refused: acknowledge of an AO whose store closed after filing');
select is(pg_temp.cs_st(14, 13), 'pending|on_duty|open|0', 'acknowledge refusal: still pending, guard unmoved, no audit row');
select is((select reply from t_cs where k = 'flag'), pg_temp.cs_refused('closed'), 'APPLY refused: flag of an AO whose store closed after filing');
select is(pg_temp.cs_st(15, 14), 'pending|on_duty|open|0', 'flag refusal: still pending, guard unmoved, no audit row');

-- ---- the flag is honored ONLY on a reverting transition; a crafted request keeps the refusal -----------------------------------
select is((select reply from t_cs where k = 'fl_ack'), pg_temp.cs_refused('closed'), 'unassign_if_store_closed on an ACKNOWLEDGE (not a revert): ignored, the refusal stands');
select is(pg_temp.cs_st(22, 20), 'pending|on_duty|open|0', 'flag on an acknowledge: nothing written');
select is((select reply from t_cs where k = 'fl_flag'), pg_temp.cs_refused('closed'), 'unassign_if_store_closed on a FLAG (not a revert): ignored, the refusal stands');
select is(pg_temp.cs_st(23, 21), 'pending|on_duty|open|0', 'flag on a flag: nothing written');
select is((select reply from t_cs where k = 'fl_false'), pg_temp.cs_refused('closed'), 'unassign_if_store_closed = false on a conflicting revert: refused');
select is(pg_temp.cs_st(24, 22), 'acknowledged|on_duty|open|0', 'explicit false: nothing written');
select is((select reply from t_cs where k = 'fl_notes'), pg_temp.cs_refused('closed'),
          'unassign_if_store_closed on a notes-only update (no review_status, so no reverting transition): refused, never fail-open');
select is(pg_temp.cs_st(28, 26), 'acknowledged|on_duty|open|0', 'notes-only flag refusal: nothing written (guard keeps its store)');

-- ---- allowed: nothing to refuse ---------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values
  ('open',     pg_temp.cs_ct(pg_temp.cs_pl(8, 'acknowledged', 'cancelled', 7, 'on_duty', 'home2'))),
  ('permout',  pg_temp.cs_ct(pg_temp.cs_pl(9, 'acknowledged', 'cancelled', 8, 'resigned', 'closed'))),
  ('nullst',   pg_temp.cs_ct(pg_temp.cs_pl(10, 'acknowledged', 'cancelled', 9, 'on_duty', 'null'))),
  ('leave',    pg_temp.cs_ct(pg_temp.cs_pl(11, 'pending', 'acknowledged', 10, 'on_sick_leave', 'absent',
                                          p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.cs_s('closed'))))),
  ('loan_ok',  pg_temp.cs_ct(pg_temp.cs_pl(12, 'borrowed', 'cancelled', 11, 'on_duty', 'closed'))),
  ('fl_ok',    pg_temp.cs_ct(pg_temp.cs_pl(19, 'acknowledged', 'cancelled', 17, 'on_duty', 'home2', 'true'))),
  ('nopatch',  pg_temp.cs_ct(pg_temp.cs_pl(26, 'acknowledged', 'cancelled', 24, 'on_duty') || '{"employee":null}'::jsonb));
reset role;

select is((select reply from t_cs where k = 'open'), '{"status":"committed","linked":null}'::jsonb, 'revert onto an OPEN store commits (no store_closed_unassigned key)');
select is(pg_temp.cs_st(8, 7), 'cancelled|on_duty|home2|1', 'revert onto an open store: movement cancelled, guard restored to the open store, audit written');
select is((select reply from t_cs where k = 'permout'), '{"status":"committed","linked":null}'::jsonb, 'revert whose result is permanent-out commits even naming a closed store');
select is(pg_temp.cs_st(9, 8), 'cancelled|resigned|-|1', 'permanent-out revert: the guard is resigned (the lifecycle trigger clears the store)');
select is((select reply from t_cs where k = 'nullst'), '{"status":"committed","linked":null}'::jsonb, 'revert with a NULL store commits');
select is(pg_temp.cs_st(10, 9), 'cancelled|on_duty|-|1', 'NULL-store revert: the guard has no store, audit written');
select is((select reply from t_cs where k = 'leave'), '{"status":"committed","linked":null}'::jsonb,
          'a leave ACKNOWLEDGMENT for a guard already sitting on S_closed commits (the store is unchanged, so it is not "newly")');
select is(pg_temp.cs_st(11, 10), 'acknowledged|on_sick_leave|closed|1', 'leave acknowledgment: the guard is on leave and still on S_closed');
select is((select reply from t_cs where k = 'loan_ok'), '{"status":"committed","linked":null}'::jsonb, 'loan undo where the guard is already on that store commits');
select is(pg_temp.cs_st(12, 11), 'cancelled|on_duty|closed|1', 'loan undo with the store unchanged: the guard returns to on_duty on the store it is already on');
select is((select reply from t_cs where k = 'fl_ok'), '{"status":"committed","linked":null}'::jsonb,
          'the flag on a NON-conflicting revert is ignored: plain committed reply, no store_closed_unassigned');
select is(pg_temp.cs_st(19, 17), 'cancelled|on_duty|home2|1', 'flag on a non-conflicting revert: the store is kept');
select is((select reply from t_cs where k = 'nopatch'), '{"status":"committed","linked":null}'::jsonb,
          'a payload with NO employee patch never reaches the helper (a movement-only cancel for a guard on S_closed commits)');
select is(pg_temp.cs_st(26, 24), 'cancelled|resigned|closed|1', 'no employee patch: the legacy guard is untouched');

-- ---- the ordinary exit path: the lifecycle trigger clears the store, so undoing an exit has nothing to refuse ----------------------
update public.employees set status = 'resigned' where id = pg_temp.cs_g(6);     -- a normal flip, as the privileged connection
select pg_temp.cs_mkm(7, 6, 'resigned', 'acknowledged', 'closed', 'on_duty', 'closed');
select is(pg_temp.cs_lbl((select detachment_id from public.employees where id = pg_temp.cs_g(6))), '-',
          'exit through the normal path: tr_employees_episode_lifecycle cleared the store on the flip to resigned');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values ('exit_undo', pg_temp.cs_ct(pg_temp.cs_pl(7, 'acknowledged', 'cancelled', 6, 'on_duty')));
reset role;
select is((select reply from t_cs where k = 'exit_undo'), '{"status":"committed","linked":null}'::jsonb,
          'undo of that exit commits (nothing to refuse), with no store_closed_unassigned (the store was already cleared)');
select is(pg_temp.cs_st(7, 6), 'cancelled|on_duty|-|1', 'exit undo through the normal path leaves the guard on_duty with NO store (today''s normal result)');

-- ---- unknown detachment, two separate cases (Codex P2-8) ----------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values
  ('unk_pred', pg_temp.cs_h('on_duty', null, 'on_duty', pg_temp.cs_s('unknown'))),
  ('unk_rpc',  pg_temp.cs_ct(pg_temp.cs_pl(13, 'acknowledged', 'cancelled', 12, 'on_duty', 'unknown')));
reset role;
select is((select reply from t_cs where k = 'unk_pred'), null::jsonb, '(i) the helper returns NULL for an unknown detachment id (predicate level)');
select is((select reply from t_cs where k = 'unk_rpc'), '{"sqlstate":"22023"}'::jsonb, '(ii) the same id through the RPC is refused (22023: R7-B3, a revert restores the stored prior store, which cannot be an unknown id), never "committed"');
select is(pg_temp.cs_st(13, 12), 'acknowledged|on_duty|open|0', 'unknown detachment: nothing written');

-- ---- confirm: employee.unassign_if_store_closed on a REVERT -------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values
  ('c_ao',     pg_temp.cs_ct(pg_temp.cs_pl(16, 'acknowledged', 'cancelled', 15, 'on_duty', 'closed', 'true', p_linked => pg_temp.cs_lk(17)))),
  ('c_resign', pg_temp.cs_ct(pg_temp.cs_pl(18, 'acknowledged', 'cancelled', 16, 'on_duty', 'absent', 'true'))),
  ('c_maybe',  pg_temp.cs_ct(pg_temp.cs_pl(20, 'acknowledged', 'cancelled', 18, 'on_duty', 'closed', '"maybe"'))),
  ('c_key',    pg_temp.cs_ct(pg_temp.cs_pl(21, 'acknowledged', 'cancelled', 19, 'on_duty', 'closed',
                                          p_emp_extra => '{"unassign_if_store_closeds":true}'::jsonb)));
reset role;
select is((select reply from t_cs where k = 'c_ao'),
          jsonb_build_object('status', 'committed', 'linked', 'updated', 'store_closed_unassigned', pg_temp.cs_s('closed')),
          'confirmed AO cancel onto S_closed commits and names the store it unassigned from');
select is(pg_temp.cs_st(16, 15), 'cancelled|on_duty|-|1', 'confirmed AO cancel: status restored, detachment_id NULL, audit written');
select is((select review_status from public.guard_movement_reports where id = pg_temp.cs_m(17)), 'approved_back_to_duty',
          'confirmed AO cancel: the linked RBTD was walked back');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = pg_temp.cs_m(17)), 1, 'confirmed AO cancel: the RBTD walk-back wrote its audit row');
select is((select reply from t_cs where k = 'c_resign'),
          jsonb_build_object('status', 'committed', 'linked', null, 'store_closed_unassigned', pg_temp.cs_s('closed')),
          'confirmed resignation undo (legacy guard on S_closed) commits and names the store');
select is(pg_temp.cs_st(18, 16), 'cancelled|on_duty|-|1', 'confirmed resignation undo: on_duty with NO store');
select is((select reply from t_cs where k = 'c_maybe'), '{"sqlstate":"22P02"}'::jsonb, 'unassign_if_store_closed = "maybe" raises 22P02 before any write');
select is(pg_temp.cs_st(20, 18), 'acknowledged|on_duty|open|0', 'junk flag: nothing written');
select is((select reply from t_cs where k = 'c_key'), '{"sqlstate":"22023"}'::jsonb, 'an unknown employee key next to the new one is still refused (22023)');
select is(pg_temp.cs_st(21, 19), 'acknowledged|on_duty|open|0', 'unknown key: nothing written');

-- ---- precedence: the guard_status conflict beats store_closed ---------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values
  ('prec', pg_temp.cs_ct(pg_temp.cs_pl(25, 'pending', 'acknowledged', 23, 'on_sick_leave', 'closed',
                                      p_emp_extra => '{"expected_status":"on_sick_leave"}'::jsonb,
                                      p_upd => jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'))));
reset role;
select is((select reply from t_cs where k = 'prec'),
          jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', 'on_duty', 'current_detachment_id', pg_temp.cs_s('open')),
          'a stale-guard (guard_status) conflict wins over store_closed when both apply');
select is(pg_temp.cs_st(25, 23), 'pending|on_duty|open|0', 'precedence case: nothing written');

-- ---- supervisor, real role (Design 8): stopped at the guard row lock, nothing written, no new UPDATE policy ----------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
insert into t_cs values ('sup', pg_temp.cs_rv(pg_temp.cs_pl(27, 'acknowledged', 'cancelled', 25, 'on_duty', 'closed') || '{"to_status":"cancelled"}'::jsonb));
insert into t_cs values ('sup_upd', jsonb_build_object('rows', pg_temp.cs_upd(25)));
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_cs values ('adm_upd', jsonb_build_object('rows', pg_temp.cs_upd(25)));
reset role;
select is((select reply from t_cs where k = 'sup'), '{"sqlstate":"42501"}'::jsonb,
          'supervisor sending the closed-store payload to gm_revert_movement: 42501 at the gate (it was P0002 at the guard row lock under RLS), not a store_closed answer');
select is(pg_temp.cs_st(27, 25), 'acknowledged|on_duty|open|0', 'supervisor: nothing written');
select is((select reply from t_cs where k = 'sup_upd'), '{"rows":0}'::jsonb, 'a supervisor''s UPDATE of employees reaches 0 rows (admin-tier policy only)');
select is((select reply from t_cs where k = 'adm_upd'), '{"rows":1}'::jsonb, 'an admin''s UPDATE of the same row reaches it (control)');
select is((select array_agg(policyname::text order by policyname) from pg_policies where schemaname = 'public' and tablename = 'employees' and cmd in ('UPDATE', 'ALL')),
          array['employees: admin_update'], 'employees has exactly the one admin-tier UPDATE policy (no policy was widened for this feature)');


-- ===== #1752: a revert names the state the movement applied; "cancel the record only" sends the expected keys ALONE ===========================
-- No migration: gm_commit_transition already compares employee.expected_status / expected_detachment_id under the guard's row lock for ANY employee
-- patch that carries them. The app's single cancel now sends them on a REVERT (the state the movement applied), and the admin's confirmed
-- "cancel the record only" sends a patch of ONLY those keys (the state the dialog showed: no status / detachment_id). Proved here on the real
-- function as an admin: a matching revert restores; a status or store mismatch is a conflict that writes nothing and reports the guard's current state;
-- a record-only patch commits the movement's cancel and leaves the guard, the status audit, the licence ledger and the AWOL cases untouched, even for an
-- expired-licence guard in `enforce` mode (record_only_expired_licence) and a guard who names a terminated store (record_only_on_closed_store).
-- Last: the audit-history shape the app's "edited after it was applied?" rule (appliedStateEvidence) reads, through a real pending -> re-acknowledge cycle.
-- Fixture ids 40-49 of the cs_ helpers above.
create function pg_temp.ro_pl(p_m int, p_from text, p_to text, p_emp jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('id', pg_temp.cs_m(p_m), 'from', p_from, 'update', jsonb_build_object('review_status', p_to),
    'employee', p_emp, 'linked', null,
    'audit', jsonb_build_object('from_status', p_from, 'to_status', p_to, 'actor_id', 'a1a1a1a1-0000-4000-8000-0000000000a1',
                                'actor_role', 'admin', 'reason', 'pgtap record only'))
$f$;
-- the state the movement applied (leave: status only; AO: on_duty at its store), and the record-only patch
create function pg_temp.ro_emp(p_g int, p_status text, p_exp_status text, p_exp_store text default null, p_store text default null) returns jsonb language sql as $f$
  select jsonb_build_object('id', pg_temp.cs_g(p_g)) || case when p_status is null then '{}'::jsonb else jsonb_build_object('status', p_status) end
    || case when p_store is null then '{}'::jsonb else jsonb_build_object('detachment_id', pg_temp.cs_s(p_store)) end
    || jsonb_build_object('expected_status', p_exp_status)
    || case when p_exp_store is null then '{}'::jsonb else jsonb_build_object('expected_detachment_id', pg_temp.cs_s(p_exp_store)) end
$f$;
-- every unstamped audit row of the movement gets its own, later instant (one transaction = one now(); the real calls are separate transactions)
create function pg_temp.ro_stamp(p_m int) returns void language sql as $f$
  update public.guard_movement_audit set changed_at = clock_timestamp() where movement_id = pg_temp.cs_m(p_m) and changed_at = now()
$f$;

select pg_temp.cs_mkg(40, 'on_sick_leave', 'open');  select pg_temp.cs_mkm(40, 40, 'on_sick_leave', 'acknowledged', 'open', 'on_duty', 'open');       -- A revert, matching
select pg_temp.cs_mkg(41, 'suspended', 'open');      select pg_temp.cs_mkm(41, 41, 'on_sick_leave', 'acknowledged', 'open', 'on_duty', 'open');       -- B status mismatch
select pg_temp.cs_mkg(42, 'on_duty', 'home2');       select pg_temp.cs_mkm(42, 42, 'assignment_order', 'acknowledged', 'open', 'reserve', 'home2');  -- C store mismatch
select pg_temp.cs_mkg(43, 'on_duty', 'open');        select pg_temp.cs_mkm(43, 43, 'assignment_order', 'acknowledged', 'open', 'reserve', 'home2');  -- C control: AO matches
select pg_temp.cs_mkg(44, 'on_duty', 'open');        select pg_temp.cs_mkm(44, 44, 'on_sick_leave', 'acknowledged', 'open', 'on_duty', 'open');       -- D record-only
select pg_temp.cs_mkg(47, 'on_duty', 'closed');      select pg_temp.cs_mkm(47, 47, 'assignment_order', 'acknowledged', 'closed', 'reserve', 'closed'); -- F record-only on a terminated store
select pg_temp.cs_mkg(48, 'on_duty', 'open');        select pg_temp.cs_mkm(48, 48, 'assignment_order', 'acknowledged', 'open', 'on_duty', 'closed');  -- F control: a real revert onto the closed store
select pg_temp.cs_mkg(45, 'on_duty', 'open');        select pg_temp.cs_mkm(45, 45, 'on_sick_leave', 'acknowledged', 'open', 'on_duty', 'open');       -- E expired licence, record-only
select pg_temp.cs_mkg(46, 'on_sick_leave', 'open');  select pg_temp.cs_mkm(46, 46, 'on_sick_leave', 'acknowledged', 'open', 'on_duty', 'open');       -- E control: a real revert of the same kind
create temp table t_ro(k text primary key, reply jsonb);
grant all on t_ro to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- A: the revert names the applied state (a leave: status only) and, with the guard there, restores them
insert into t_ro values ('a', pg_temp.cs_ct(pg_temp.ro_pl(40, 'acknowledged', 'cancelled', pg_temp.ro_emp(40, 'on_duty', 'on_sick_leave'))));
-- B: the guard is no longer in the applied state: conflict guard_status with their current status; nothing written
insert into t_ro values ('b', pg_temp.cs_ct(pg_temp.ro_pl(41, 'acknowledged', 'cancelled', pg_temp.ro_emp(41, 'on_duty', 'on_sick_leave'))));
-- C: the store differs (an AO applied at `open`, the guard is at home2): conflict reporting the current store; the AO with the guard there restores
insert into t_ro values ('c', pg_temp.cs_ct(pg_temp.ro_pl(42, 'acknowledged', 'cancelled', pg_temp.ro_emp(42, 'reserve', 'on_duty', 'open', 'home2'))));
insert into t_ro values ('c2', pg_temp.cs_ct(pg_temp.ro_pl(43, 'acknowledged', 'cancelled', pg_temp.ro_emp(43, 'reserve', 'on_duty', 'open', 'home2'))));
reset role;
select is((select reply->>'status' from t_ro where k = 'a'), 'committed', 'revert with matching keys: committed');
select is(pg_temp.cs_st(40, 40), 'cancelled|on_duty|open|1', 'revert with matching keys: the guard is restored, the movement is cancelled, one audit row');
select is((select reply from t_ro where k = 'b'),
          jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', 'suspended', 'current_detachment_id', pg_temp.cs_s('open')),
          'status mismatch: conflict guard_status carrying the guard''s CURRENT state');
select is(pg_temp.cs_st(41, 41), 'acknowledged|suspended|open|0', 'status mismatch: the movement AND the guard are unchanged, no audit row');
select is((select reply from t_ro where k = 'c'),
          jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', 'on_duty', 'current_detachment_id', pg_temp.cs_s('home2')),
          'store mismatch (right status, other store): the same conflict, current store reported');
select is(pg_temp.cs_st(42, 42), 'acknowledged|on_duty|home2|0', 'store mismatch: the movement AND the guard are unchanged');
select is(pg_temp.cs_st(43, 43), 'cancelled|reserve|home2|1', 'AO with the guard at its store: restored to the prior status and store');

-- D: record-only: ONLY the expected keys. The movement is cancelled, the guard / status audit / licence ledger / AWOL cases are untouched.
create temp table t_ro_before as
  select (select count(*) from public.employees_status_audit where employee_id = pg_temp.cs_g(44)) as status_audit,
         (select count(*) from public.licence_posting_grants where employee_id = pg_temp.cs_g(44)) as grants,
         (select count(*) from public.licence_posting_events where employee_id = pg_temp.cs_g(44)) as events,
         (select count(*) from public.awol_cases where employee_id = pg_temp.cs_g(44)) as awol;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('d', pg_temp.cs_ct(pg_temp.ro_pl(44, 'acknowledged', 'cancelled', pg_temp.ro_emp(44, null, 'on_duty', 'open'))));
reset role;
select is((select reply->>'status' from t_ro where k = 'd'), 'committed', 'record-only (keys only): committed');
select is(pg_temp.cs_st(44, 44), 'cancelled|on_duty|open|1', 'record-only: the movement is cancelled with its audit row, the guard is exactly as they were');
select is((select count(*) from public.employees_status_audit where employee_id = pg_temp.cs_g(44)), (select status_audit from t_ro_before), 'record-only: NO new employees_status_audit row');
select is((select count(*) from public.licence_posting_grants where employee_id = pg_temp.cs_g(44)), (select grants from t_ro_before), 'record-only: NO licence_posting_grants row');
select is((select count(*) from public.licence_posting_events where employee_id = pg_temp.cs_g(44)), (select events from t_ro_before), 'record-only: NO licence_posting_events row');
select is((select count(*) from public.awol_cases where employee_id = pg_temp.cs_g(44)), (select awol from t_ro_before), 'record-only: no awol_cases change');

-- F: record_only_on_closed_store: a guard who currently names a TERMINATED store (legacy) is not refused store_closed on a record-only cancel;
-- the control: a REAL revert that would newly put a guard on that closed store still is.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('f', pg_temp.cs_ct(pg_temp.ro_pl(47, 'acknowledged', 'cancelled', pg_temp.ro_emp(47, null, 'on_duty', 'closed'))));
insert into t_ro values ('f2', pg_temp.cs_ct(pg_temp.ro_pl(48, 'acknowledged', 'cancelled', pg_temp.ro_emp(48, 'on_duty', 'on_duty', 'open', 'closed'))));
reset role;
select is((select reply->>'status' from t_ro where k = 'f'), 'committed', 'record_only_on_closed_store: committed, not refused store_closed');
select is(pg_temp.cs_st(47, 47), 'cancelled|on_duty|closed|1', 'record_only_on_closed_store: the guard stays on the closed store (nothing was moved)');
select is((select reply from t_ro where k = 'f2'), pg_temp.cs_refused('closed'), 'control: a real revert onto the closed store is still refused store_closed');
select is(pg_temp.cs_st(48, 48), 'acknowledged|on_duty|open|0', 'control: the refused revert wrote nothing');

-- E: record_only_expired_licence (`enforce`): a guard whose licence is EXPIRED on duty. The record-only cancel still commits and writes no grant /
-- event; the control: a real revert of a forged leave for an expired guard is refused (unprovable) as before.
update public.employees set license_expiry_date = public.licence_posting_today() - 5 where id in (pg_temp.cs_g(45), pg_temp.cs_g(46));
create temp table t_ro_mode as select mode from public.licence_posting_settings where id;
update public.licence_posting_settings set mode = 'enforce' where id;
create temp table t_ro_ev as select count(*)::int as n from public.licence_posting_events where employee_id = pg_temp.cs_g(45);   -- the fixture's own would_block row (report mode, trigger) is the baseline
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('e',pg_temp.cs_ct(pg_temp.ro_pl(45, 'acknowledged', 'cancelled', pg_temp.ro_emp(45, null, 'on_duty', 'open'))));
insert into t_ro values ('e2', pg_temp.cs_ct(pg_temp.ro_pl(46, 'acknowledged', 'cancelled', pg_temp.ro_emp(46, 'on_duty', 'on_sick_leave'))));
reset role;
select is((select reply->>'status' from t_ro where k = 'e'), 'committed', 'record_only_expired_licence (enforce): the record-only cancel still commits');
select is(pg_temp.cs_st(45, 45), 'cancelled|on_duty|open|1', 'record_only_expired_licence: the guard is unchanged');
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.cs_g(45)), 0, 'record_only_expired_licence: NO licence_posting_grants row');
select is((select count(*)::int from public.licence_posting_events where employee_id = pg_temp.cs_g(45)), (select n from t_ro_ev), 'record_only_expired_licence: NO new licence_posting_events row from the cancel');
select is((select reply->>'reason' from t_ro where k = 'e2'), 'licence_unprovable', 'control: a real revert of the same kind for an expired guard is still refused (unprovable)');
select is(pg_temp.cs_st(46, 46), 'acknowledged|on_sick_leave|open|0', 'control: the refused revert wrote nothing');
update public.licence_posting_settings set mode = (select mode from t_ro_mode) where id;

-- G: the audit history behind appliedStateEvidence. A leave is filed pending, applied, sent back to pending, RE-STORED while pending (a legitimate
-- edit), then re-acknowledged. Only the MOST RECENT apply counts: after it nothing touched the type / store of an applied row, and its snapshot equals
-- the row, so the record is trusted; comparing against the FIRST apply would call this clean record edited. Read as an admin (the policy is admin-tier).
select pg_temp.cs_mkg(49, 'on_duty', 'open');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
values (pg_temp.cs_m(49), 'a1a1a1a1-0000-4000-8000-0000000000a1', pg_temp.cs_g(49), pg_temp.cs_s('open'), 'on_sick_leave', '2026-10-01', 'pending');
select pg_temp.ro_stamp(49);
create function pg_temp.ro_apply(p_prior_store text) returns jsonb language sql as $f$
  select pg_temp.ro_pl(49, 'pending', 'acknowledged', jsonb_build_object('id', pg_temp.cs_g(49), 'status', 'on_sick_leave', 'expected_status', 'on_duty',
                                                                        'expected_detachment_id', pg_temp.cs_s(p_prior_store)))
         || jsonb_build_object('update', jsonb_build_object('review_status', 'acknowledged', 'applied_to_status', true, 'prior_status', 'on_duty',
                                                           'prior_detachment_id', pg_temp.cs_s(p_prior_store), 'reviewer_id', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'reviewed_at', now()))
$f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('g1', pg_temp.cs_ct(pg_temp.ro_apply('open')));
reset role;
select pg_temp.ro_stamp(49);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('g2', pg_temp.cs_ct(pg_temp.ro_pl(49, 'acknowledged', 'pending', jsonb_build_object('id', pg_temp.cs_g(49), 'status', 'on_duty', 'expected_status', 'on_sick_leave'))
  || jsonb_build_object('update', jsonb_build_object('review_status', 'pending', 'applied_to_status', false, 'prior_status', null, 'prior_detachment_id', null, 'reviewer_id', null, 'reviewed_at', null))));
reset role;
select pg_temp.ro_stamp(49);
update public.guard_movement_reports set detachment_id = pg_temp.cs_s('home2') where id = pg_temp.cs_m(49);   -- the edit made while pending
select pg_temp.ro_stamp(49);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_ro values ('g3', pg_temp.cs_ct(pg_temp.ro_apply('open')));
reset role;
select pg_temp.ro_stamp(49);
select is((select reply->>'status' from t_ro where k = 'g1') || '|' || (select reply->>'status' from t_ro where k = 'g2') || '|' || (select reply->>'status' from t_ro where k = 'g3'),
          'committed|committed|committed', 'history fixture: apply, back to pending, re-acknowledge all committed through the real RPC');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
create temp table t_hist as
  select op, changed_at, changed_fields, old_row->>'applied_to_status' as old_applied, new_row->>'applied_to_status' as new_applied, new_row->>'detachment_id' as new_det
    from public.guard_movement_audit where movement_id = pg_temp.cs_m(49);
reset role;
select is((select count(*)::int from t_hist), 5, 'an admin reads the movement''s audit history: insert + 4 updates');
select is((select count(*)::int from t_hist where (op = 'insert' and new_applied = 'true') or (op = 'update' and old_applied is distinct from 'true' and new_applied = 'true')), 2,
          'two apply events (the first acknowledge and the re-acknowledge)');
select is((select new_det from t_hist where op = 'update' and old_applied is distinct from 'true' and new_applied = 'true' order by changed_at desc limit 1),
          pg_temp.cs_s('home2')::text, 'the MOST RECENT apply event snapshots the re-stored store, which is the row''s current store');
select isnt((select new_det from t_hist where op = 'update' and old_applied is distinct from 'true' and new_applied = 'true' order by changed_at asc limit 1),
            (select detachment_id::text from public.guard_movement_reports where id = pg_temp.cs_m(49)),
            'the FIRST apply snapshot differs from the row (why reading from it would wrongly call this record edited)');
select is((select count(*)::int from t_hist h
            where h.op = 'update' and h.old_applied = 'true' and h.changed_fields && array['movement_type', 'detachment_id', 'borrowed_to_detachment_id']
              and h.changed_at >= (select max(changed_at) from t_hist where op = 'update' and old_applied is distinct from 'true' and new_applied = 'true')), 0,
          'nothing at or after the latest apply changed the type / store of an applied row: trusted');
-- deny: a supervisor reads no audit rows (admin-tier policy), so the app only runs the history check for an admin
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is((select count(*)::int from public.guard_movement_audit where movement_id = pg_temp.cs_m(49)), 0, 'deny: a supervisor sees no audit rows of the movement');
reset role;

-- ===== gm_commit_revert_checked (20270109100250, #1752 R1-B1): the newer-movement re-check under the guard's lock ===========================
-- Failure caught: a newer live movement committed between the app's history read and the commit leaves the guard in the SAME state, so
-- gm_commit_transition's expected-state compare passes and the OLD movement's revert is written over a live newer one.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000e1', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000e2', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000e1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now()),
  ('f3f3f3f3-0000-4000-8000-0000000000e2', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-20', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now() + interval '1 day'),
  ('f3f3f3f3-0000-4000-8000-0000000000e3', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e2', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now()),
  ('f3f3f3f3-0000-4000-8000-0000000000e4', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e2', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-20', 'cancelled', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now() + interval '1 day');
create function pg_temp.rc_plan(p_m text, p_g text) returns jsonb language sql as $f$
  select jsonb_build_object('id', p_m::uuid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', p_g::uuid, 'status', 'on_duty', 'expected_status', 'on_sick_leave'), 'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap'))
$f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- deny: the older of two live sick leaves, guard still on sick leave (the state matches, a newer movement exists)
create temp table t_rc as select 'deny'::text k, pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e1', 'e3e3e3e3-0000-4000-8000-0000000000e1')) reply;
-- allow: the newer movement of this guard is CANCELLED, so it does not block
insert into t_rc select 'allow', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e3', 'e3e3e3e3-0000-4000-8000-0000000000e2'));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') || '|' || (reply->>'newer_type') from t_rc where k = 'deny'), 'conflict|newer_movement|on_sick_leave',
          'gm_commit_revert_checked deny: a newer live movement of the guard answers conflict newer_movement (fixed keys)');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000e1'), 'on_sick_leave', 'gm_commit_revert_checked deny: the guard is unchanged');
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e1'), 'acknowledged', 'gm_commit_revert_checked deny: the older movement is unchanged');
select is((select reply->>'status' from t_rc where k = 'allow'), 'committed', 'gm_commit_revert_checked allow: a CANCELLED newer movement does not block, the revert commits');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000e2'), 'on_duty', 'gm_commit_revert_checked allow: the guard is restored');
-- R2-B1. Failure caught: another admin corrects the applied report (its store, type or guard) AFTER the app read its history and BEFORE the commit; the
-- review status is unchanged so gm_commit_transition's own checks pass and the revert restores the guard from a plan built on the old record. The wrapper
-- locks the movement row and compares the tuple the plan was built from (p.expected_movement) with the locked row. A stale tuple stands in for the edit.
insert into public.employees (id, employee_type, status, detachment_id) values ('e3e3e3e3-0000-4000-8000-0000000000e5', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000e5', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e5', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'stale', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e5', 'e3e3e3e3-0000-4000-8000-0000000000e5')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000002',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000e5',
                                                               'applied_seq', (select applied_seq from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e5'))));
insert into t_rc select 'fresh', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e5', 'e3e3e3e3-0000-4000-8000-0000000000e5')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000e5',
                                                               'applied_seq', (select applied_seq from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e5'))));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') || '|' || (reply->>'current_status') from t_rc where k = 'stale'), 'conflict|record_edited|on_sick_leave',
          'gm_commit_revert_checked deny (R2-B1): a movement edited since the plan was built answers conflict record_edited (fixed keys)');
-- the stale call ran first: its refusal wrote nothing, and only then did the matching call commit
select is((select reply->>'status' from t_rc where k = 'fresh'), 'committed', 'gm_commit_revert_checked allow (R2-B1): the matching tuple commits');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000e5'), 'on_duty', 'gm_commit_revert_checked allow (R2-B1): the guard is restored by the matching call');
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e5'), 'cancelled', 'gm_commit_revert_checked allow (R2-B1): the movement is cancelled by the matching call');
select is((select count(*)::int from public.guard_movement_audit where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000e5' and op = 'update' and new_row->>'review_status' = 'cancelled'), 1,
          'gm_commit_revert_checked deny (R2-B1): exactly one cancelling write exists (the refused call wrote none)');
-- R3-B1. Failure caught: the report is sent back to pending, the guard moved elsewhere and the report acknowledged AGAIN between the app's read and the
-- commit. Every field of p.expected_movement and the review status are unchanged, but the report took a NEW applied_seq (and its prior_* changed), so the
-- plan would restore the wrong store. The app sends the applied_seq it read; the wrapper compares it with the locked row.
insert into public.employees (id, employee_type, status, detachment_id) values ('e3e3e3e3-0000-4000-8000-0000000000e8', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000e8', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e8', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now());
create temp table t_seq as select applied_seq s from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e8';
grant select on t_seq to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'seq_stale', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e8', 'e3e3e3e3-0000-4000-8000-0000000000e8')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000e8', 'applied_seq', (select s - 1 from t_seq))));
insert into t_rc select 'seq_fresh', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e8', 'e3e3e3e3-0000-4000-8000-0000000000e8')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000e8', 'applied_seq', (select s from t_seq))));
reset role;
select ok((select s is not null from t_seq), 'gm_commit_revert_checked fixture (R3-B1): the applied report carries an applied_seq');
select is((select reply->>'status' || '|' || (reply->>'reason') from t_rc where k = 'seq_stale'), 'conflict|record_edited',
          'gm_commit_revert_checked deny (R3-B1): a re-applied report (applied_seq differs from the plan''s) answers conflict record_edited');
select is((select reply->>'status' from t_rc where k = 'seq_fresh'), 'committed', 'gm_commit_revert_checked allow (R3-B1): the matching applied_seq commits (the refused call before it wrote nothing)');
select is((select count(*)::int from public.guard_movement_audit where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000e8' and op = 'update' and new_row->>'review_status' = 'cancelled'), 1,
          'gm_commit_revert_checked deny (R3-B1): exactly one cancelling write exists');
-- R4-B1. Failure caught: a plan that carries expected_movement but NOT its applied_seq key skipped the apply-order comparison, so a report re-applied
-- since the plan was built (same fields, new applied_seq) could still be reverted to the stale prior store. The key is required (fail closed); an
-- explicit JSON null still matches a legacy row whose applied_seq is null.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000e9', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000ea', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000e9', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e9', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now()),
  ('f3f3f3f3-0000-4000-8000-0000000000ea', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000ea', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', now());
-- ea is a legacy row (applied before applied_seq existed): clear the stamp with the triggers off, as the table owner
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id = 'f3f3f3f3-0000-4000-8000-0000000000ea';
set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'seq_absent', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e9', 'e3e3e3e3-0000-4000-8000-0000000000e9')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000e9')));
insert into t_rc select 'seq_null', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000ea', 'e3e3e3e3-0000-4000-8000-0000000000ea')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000ea', 'applied_seq', null)));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') from t_rc where k = 'seq_absent'), 'conflict|record_edited',
          'gm_commit_revert_checked deny (R4-B1): an expected_movement without the applied_seq key is refused record_edited');
select is((select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000e9'), 'acknowledged',
          'gm_commit_revert_checked deny (R4-B1): the refused keyless plan wrote nothing');
select is((select reply->>'status' from t_rc where k = 'seq_null'), 'committed',
          'gm_commit_revert_checked allow (R4-B1): an explicit applied_seq null still matches a legacy row whose applied_seq is null');
-- R2-B2. Failure caught: two applications for one guard that overlap are stamped by the START of their transactions (changed_at), which can be the
-- reverse of the order in which they really applied (the second waited on the guard's row lock). Y applied FIRST (lower applied_seq) but its audit
-- stamp is the LATER one; X applied second (higher applied_seq) with the earlier stamp. The old rule calls Y the newer movement, so cancelling Y passed
-- the check and reverted the guard under the live X. The sequence number decides when both rows carry one.
insert into public.employees (id, employee_type, status, detachment_id) values ('e3e3e3e3-0000-4000-8000-0000000000e6', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000e6', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e6', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00'),
  ('f3f3f3f3-0000-4000-8000-0000000000e7', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000e6', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00');
update public.guard_movement_audit set changed_at = '2026-10-01 02:00:00+00' where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000e6';
update public.guard_movement_audit set changed_at = '2026-10-01 01:00:00+00' where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000e7';
select ok((select y.applied_seq < x.applied_seq from public.guard_movement_reports y, public.guard_movement_reports x
            where y.id = 'f3f3f3f3-0000-4000-8000-0000000000e6' and x.id = 'f3f3f3f3-0000-4000-8000-0000000000e7'),
          'gm_commit_revert_checked fixture (R2-B2): Y (e6) was applied first (lower applied_seq) yet carries the later audit stamp');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'seq_deny', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e6', 'e3e3e3e3-0000-4000-8000-0000000000e6'));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') from t_rc where k = 'seq_deny'), 'conflict|newer_movement',
          'gm_commit_revert_checked deny (R2-B2): the really-older movement is refused newer_movement although its audit stamp is the later one');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000e6'), 'on_sick_leave', 'gm_commit_revert_checked deny (R2-B2): the guard is unchanged');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'seq_allow', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e7', 'e3e3e3e3-0000-4000-8000-0000000000e6'));
reset role;
select is((select reply->>'status' from t_rc where k = 'seq_allow'), 'committed',
          'gm_commit_revert_checked allow (R2-B2): the really-newer movement (highest applied_seq, earlier audit stamp) is not blocked by the older one');
-- #2703. Failure caught: a transaction that began before the apply-sequence migration but committed after it leaves a legacy row with NO applied_seq whose audit stamp
-- (the START of its transaction) is LATER than a stamped movement that really applied after it. With exactly one side stamped the check fell back to audit time, called the
-- stamped movement older, and let the really-older unstamped one be cancelled under the live newer one. A stamped application necessarily follows an unstamped one.
-- Guard eb: A (unstamped, audit 02:00) then B (stamped, audit 01:00): cancelling A is refused; guard ec, the same pair: cancelling B (the newest) commits.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000eb', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000ec', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id, created_at) values
  ('f3f3f3f3-0000-4000-8000-0000000000eb', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000eb', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00'),
  ('f3f3f3f3-0000-4000-8000-0000000000ed', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000eb', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00'),
  ('f3f3f3f3-0000-4000-8000-0000000000ee', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000ec', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00'),
  ('f3f3f3f3-0000-4000-8000-0000000000ef', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000ec', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001', '2026-10-01 00:00:00+00');
-- the first of each pair is the legacy unstamped row (the triggers off, as the table owner)
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id in ('f3f3f3f3-0000-4000-8000-0000000000eb', 'f3f3f3f3-0000-4000-8000-0000000000ee');
set local session_replication_role = origin;
update public.guard_movement_audit set changed_at = '2026-10-01 02:00:00+00' where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000eb', 'f3f3f3f3-0000-4000-8000-0000000000ee');
update public.guard_movement_audit set changed_at = '2026-10-01 01:00:00+00' where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000ed', 'f3f3f3f3-0000-4000-8000-0000000000ef');
select ok((select a.applied_seq is null and b.applied_seq is not null from public.guard_movement_reports a, public.guard_movement_reports b
            where a.id = 'f3f3f3f3-0000-4000-8000-0000000000eb' and b.id = 'f3f3f3f3-0000-4000-8000-0000000000ed'),
          'gm_commit_revert_checked fixture (#2703): A (eb) carries no applied_seq, B (ed) does, and A has the later audit stamp');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_rc select 'null_deny', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000eb', 'e3e3e3e3-0000-4000-8000-0000000000eb')
  || jsonb_build_object('expected_movement', jsonb_build_object('movement_type', 'on_sick_leave', 'detachment_id', 'd3d3d3d3-0000-4000-8000-000000000001',
                                                               'borrowed_to_detachment_id', null, 'guard_id', 'e3e3e3e3-0000-4000-8000-0000000000eb', 'applied_seq', null)));
insert into t_rc select 'null_allow', pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000ef', 'e3e3e3e3-0000-4000-8000-0000000000ec'));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') from t_rc where k = 'null_deny'), 'conflict|newer_movement',
          'gm_commit_revert_checked deny (#2703): the unstamped movement is refused newer_movement although its audit stamp is later than the stamped one''s');
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000eb'), 'on_sick_leave', 'gm_commit_revert_checked deny (#2703): the guard is unchanged');
select is((select reply->>'status' from t_rc where k = 'null_allow'), 'committed',
          'gm_commit_revert_checked allow (#2703): the stamped (newest) movement is not blocked by the unstamped one with the later audit stamp');
-- deny: a supervisor is refused 42501 (admin-tier gate)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.core_cr(pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000e1', 'e3e3e3e3-0000-4000-8000-0000000000e1')) $$, '42501', null,
                 'gm_commit_revert_checked deny: a supervisor is refused 42501');
reset role;
select is(has_function_privilege('authenticated', 'public.gm_commit_revert_checked(jsonb)', 'EXECUTE'), false, 'gm_commit_revert_checked: authenticated cannot execute (replaced by gm_revert_movement; PR 3 file B)');
select is(has_function_privilege('anon', 'public.gm_commit_revert_checked(jsonb)', 'EXECUTE') or has_function_privilege('service_role', 'public.gm_commit_revert_checked(jsonb)', 'EXECUTE'), false, 'gm_commit_revert_checked: anon and service_role cannot execute');
select is((select not prosecdef from pg_proc where oid = 'public.gm_commit_revert_checked(jsonb)'::regprocedure), true, 'gm_commit_revert_checked is SECURITY INVOKER');

-- ===== R4-B1 / R4-B2 (#2834): an APPLYING transition may only write the movement's OWN guard and the status its type sets ============
-- Without these two refusals a pending movement re-typed (R4-B1) or re-assigned (R4-B2) between the payload being prepared and the commit still let the
-- prepared employee patch through; a service-role call with no user identity then left the day-off status change with no ledger note and no witness
-- (recorded as system:unnoted). Guard f1 owns the movements f1 / f2; guard f2 owns f3 and is the bystander of the R4-B2 attempt.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000f1', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000f2', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f3f3f3f3-0000-4000-8000-0000000000f1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-10-20', 'pending'),
  ('f3f3f3f3-0000-4000-8000-0000000000f2', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f1', 'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-10-21', 'pending'),
  ('f3f3f3f3-0000-4000-8000-0000000000f3', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f2', 'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-10-22', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- R4-B2 deny: movement f1 belongs to guard f1, the patch names guard f2
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f1","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f2","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R4-B2 deny: an applying patch that names another guard than the movement''s is refused (22023)');
-- R4-B1 deny: movement f2 is an assignment_order (sets on_duty), the patch writes swap_day_off
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f2","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f1","status":"swap_day_off","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R4-B1 deny: an applying patch whose status is not the one the movement type sets is refused (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f1'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f2'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f1'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f2'),
                            (select count(*)::int from public.guard_movement_transition_audit where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000f1', 'f3f3f3f3-0000-4000-8000-0000000000f2')) $$,
  $$ values ('pending'::text, 'pending'::text, 'on_duty'::text, 'on_duty'::text, 0) $$,
  'R4-B1 / R4-B2 deny: both movements still pending, both guards untouched, no audit row');
-- allow: the matching patches commit (the identity mapping, and assignment_order -> on_duty, which is not the identity)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f1","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f1","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R4 allow: a patch for the movement''s own guard with the status its type sets still commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f3","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f2","status":"on_duty","expected_status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R4 allow: an assignment_order movement with an on_duty patch commits (the type-to-status map is not the identity)');
reset role;
select is((select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f1'), 'on_sick_leave', 'R4 allow: the employee was flipped to the movement''s status');

-- ===== #2885: an employee patch is only for an edge that APPLIES or REVERTS a movement ==============================================
-- A movement update that neither applies nor reverts (a pending movement edited with reviewer_notes only: no review_status, so v_to is NULL) used to
-- run step 2's employee patch unchecked: it wrote the guard, created no apply witness and, for a service-role call with no user, no ledger note
-- (system:unnoted). The app only ever sends a patch with an applying or reverting plan (planEmployeePatch), so the database refuses the rest (22023).
-- The allow side of the rule is already proven above: the R4 allow cases (an applying edge with a correct patch commits) and the revert cases.
-- Guard g3 owns movement m4 (pending); guard g4 is the bystander of the attempt.
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000f3', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000f4', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f3f3f3f3-0000-4000-8000-0000000000f4', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f3', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-23', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f4","from":"pending",
       "update":{"reviewer_notes":"just a note"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f4","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, '#2885 deny: a notes-only update (no review_status) carrying an employee patch for ANOTHER guard is refused (22023), not written');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f4","from":"pending",
       "update":{"reviewer_notes":"just a note"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f3","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, '#2885 deny: a notes-only update carrying a status patch for the movement''s OWN guard is refused too (22023): the edge applies nothing');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f4'),
                            (select reviewer_notes from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f4'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f3'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f4'),
                            (select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000f4') $$,
  $$ values ('pending'::text, null::text, 'on_duty'::text, 'on_duty'::text, 0) $$,
  '#2885 deny: both refusals rolled everything back (movement unchanged and unnoted, both guards untouched, no audit row)');
-- control: the same notes-only update with NO employee patch still commits (a reviewer may annotate a pending movement)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f4","from":"pending",
     "update":{"reviewer_notes":"just a note"},"employee":null,"linked":null,
     "audit":{"from_status":"pending","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', '#2885 allow: a notes-only update with no employee patch still commits (the new refusal is about the patch, not the edge)');
reset role;
select results_eq($$ select review_status, reviewer_notes, (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f3') from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f4' $$,
  $$ values ('pending'::text, 'just a note'::text, 'on_duty'::text) $$,
  '#2885 allow: the note is stored, the movement stays pending and the guard is not moved');

-- ===== R5-B1 / R5-B2 (#2953): an applying patch needs the applied flag; a revert patch is bound to the movement's own guard ============
-- B1: pending -> acknowledged with a patch for the movement's own guard and its own status, but applied_to_status stays false (neither the row nor the update has it):
-- the guard flipped, the movement recorded that it never changed the guard, and a later cancel restores nothing (planEmployeePatch reads the false flag).
-- B2: a REVERTING edge (acknowledged -> cancelled) is judged by the status pair alone, so a revert patch naming ANOTHER guard was written.
-- Guard g5 owns movement m5 (pending sick leave); guard g6 is the bystander of the revert attempt.
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000f5', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000f6', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f3f3f3f3-0000-4000-8000-0000000000f5', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f5', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-24', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f5","from":"pending",
       "update":{"review_status":"acknowledged"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f5","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R5-B1 deny: an applying edge with an own-guard patch and no applied_to_status in the update (row flag false) is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f5","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":false},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f5","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R5-B1 deny: an applying edge whose update sets applied_to_status = false is refused too (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f5'),
                            (select count(*)::int from public.guard_movement_transition_audit where movement_id = 'f3f3f3f3-0000-4000-8000-0000000000f5') $$,
  $$ values ('pending'::text, 'on_duty'::text, 0) $$,
  'R5-B1 deny: the movement is still pending, the guard is not on sick leave, no audit row');
-- allow: the app's real apply payload (applied_to_status = true) commits and flips the guard
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f5","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f5","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R5-B1 allow: the same apply with applied_to_status = true commits');
-- B2 deny: cancel m5 (acknowledged, applied) with a revert patch naming guard g6
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f5","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f6","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R5-B2 deny: a revert patch that names another guard than the movement''s is refused (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f6') $$,
  $$ values ('acknowledged'::text, 'on_sick_leave'::text, 'on_sick_leave'::text) $$,
  'R5-B2 deny: the movement is still acknowledged and neither guard moved (the bystander is still on sick leave)');
-- allow: the own-guard revert commits and puts the snapshot back
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f5","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f5","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R5-B2 allow: a revert patch for the movement''s own guard still commits');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f6') $$,
  $$ values ('cancelled'::text, 'on_duty'::text, 'on_sick_leave'::text) $$,
  'R5-B2 allow: the movement is cancelled and its guard is restored; the bystander is untouched');

-- ===== R6-B1 / R6-B2 (#2953): an applying patch must leave a prior snapshot the cancel can restore; a revert patch needs an APPLIED movement ======
-- B1: applied_to_status = true with prior_status omitted or wrong still committed, and the later cancel (planEmployeePatch needs the saved prior) restored nothing. The app stores
-- prior_status / prior_detachment_id from the same read it sends as expected_status / expected_detachment_id, so they must equal the guard row locked in step 0.
-- B2: cancelling an acknowledged movement whose applied_to_status is false (it never changed the guard) with a patch for its own guard wrote any status to that guard.
-- Guard g7: unapplied acknowledged movement m7. Guard g8: pending sick leave m8 (B1 prior_status). Guard g9: pending assignment_order m9 (B1 prior_detachment_id).
-- Guard g10: applied acknowledged m10, sent back to pending (a legitimate revert clears the flag in the same update).
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000f7', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000f8', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000f9', 'guard', 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000fa', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000f7', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f7', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-10-25', 'acknowledged', false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000f8', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f8', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-10-26', 'pending', false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000f9', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f9', 'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-10-27', 'pending', false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000fa', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000fa', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-10-28', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f7","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f7","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R6-B2 deny: a revert patch on a movement whose applied_to_status is false (it never changed the guard) is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f8","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f8","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R6-B1 deny: an applying patch whose update omits prior_status is refused (22023): the cancel would restore nothing');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f8","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"borrowed"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f8","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R6-B1 deny: an applying patch whose prior_status is not the guard''s locked status is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f9","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f9","status":"on_duty","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R6-B1 deny: an assignment_order apply whose prior_detachment_id is omitted is refused (22023): the cancel would unassign the guard');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f7'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f7'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f8'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f8'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f9'),
                            (select count(*)::int from public.guard_movement_transition_audit where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000f7', 'f3f3f3f3-0000-4000-8000-0000000000f8', 'f3f3f3f3-0000-4000-8000-0000000000f9')) $$,
  $$ values ('acknowledged'::text, 'on_duty'::text, 'pending'::text, 'on_duty'::text, 'pending'::text, 0) $$,
  'R6 deny: every refusal rolled back (movements unchanged, guards untouched, no audit row)');
-- allow: the app's real payloads still commit (apply with the matching snapshot, an AO apply with both prior keys, an undo to pending that clears the flag in the same update)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f8","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f8","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R6-B1 allow: an apply whose prior snapshot equals the guard''s locked status commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f9","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f9","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R6-B1 allow: an assignment_order apply with both prior keys equal to the guard''s locked state commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000fa","from":"acknowledged",
     "update":{"review_status":"pending","applied_to_status":false,"prior_status":null,"prior_detachment_id":null,"reviewer_id":null,"reviewed_at":null},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000fa","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R6-B2 allow: sending an applied movement back to pending (the same update clears the flag) still restores its guard');
reset role;
select results_eq($$ select (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f8'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fa'),
                            (select applied_to_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fa') $$,
  $$ values ('on_sick_leave'::text, 'on_duty'::text, false) $$,
  'R6 allow: the applied guard is flipped, the undone guard is restored, the flag is cleared');

-- ===== R7-B1..B4 (#2953): the revert lock is taken by id; the applied flag needs an employee patch; a revert restores exactly the stored snapshot; a status-only apply moves no store ======
-- B1: step 0d read the movement with `review_status = from` inside FOR UPDATE, so a row whose status differs was skipped without waiting for its lock; a concurrent unapplied
--     re-acknowledgement could then commit before the update and let the revert patch through. The lock is now taken by id (a stale `from` answers 'conflict'); the pgTAP proof is that the
--     row is locked by this transaction (xmax) after a stale-from call. The cross-session wait itself cannot run inside one pgTAP transaction.
-- B2: applied_to_status = true without an employee patch recorded an apply that never happened. B3: a revert patch with a status / store other than the stored prior snapshot.
-- B4: a status-only apply carrying a detachment_id (the cancel restores only the status), or an assignment_order apply naming a store other than the movement's own.
-- Guard d1 (m_d1, m_d2): pending sick leave, no patch. d3: applied sick leave, d4: applied sick leave (record-only). d5: applied assignment_order (revert). d6: pending sick leave (B4).
-- d7: pending assignment_order at D2 (B4). d9: pending sick leave (B1).
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000d1', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d3', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d4', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d5', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d6', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d7', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000d9', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000d1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-01', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000d2', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-02', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000d3', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d3', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-03', 'acknowledged', true,  'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000d4', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d4', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-04', 'acknowledged', true,  'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000d5', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d5', 'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order', '2026-11-05', 'acknowledged', true,  'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000002'),
  ('f3f3f3f3-0000-4000-8000-0000000000d6', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d6', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-06', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000d7', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d7', 'd3d3d3d3-0000-4000-8000-000000000002', 'assignment_order', '2026-11-07', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000d9', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000d9', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',   '2026-11-09', 'pending',      false, null, null);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- B1: a revert whose `from` is stale (the row is pending) answers conflict AND holds the row lock
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d9","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d9","status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'conflict', 'R7-B1 deny: a revert whose from is stale answers conflict and writes nothing');
select isnt((select xmax::text from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d9'), '0',
  'R7-B1: the movement row is locked by id even when its status is not the one the caller named (a concurrent writer is waited for, not skipped)');
-- B2: acknowledging with applied_to_status = true and no employee patch recorded an apply that never changed the guard
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d1","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":null,"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R7-B2 deny: an applying update that sets applied_to_status = true without an employee patch is refused (22023)');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d2","from":"pending",
     "update":{"review_status":"acknowledged"},"employee":null,"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R7-B2 allow: an acknowledge that applies nothing (no flag, no patch) still commits');
-- B3: a revert patch restores exactly the stored snapshot
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d3","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d3","status":"on_vacation_leave","expected_status":"on_sick_leave"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R7-B3 deny: a revert patch whose status is not the movement''s stored prior_status is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d5","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d5","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R7-B3 deny: a revert patch whose store is not the movement''s stored prior_detachment_id is refused (22023)');
-- B4: a status-only apply moves no store; an assignment_order apply writes only its own store
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d6","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d6","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R7-B4 deny: a status-only apply (sick leave) that names a store is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d7","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d7","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R7-B4 deny: an assignment_order apply naming a store other than the movement''s own is refused (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d1'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d3'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d5'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d6'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d7'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d6'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d5') $$,
  $$ values ('pending'::text, 'acknowledged'::text, 'acknowledged'::text, 'pending'::text, 'pending'::text, 'on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid) $$,
  'R7 deny: every refusal rolled back (movements unchanged, guards untouched)');
-- allow: what the app sends. A revert with the stored snapshot (status; status + store), the record-only confirm (expected keys only), an AO apply at its own store.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d3","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d3","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R7-B3 allow: a revert patch carrying the stored prior_status commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d5","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d5","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R7-B3 allow: an assignment_order revert carrying the stored prior status and store commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d4","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d4","expected_status":"on_sick_leave","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap Record only"}}'::jsonb))->>'status',
  'committed', 'R7-B3 allow: the record-only cancel (expected keys, no status / store to write) still commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000d7","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000d7","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R7-B4 allow: an assignment_order apply at the movement''s own store commits');
reset role;
select results_eq($$ select (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d3'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d5'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d5'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d4'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000d7') $$,
  $$ values ('on_duty'::text, 'on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::uuid, 'on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::uuid) $$,
  'R7 allow: the reverts restored the stored snapshot, the record-only cancel moved nobody, the AO apply wrote its own store');

-- ===== R8-B1..B4 (#2953): an applying patch must carry the status; a snapshot is only set on an applying edge; an AO / loan revert restores status AND store; a status-only revert moves no store ======
-- B1: an applying patch {"id"} (no status key) passed the R7-B2 "has a patch" test and wrote nothing, so the movement recorded an apply that never changed the guard; request_back_to_duty has no target status at all.
-- B2: a non-applying edit of an acknowledged movement could set applied_to_status / prior_status / prior_detachment_id, which a later cancel trusts (the dup park and the RBTD approval, both existing tests above, send them cleared / for a no-flag type).
-- B3: an assignment_order / on_duty_borrowed revert with the status but no store (or the reverse) restored half of the snapshot. B4: a revert of a status-only type naming a store moved the guard back to an old store.
-- Guard b1: pending sick leave (B1 deny). b2: pending request_back_to_duty (B1 deny). b3: acknowledged, unapplied sick leave (B2). b5: applied AO at D2, prior on_sick_leave at D1 (B3).
-- b6: applied sick leave, guard now at D2, prior store D1 (B4). b8: pending sick leave (B1 allow).
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000b1', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000b2', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000b3', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000b5', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000002'),
  ('e3e3e3e3-0000-4000-8000-0000000000b6', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000002'),
  ('e3e3e3e3-0000-4000-8000-0000000000b8', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000b1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-10', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000b2', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b2', 'd3d3d3d3-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-11', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000b3', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b3', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-12', 'acknowledged', false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000b5', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b5', 'd3d3d3d3-0000-4000-8000-000000000002', 'assignment_order',    '2026-11-13', 'acknowledged', true,  'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000b6', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b6', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-14', 'acknowledged', true,  'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000b8', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000b8', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-15', 'pending',      false, null, null);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- B1 deny: the patch names the guard and nothing to write
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b1","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b1","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R8-B1 deny: an applying employee patch with no status key (a guard id only) is refused (22023): the flag would record an apply that wrote nothing');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b2","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b2","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R8-B1 deny: an applying employee patch for a request_back_to_duty (no target status) is refused (22023)');
-- B2 deny: an edit of an acknowledged, unapplied movement that sets the snapshot (no review_status; and acknowledged -> flagged)
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b3","from":"acknowledged",
       "update":{"reviewer_notes":"edit","applied_to_status":true,"prior_status":"on_sick_leave"},
       "employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R8-B2 deny: an edit that is not an apply may not set applied_to_status / prior_status (a later cancel would trust them) (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b3","from":"acknowledged",
       "update":{"review_status":"flagged","reviewer_notes":"edit","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
       "employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"flagged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"x"}}'::jsonb) $$,
  '22023', null, 'R8-B2 deny: acknowledged -> flagged may not set prior_detachment_id (22023)');
-- B3 deny: an assignment revert with the status only, and with the store only
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b5","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b5","status":"on_sick_leave","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R8-B3 deny: an assignment_order revert with the status but no store (a half restore that strands the guard at the destination) is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b5","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b5","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_duty"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R8-B3 deny: an assignment_order revert with the store but no status is refused (22023)');
-- B4 deny: a status-only type's revert naming the prior store (the guard was reassigned since)
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b6","from":"acknowledged",
       "update":{"review_status":"cancelled"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b6","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_sick_leave"},"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb) $$,
  '22023', null, 'R8-B4 deny: a sick-leave revert that names a store (it never moved one) is refused (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000b1'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000b2'),
                            (select applied_to_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000b3'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000b5'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000b6'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000b5'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000b6') $$,
  $$ values ('pending'::text, 'pending'::text, false, 'acknowledged'::text, 'acknowledged'::text, 'd3d3d3d3-0000-4000-8000-000000000002'::uuid, 'd3d3d3d3-0000-4000-8000-000000000002'::uuid) $$,
  'R8 deny: every refusal rolled back (movements unchanged, guards untouched)');
-- allow: what the app sends
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b8","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b8","status":"on_sick_leave","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R8-B1/B2 allow: a status-only apply carrying the status and setting the snapshot on the applying edge commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b5","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b5","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","expected_status":"on_duty"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R8-B3 allow: an assignment_order revert carrying the status AND the store commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000b6","from":"acknowledged",
     "update":{"review_status":"cancelled"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000b6","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":"pgtap"}}'::jsonb))->>'status',
  'committed', 'R8-B4 allow: a sick-leave revert restoring the status alone commits');
reset role;
select results_eq($$ select (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000b8'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000b5'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000b6') $$,
  $$ values ('on_sick_leave'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid, 'd3d3d3d3-0000-4000-8000-000000000002'::uuid) $$,
  'R8 allow: the apply flipped the guard, the AO revert restored the store, the sick-leave revert left the store alone');

-- ===== R9-B1..B4 (#2953): the snapshot columns are guarded in the TABLE (a BEFORE INSERT OR UPDATE trigger), not only in the RPC; an applying AO / loan patch carries the store ======
-- The columns (applied_to_status, prior_status, prior_detachment_id) are also writable through gm_apply_update (INVOKER, granted to authenticated), a direct table UPDATE under "gmv: admin update", and the
-- RPC's linked update, so a per-edge check inside gm_commit_transition cannot hold them (owner decision 2026-12-04). Inventory of the legit writers: the review's r9-snapshot-writers.md.
-- B1: a notes edit sent applied_to_status = false for an applied movement: the cancel later reads the flag and restores nothing. B2: the back-to-duty approval exception checked only the
-- destination string, so an applied sick-leave movement could be re-pointed at a different prior_status. B3: the RPC's linked update passes the same three columns to gm_apply_update unchecked.
-- B4: an assignment_order / loan apply without the detachment_id key passed the status check and left the guard at the old store.
-- Guards (all synthetic): c1 applied sick leave (B1 deny), c2 applied sick leave (B1 undo allow), c4 applied sick leave (B2 deny), c5 RBTD pending (B2 allow), c6 pending sick leave (B2 deny),
-- c7 applied AO with a linked back_to_duty RBTD (B3 deny), c8 pending AO at D2 and c9 pending loan to D2 (B4), ca pending sick leave (direct apply edge), cb on duty (INSERT shapes).
reset role;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000c1', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c2', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c4', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c5', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c6', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c7', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c8', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000c9', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000ca', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000cb', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000c1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c1', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-20', 'acknowledged', true,  'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000c2', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c2', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-20', 'acknowledged', true,  'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000c4', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c4', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-20', 'acknowledged', true,  'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001'),
  ('f3f3f3f3-0000-4000-8000-0000000000c5', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c5', 'd3d3d3d3-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-21', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000c6', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c6', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-22', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000c7', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c7', 'd3d3d3d3-0000-4000-8000-000000000001', 'assignment_order',    '2026-11-23', 'acknowledged', true,  'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000002'),
  ('f3f3f3f3-0000-4000-8000-0000000000c8', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c8', 'd3d3d3d3-0000-4000-8000-000000000002', 'assignment_order',    '2026-11-24', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000ca', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000ca', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',        '2026-11-26', 'pending',      false, null, null);
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, borrowed_to_detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status) values
  ('f3f3f3f3-0000-4000-8000-0000000000c9', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c9', 'd3d3d3d3-0000-4000-8000-000000000001', 'd3d3d3d3-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-11-25', '2026-12-25', 'pending', false);
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000d0', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000c7', 'd3d3d3d3-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-22', 'back_to_duty', 'f3f3f3f3-0000-4000-8000-0000000000c7');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- ---- trigger as built ----
select is((select count(*)::int from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_guard_movement_reports_snapshot_guard' and t.tgenabled = 'O' and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16 and (t.tgtype & 1) = 1),
          1, 'R9: the snapshot guard is an enabled BEFORE INSERT OR UPDATE row trigger on guard_movement_reports');
select is((select p.prosecdef from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'guard_movement_reports_snapshot_guard'), false,
          'R9: the guard function is SECURITY INVOKER (current_user is the caller, as the born-state gate)');

-- ---- B1 deny: clearing the flag / the snapshot of an APPLIED movement outside an undo-to-pending ----
-- PR 3 file B: gm_commit_transition and gm_apply_update are owner-only and the snapshot guard trigger is a current_user check (the owner passes), so a caller-built patch no longer reaches them: the
-- DEFINER entry points refuse the forged keys instead (treatment (b)), and a direct session UPDATE is refused too: since #2900 PR 8 (file 20270201110000) by the missing table privilege (42501) before the snapshot trigger runs. The trigger
-- passes every non-session writer (the owner, the DEFINER entry points, service_role), so its own 22023 rules are no longer reachable by any caller; the cases below keep the
-- statements and assert the denial plus an unchanged row, and the lawful shapes are proven through the entry points that own them.
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-0000000000c1","from":"acknowledged","to_status":"acknowledged",
       "update":{"reviewer_notes":"edit","applied_to_status":false},"employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'R9-B1 deny: the revert entry point refuses a caller-built update that clears applied_to_status (22023, key "update" not allowed); a notes edit that names applied_to_status is refused by gm_edit_movement, gm_edit_family.test.sql C1');
select throws_ok(
  $$ select public.gm_apply_update('f3f3f3f3-0000-4000-8000-0000000000c1', 'acknowledged', '{"applied_to_status":false}'::jsonb) $$,
  '42501', null, 'R9-B1 deny: gm_apply_update is owner-only, so a session cannot clear the flag through it (42501)');
select throws_ok(
  $$ update public.guard_movement_reports set applied_to_status = false where id = 'f3f3f3f3-0000-4000-8000-0000000000c1' $$,
  '42501', null, 'R9-B1 deny: a direct admin UPDATE may not clear the flag (42501, no table privilege since PR 8)');
select throws_ok(
  $$ update public.guard_movement_reports set prior_status = null where id = 'f3f3f3f3-0000-4000-8000-0000000000c1' $$,
  '42501', null, 'R9-B1 deny: a direct admin UPDATE may not clear prior_status of an applied movement (42501)');
select throws_ok(
  $$ update public.guard_movement_reports set prior_detachment_id = 'd3d3d3d3-0000-4000-8000-000000000002' where id = 'f3f3f3f3-0000-4000-8000-0000000000c1' $$,
  '42501', null, 'R9-B1 deny: a direct admin UPDATE may not change prior_detachment_id of an applied movement (42501)');
reset role;
select results_eq($$ select applied_to_status, prior_status, prior_detachment_id from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c1' $$,
  $$ values (true, 'on_duty'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid) $$, 'R9-B1 deny: every attempt left the snapshot as it was');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- B1 allow: a notes edit that does not touch the snapshot, and the undo to pending that clears all three
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c1","from":"acknowledged",
     "update":{"reviewer_notes":"edit"},"employee":null,"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B1 allow: a notes edit that leaves the snapshot alone commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c2","from":"acknowledged",
     "update":{"review_status":"pending","reviewer_id":null,"reviewed_at":null,"applied_to_status":false,"prior_status":null,"prior_detachment_id":null},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c2","status":"on_duty","expected_status":"on_sick_leave"},"linked":null,
     "audit":{"from_status":"acknowledged","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B1 allow: the undo to pending clears the flag and both prior columns together');
reset role;
select results_eq($$ select (select applied_to_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c2'),
                            (select prior_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c2'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000c2') $$,
  $$ values (false, null::text, 'on_duty'::text) $$, 'R9-B1 allow: the undone movement is clean and the guard is restored');

-- ---- B2: the back-to-duty approval exception is for an unapplied request_back_to_duty on its approval edge only ----
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-0000000000c4","from":"acknowledged","to_status":"approved_back_to_duty",
       "update":{"review_status":"approved_back_to_duty","prior_status":"on_sick_leave"},"employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'R9-B2 deny: an APPLIED sick-leave movement cannot take the back-to-duty approval exception to replace its prior_status through the revert entry point (22023)');
select is(
  pg_temp.cs_rw('{"id":"f3f3f3f3-0000-4000-8000-0000000000c4","from":"acknowledged","to_status":"approved_back_to_duty",
       "update":{"review_status":"approved_back_to_duty","prior_status":"on_sick_leave"},"employee":null,"linked":null,
       "audit":{"from_status":"acknowledged","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'R9-B2 deny: and through the review entry point (22023)');
select throws_ok(
  $$ update public.guard_movement_reports set review_status = 'approved_back_to_duty', prior_status = 'on_sick_leave' where id = 'f3f3f3f3-0000-4000-8000-0000000000c4' $$,
  '42501', null, 'R9-B2 deny: the same through a direct admin UPDATE (42501)');
select is(
  pg_temp.cs_rw('{"id":"f3f3f3f3-0000-4000-8000-0000000000c6","from":"pending","to_status":"approved_back_to_duty",
       "update":{"review_status":"approved_back_to_duty","prior_status":"on_sick_leave"},"employee":null,"linked":null,
       "audit":{"from_status":"pending","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'R9-B2 deny: an unapplied movement that is not a request_back_to_duty has no approval exception either, through the review entry point (22023)');
select throws_ok(
  $$ update public.guard_movement_reports set prior_status = 'on_vacation_leave' where id = 'f3f3f3f3-0000-4000-8000-0000000000c5' $$,
  '42501', null, 'R9-B2 deny: prior_status of a request_back_to_duty cannot be bare-edited by a session (42501)');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c5","from":"pending",
     "update":{"review_status":"approved_back_to_duty","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-12-04T01:00:00Z","prior_status":"on_sick_leave"},"employee":null,"linked":null,
     "audit":{"from_status":"pending","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B2 allow: the request_back_to_duty approval stores the leave it returns from');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c5","from":"approved_back_to_duty",
     "update":{"review_status":"pending","reviewer_id":null,"reviewed_at":null,"prior_status":null},"employee":null,"linked":null,
     "audit":{"from_status":"approved_back_to_duty","to_status":"pending","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B2 allow: undoing the approval clears prior_status');
reset role;
select results_eq($$ select (select prior_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c4'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c4'),
                            (select prior_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c6'),
                            (select prior_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c5') $$,
  $$ values ('on_duty'::text, 'acknowledged'::text, null::text, null::text) $$, 'R9-B2: the refused attempts changed nothing, the allowed pair ended clean');

-- ---- B3: the linked update of an AO cancel may not mark the back-to-duty request applied ----
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  pg_temp.cs_rv('{"id":"f3f3f3f3-0000-4000-8000-0000000000c7","from":"acknowledged","to_status":"cancelled",
       "update":{"review_status":"cancelled","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000a1"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c7","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
       "linked":{"id":"f3f3f3f3-0000-4000-8000-0000000000d0",
         "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_sick_leave"},
         "audit":{"from_status":"back_to_duty","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
       "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb),
  '{"sqlstate":"22023"}'::jsonb, 'R9-B3 deny: a caller-built linked update that marks the back-to-duty request applied is refused (22023) by the revert entry point, which derives the walk-back itself; nothing is written');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c7'),
                            (select review_status || coalesce(applied_to_status::text, '-') || coalesce(prior_status, '-') from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000d0'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000c7') $$,
  $$ values ('acknowledged'::text, 'back_to_duty' || 'false' || '-', 'on_duty'::text) $$, 'R9-B3 deny: the AO is still acknowledged, the request untouched, the guard where it was');
-- B3 allow: the legitimate walk-back (back_to_duty -> approved_back_to_duty with prior_status, link cleared) is the first admin test of this file (AO cancel + linked RBTD); repeated on this fixture:
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c7","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_by":"a1a1a1a1-0000-4000-8000-0000000000a1"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c7","status":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002"},
     "linked":{"id":"f3f3f3f3-0000-4000-8000-0000000000d0",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a1a1a1a1-0000-4000-8000-0000000000a1","reviewed_at":"2026-12-04T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'linked',
  'updated', 'R9-B3 allow: the AO-cancel walk-back of the linked request (approval + prior_status) commits');

-- ---- B4: an applying assignment_order / loan patch carries the store ----
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c8","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c8","status":"on_duty","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R9-B4 deny: an assignment_order apply without the detachment_id key (the guard would stay at the old store) is refused (22023)');
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c9","from":"pending",
       "update":{"review_status":"borrowed","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c9","status":"borrowed","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"borrowed","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', null, 'R9-B4 deny: a loan apply without the detachment_id key is refused (22023)');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c8'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000c9'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000c8'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000c9') $$,
  $$ values ('pending'::text, 'pending'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid, 'on_duty'::text) $$, 'R9-B4 deny: nothing was applied');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c8","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c8","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B4 allow: an assignment_order apply carrying status and store commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000c9","from":"pending",
     "update":{"review_status":"borrowed","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000c9","status":"borrowed","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"borrowed","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', 'R9-B4 allow: a loan apply carrying status and store commits');

-- ---- the table guard itself: direct writes (what no RPC predicate can see) ----
-- #2900 PR 8: a session has no write privilege on the table, so each direct write below is a 42501 and changes nothing. The lawful shapes the old allow cases proved are proven through the entry point
-- that owns each: the applying edge through gm_review_movement, the gm_file_movement INSERT shape through gm_file_movement, createEmployee's new_guard row by hr_create_employee_v2.test.sql.
-- UPDATE, the applying edge: the snapshot must be the guard's row NOW
select throws_ok(
  $$ update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true, prior_status = 'on_vacation_leave', prior_detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001'
      where id = 'f3f3f3f3-0000-4000-8000-0000000000ca' $$,
  '42501', null, 'R9 table guard deny: a direct apply whose prior_status is not the guard''s status now is refused (42501)');
select throws_ok(
  $$ update public.guard_movement_reports set applied_to_status = true, prior_status = 'on_duty', prior_detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001'
      where id = 'f3f3f3f3-0000-4000-8000-0000000000ca' $$,
  '42501', null, 'R9 table guard deny: a direct flag set without an applying review_status edge is refused (42501)');
select throws_ok(
  $$ update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true, prior_status = 'on_duty', prior_detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001'
      where id = 'f3f3f3f3-0000-4000-8000-0000000000ca' $$,
  '42501', null, 'R9 table guard deny: even the legitimate applying shape is refused as a direct UPDATE (42501): it is gm_review_movement''s job');
-- INSERT: what gm_file_movement / bulk_apply / createEmployee write
select throws_ok(
  $$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
     values ('a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000cb', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01', 'acknowledged', true, 'on_vacation_leave', 'd3d3d3d3-0000-4000-8000-000000000001') $$,
  '42501', null, 'R9 table guard deny: an admin INSERT of an applied movement whose prior_status is not the guard''s status is refused (42501)');
select throws_ok(
  $$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, prior_status)
     values ('a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000cb', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-02', 'pending', 'on_sick_leave') $$,
  '42501', null, 'R9 table guard deny: an INSERT with a prior_status but no applied flag is refused (42501)');
select throws_ok(
  $$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, reviewer_id, reviewed_at, applied_to_status)
     values ('a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000cb', 'd3d3d3d3-0000-4000-8000-000000000001', 'new_guard', '2026-12-03', 'acknowledged', 'a1a1a1a1-0000-4000-8000-0000000000a1', now(), true) $$,
  '42501', null, 'R9 table guard deny: a direct INSERT of createEmployee''s new_guard shape is refused (42501); hr_create_employee_v2 writes that row');
select throws_ok(
  $$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, reviewer_id, reviewed_at, applied_to_status, prior_status, prior_detachment_id)
     values ('a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000cb', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-04', 'acknowledged', 'a1a1a1a1-0000-4000-8000-0000000000a1', now(), true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001') $$,
  '42501', null, 'R9 table guard deny: a direct INSERT of the gm_file_movement / bulk-apply shape is refused (42501)');
-- R10-B3: guard_id is part of what an applied movement's snapshot belongs to: re-pointing an applied movement at another guard would let a cancel write the first guard's prior status onto the second
select throws_ok(
  $$ update public.guard_movement_reports set guard_id = 'e3e3e3e3-0000-4000-8000-0000000000cb' where id = 'f3f3f3f3-0000-4000-8000-0000000000c4' $$,
  '42501', null, 'R10-B3 deny: a direct admin UPDATE of only guard_id on an APPLIED movement is refused (42501), the snapshot stays with its guard');
select throws_ok(
  $$ update public.guard_movement_reports set guard_id = 'e3e3e3e3-0000-4000-8000-0000000000cb' where id = 'f3f3f3f3-0000-4000-8000-0000000000c6' $$,
  '42501', null, 'R10-B3 deny: the same guard_id edit on a PENDING movement is refused too (42501): no entry point re-points a movement, gm_edit_family C1 pins forbidden_key guard_id');
reset role;
select results_eq($$ select guard_id from public.guard_movement_reports where id in ('f3f3f3f3-0000-4000-8000-0000000000c4', 'f3f3f3f3-0000-4000-8000-0000000000c6') order by id $$,
  $$ values ('e3e3e3e3-0000-4000-8000-0000000000c4'::uuid), ('e3e3e3e3-0000-4000-8000-0000000000c6'::uuid) $$, 'R10-B3: neither movement was re-pointed');
select results_eq($$ select (select review_status || coalesce(applied_to_status::text, '-') || coalesce(prior_status, '-') from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000ca'),
                            (select count(*)::int from public.guard_movement_reports where guard_id = 'e3e3e3e3-0000-4000-8000-0000000000cb') $$,
  $$ values ('pendingfalse-'::text, 0) $$, 'R9 table guard deny: every refused direct write left the movement and the guard''s history as they were');
-- allow, through the entry points that own the shapes (real admin session)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (public.gm_review_movement('{"id":"f3f3f3f3-0000-4000-8000-0000000000ca","from":"pending","to_status":"acknowledged"}'::jsonb))->>'status',
  'committed', 'R9 table guard allow: the applying edge (snapshot = the guard''s row now) commits through gm_review_movement');
select is(
  (public.gm_file_movement('{"row":{"guard_id":"e3e3e3e3-0000-4000-8000-0000000000cb","movement_type":"on_sick_leave","detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","effective_date":"2026-12-04"},"expected_status":"on_duty"}'::jsonb)) is not null,
  true, 'R9 table guard allow: the gm_file_movement shape (applied, prior = the guard''s row) is accepted through gm_file_movement');
reset role;
select results_eq($$ select (select applied_to_status::text || prior_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000ca'),
                            (select applied_to_status::text || prior_status || movement_type from public.guard_movement_reports where guard_id = 'e3e3e3e3-0000-4000-8000-0000000000cb') $$,
  $$ values ('trueon_duty'::text, 'trueon_dutyon_sick_leave'::text) $$, 'R9 table guard allow: both entry-point writes recorded the guard''s own prior state');
-- owner writers pass: service_role (the roster reseed / cron class of caller) and the privileged connection are not judged
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ update public.guard_movement_reports set prior_status = 'on_vacation_leave' where id = 'f3f3f3f3-0000-4000-8000-0000000000c4' $$,
  'R9 table guard allow: service_role (a system writer) is not judged by the session rule');
reset role;
select set_config('request.jwt.claims', '', true);

-- ===== #2675: a movement edited between the app's read and the approval cannot send the guard to the OLD store ======================
-- The app builds the employee patch from an UNLOCKED read of the movement (planEmployeePatch). Another admin's edit that commits after that read and before the
-- approval leaves the patch naming the old store while the record shows the new one. The rule (R7-B4 / R9-B4, 20270117100800): under the movement lock the patch's
-- store must equal the movement's CURRENT store for its type (assignment_order -> detachment_id, loan -> borrowed_to_detachment_id), and the cancel built from an
-- earlier read commits only when the locked row still matches p.expected_movement. The privileged UPDATE below is the stand-in for the committed edit (a payload is
-- static, so editing before the call is the same state the call sees under READ COMMITTED once it holds the movement lock).
-- Fixtures: f0 pending AO at D2, fb and fc pending loans D1 -> D2, fd applied loan, fe applied sick leave; the edited store is the open store 3001. Guards of the same suffix.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e3e3e3e3-0000-4000-8000-0000000000f0', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000fb', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000fc', 'guard', 'on_duty',       'd3d3d3d3-0000-4000-8000-000000000001'),
  ('e3e3e3e3-0000-4000-8000-0000000000fd', 'guard', 'borrowed',      'd3d3d3d3-0000-4000-8000-000000000002'),
  ('e3e3e3e3-0000-4000-8000-0000000000fe', 'guard', 'on_sick_leave', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000f0', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000f0', 'd3d3d3d3-0000-4000-8000-000000000002', 'assignment_order', '2026-12-01', 'pending',      false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000fe', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000fe', 'd3d3d3d3-0000-4000-8000-000000000001', 'on_sick_leave',    '2026-12-01', 'acknowledged', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, borrowed_to_detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f3f3f3f3-0000-4000-8000-0000000000fb', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000fb', 'd3d3d3d3-0000-4000-8000-000000000001', 'd3d3d3d3-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-12-01', '2026-12-30', 'pending',  false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000fc', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000fc', 'd3d3d3d3-0000-4000-8000-000000000001', 'd3d3d3d3-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-12-01', '2026-12-30', 'pending',  false, null, null),
  ('f3f3f3f3-0000-4000-8000-0000000000fd', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'e3e3e3e3-0000-4000-8000-0000000000fd', 'd3d3d3d3-0000-4000-8000-000000000001', 'd3d3d3d3-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-12-01', '2026-12-30', 'borrowed', true, 'on_duty', 'd3d3d3d3-0000-4000-8000-000000000001');
-- the tuple the cancel's plan was built from, read BEFORE the edits (what the app sends as p.expected_movement)
create temp table t_exp2675 as
  select r.id, jsonb_build_object('movement_type', r.movement_type, 'detachment_id', r.detachment_id, 'borrowed_to_detachment_id', r.borrowed_to_detachment_id,
                                  'guard_id', r.guard_id, 'applied_seq', r.applied_seq) e
    from public.guard_movement_reports r where r.id in ('f3f3f3f3-0000-4000-8000-0000000000fd', 'f3f3f3f3-0000-4000-8000-0000000000fe');
grant select on t_exp2675 to authenticated;
-- the committed edits, after the payloads below were "built": AO store D2 -> 3001, loan store D2 -> 3001, loan store D2 -> NULL, applied loan store D2 -> 3001, applied report's guard -> cb
update public.guard_movement_reports set detachment_id             = 'd3d3d3d3-0000-4000-8000-000000003001' where id = 'f3f3f3f3-0000-4000-8000-0000000000f0';
update public.guard_movement_reports set borrowed_to_detachment_id = 'd3d3d3d3-0000-4000-8000-000000003001' where id = 'f3f3f3f3-0000-4000-8000-0000000000fb';
update public.guard_movement_reports set borrowed_to_detachment_id = null                                  where id = 'f3f3f3f3-0000-4000-8000-0000000000fc';
update public.guard_movement_reports set borrowed_to_detachment_id = 'd3d3d3d3-0000-4000-8000-000000003001' where id = 'f3f3f3f3-0000-4000-8000-0000000000fd';
update public.guard_movement_reports set guard_id                  = 'e3e3e3e3-0000-4000-8000-0000000000cb' where id = 'f3f3f3f3-0000-4000-8000-0000000000fe';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- T1. Failure caught: an Assignment Order's destination is edited while an admin approves it; the patch (built from the old read) moves the guard to the OLD store
-- while the record shows the new one (the guard is deployed where the order no longer sends him). Refused with the R7-B4 message, so not by some other 22023.
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f0","from":"pending",
       "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f0","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', 'gm_commit_transition: an applying employee patch may only move the guard to the movement''s own store',
  '#2675 deny: an assignment_order apply built before its destination was edited (patch = old store, record = new store) is refused (22023)');
-- T2. Failure caught: the same race for a loan (borrowed_to_detachment_id edited): the guard would be lent to the old destination.
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000fb","from":"pending",
       "update":{"review_status":"borrowed","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000fb","status":"borrowed","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"borrowed","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', 'gm_commit_transition: an applying employee patch may only move the guard to the movement''s own store',
  '#2675 deny: a loan apply built before its borrowed-to store was edited is refused (22023)');
-- T3. Failure caught: the loan's destination is CLEARED (edited to NULL) after the patch carried it; without the compare the guard would be lent to a store the record no longer names.
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000fc","from":"pending",
       "update":{"review_status":"borrowed","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
       "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000fc","status":"borrowed","detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
       "audit":{"from_status":"pending","to_status":"borrowed","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '22023', 'gm_commit_transition: an applying employee patch may only move the guard to the movement''s own store',
  '#2675 deny: a loan apply whose borrowed-to store was edited to NULL after the patch was built is refused (22023)');
reset role;
-- nothing written by the three refusals: the movements are still pending, the guards where they were, no audit row
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f0'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fb'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fc'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f0'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fb'),
                            (select detachment_id from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fc'),
                            (select count(*)::int from public.guard_movement_transition_audit
                              where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000f0', 'f3f3f3f3-0000-4000-8000-0000000000fb', 'f3f3f3f3-0000-4000-8000-0000000000fc')) $$,
  $$ values ('pending'::text, 'pending'::text, 'pending'::text, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid, 'd3d3d3d3-0000-4000-8000-000000000001'::uuid,
             'd3d3d3d3-0000-4000-8000-000000000001'::uuid, 0) $$,
  '#2675 deny: the refused applies moved nobody (movements still pending, guards at their old store, no audit row)');
-- T5. Failure caught: an over-tight fix that refuses EVERY edited movement. The retry the admin makes after the refusal (a payload built from the post-edit row, store = 3001) must commit.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000f0","from":"pending",
     "update":{"review_status":"acknowledged","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000f0","status":"on_duty","detachment_id":"d3d3d3d3-0000-4000-8000-000000003001","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"acknowledged","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', '#2675 allow: an assignment_order apply rebuilt from the edited row (store = the new destination) commits');
select is(
  (pg_temp.core_ct('{"id":"f3f3f3f3-0000-4000-8000-0000000000fb","from":"pending",
     "update":{"review_status":"borrowed","applied_to_status":true,"prior_status":"on_duty","prior_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},
     "employee":{"id":"e3e3e3e3-0000-4000-8000-0000000000fb","status":"borrowed","detachment_id":"d3d3d3d3-0000-4000-8000-000000003001","expected_status":"on_duty","expected_detachment_id":"d3d3d3d3-0000-4000-8000-000000000001"},"linked":null,
     "audit":{"from_status":"pending","to_status":"borrowed","actor_id":"a1a1a1a1-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb))->>'status',
  'committed', '#2675 allow: a loan apply rebuilt from the edited row (store = the new borrowed-to store) commits');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f0'),
                            (select detachment_id from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f0'),
                            (select prior_status || '@' || prior_detachment_id::text from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000f0'),
                            (select status || '@' || detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000f0'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fb'),
                            (select borrowed_to_detachment_id from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fb'),
                            (select prior_status || '@' || prior_detachment_id::text from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fb'),
                            (select status || '@' || detachment_id::text from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fb'),
                            (select count(*)::int from public.guard_movement_transition_audit
                              where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000f0', 'f3f3f3f3-0000-4000-8000-0000000000fb')) $$,
  $$ values ('acknowledged'::text, 'd3d3d3d3-0000-4000-8000-000000003001'::uuid, 'on_duty@d3d3d3d3-0000-4000-8000-000000000001'::text, 'on_duty@d3d3d3d3-0000-4000-8000-000000003001'::text,
             'borrowed'::text, 'd3d3d3d3-0000-4000-8000-000000003001'::uuid, 'on_duty@d3d3d3d3-0000-4000-8000-000000000001'::text, 'borrowed@d3d3d3d3-0000-4000-8000-000000003001'::text, 2) $$,
  '#2675 allow: the guard and the record agree on the NEW store, the prior snapshot is the guard''s old row, one audit row per apply (the refused calls wrote none)');
-- T6. Failure caught: a cancel is planned from the audit-history read, another admin then edits the applied record, and the cancel commits anyway (restoring the guard from a plan built
-- on the old record). gm_commit_revert_checked compares the locked row with the tuple the plan was built from; R2-B1 above proves the store (detachment_id) with a hand-made stale tuple,
-- these two use a REAL edit of the other fields of that tuple: the loan's borrowed_to_detachment_id and the report's guard_id.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select (r->>'status') || '|' || (r->>'reason') from (select pg_temp.core_cr(
             pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000fd', 'e3e3e3e3-0000-4000-8000-0000000000fd') || jsonb_build_object('from', 'borrowed',
               'expected_movement', (select e from t_exp2675 where id = 'f3f3f3f3-0000-4000-8000-0000000000fd'))) r) x),
          'conflict|record_edited', '#2675 deny: a cancel planned before the applied loan''s borrowed-to store was edited answers conflict record_edited');
select is((select (r->>'status') || '|' || (r->>'reason') from (select pg_temp.core_cr(
             pg_temp.rc_plan('f3f3f3f3-0000-4000-8000-0000000000fe', 'e3e3e3e3-0000-4000-8000-0000000000fe') ||
               jsonb_build_object('expected_movement', (select e from t_exp2675 where id = 'f3f3f3f3-0000-4000-8000-0000000000fe'))) r) x),
          'conflict|record_edited', '#2675 deny: a cancel planned before the applied report was re-pointed at another guard answers conflict record_edited');
reset role;
select results_eq($$ select (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fd'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fd'),
                            (select review_status from public.guard_movement_reports where id = 'f3f3f3f3-0000-4000-8000-0000000000fe'),
                            (select status from public.employees where id = 'e3e3e3e3-0000-4000-8000-0000000000fe'),
                            (select count(*)::int from public.guard_movement_audit
                              where movement_id in ('f3f3f3f3-0000-4000-8000-0000000000fd', 'f3f3f3f3-0000-4000-8000-0000000000fe') and op = 'update' and new_row->>'review_status' = 'cancelled') $$,
  $$ values ('borrowed'::text, 'borrowed'::text, 'acknowledged'::text, 'on_sick_leave'::text, 0) $$,
  '#2675 deny: the refused cancels wrote nothing (movements still applied, guards untouched, no cancelling write)');
-- T7 SENTINEL. Failure caught: a later migration (#3050, #2957 and any other re-creation of gm_commit_transition / gm_commit_revert_checked) copies an OLDER body and silently drops the
-- R7-B4 / R9-B4 store binds or the expected_movement compare: #2675 is reopened and no behaviour test above runs against the old body in production. Same shape as the prosrc checks at the top
-- of the migration section. The apostrophe-free halves of the RAISE texts are matched (prosrc holds them with a doubled quote).
select ok(prosrc like '%an applying employee patch may only move the guard to the movement%' and prosrc like '%an applying assignment or loan patch must carry the movement%',
          '#2675 sentinel: gm_commit_transition still carries the R7-B4 store bind and the R9-B4 store-presence bind (a re-creation from an older body fails here)')
  from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure;
select ok(prosrc like '%expected_movement%' and prosrc like '%record_edited%',
          '#2675 sentinel: gm_commit_revert_checked still compares the plan''s expected_movement and answers record_edited')
  from pg_proc where oid = 'public.gm_commit_revert_checked(jsonb)'::regprocedure;

select * from finish();
rollback;
