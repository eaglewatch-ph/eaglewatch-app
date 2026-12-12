-- Proof for the expired-licence duty block in the wired movement / bulk / reversal writers (migration 20261227100100_licence_posting_wired_paths.sql,
-- plan docs/superpowers/plans/2026-11-17-licence-duty-block.md Task 2), executed as the REAL session roles (`set local role` + request.jwt.claims),
-- mode `enforce` unless noted. Run by `supabase test db`.
--
--   1. gm_file_movement: blocked filing is a conflict (never a permission error), the override needs a Deployment editor and a reason, report mode
--   2. reversals (gm_commit_transition revert): a REAL operation is reversible for an expired guard; a FORGED movement row is not (ledger only);
--      the in-place reason box (O8): conflict without a reason, completed by an editor, refused for everyone else; replay of a spent operation
--   3. bulk_undo_guard_movement_rows: a blocked row without provenance is SKIPPED (licence_blocked), the batch never raises; the legacy wrapper raises
--   4. bulk_apply_guard_movement: a blocked person is skipped, the others applied; a guard already on duty at the target store is not skipped
--   5. matrix: the public issuers and the new RPCs have the planned ACL (allow and deny)
--   6. gm_commit_transition check_only (migration 20270120131500): the close-on-duty cancel locks and compares the guard, writes nothing to it or the ledger
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create extension if not exists pgtap with schema extensions;
select plan(117);

insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-lwp-editor@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a2', 'pgtap-lwp-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a3', 'pgtap-lwp-supervisor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a3';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');
insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP LWP Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP LWP D1', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP LWP D2', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns date language sql stable as $f$ select public.licence_posting_today() + n $f$;
create function pg_temp.mk(n int, p_type text default 'guard', p_status text default 'reserve', p_det uuid default null, p_exp date default null) returns uuid language plpgsql as $f$
begin
  -- a posted person is created with a valid date (enforce would refuse otherwise) and the real date is set after
  insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) values (pg_temp.g(n), p_type, p_status, p_det, case when p_status in ('on_duty', 'borrowed', 'issued_assignment_order') then pg_temp.d(100) else p_exp end);
  update public.employees set license_expiry_date = p_exp where id = pg_temp.g(n);
  return pg_temp.g(n);
end $f$;
create function pg_temp.ev(p_emp uuid, p_outcome text) returns int language sql as $f$ select count(*)::int from public.licence_posting_events where employee_id = p_emp and outcome = p_outcome $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role;
-- file a movement as the signed-in caller; raises become {"sqlstate": ...}
create function pg_temp.fm(p_g int, p_type text, p_det uuid, p_expected text, p_reason text default null) returns jsonb language plpgsql as $f$
begin
  return public.gm_file_movement(jsonb_build_object('expected_status', p_expected,
    'row', jsonb_build_object('guard_id', pg_temp.g(p_g), 'movement_type', p_type, 'detachment_id', p_det, 'effective_date', pg_temp.d(0))
  ) || case when p_reason is null then '{}'::jsonb else jsonb_build_object('licence_override_reason', p_reason) end);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
-- revert (cancel) a movement through gm_commit_transition: the guard goes back to p_to_status (store untouched)
create function pg_temp.rv(p_mid uuid, p_g int, p_expected text, p_to_status text, p_reason text default null) returns jsonb language plpgsql as $f$
begin
  return pg_temp.core_ct(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_g), 'status', p_to_status, 'expected_status', p_expected)
                || case when p_reason is null then '{}'::jsonb else jsonb_build_object('licence_override_reason', p_reason) end,
    'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'undo')));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.as_user(p_uid text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true); end $f$;

update public.licence_posting_settings set mode = 'enforce' where id;

-- ======================================================================================================================
-- 1. gm_file_movement
-- ======================================================================================================================
select pg_temp.mk(1, 'guard', 'reserve', null, pg_temp.d(-5));       -- expired
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_r values ('a', pg_temp.fm(1, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve'));
reset role;
-- #2900 PR 5: generic filing is gated on Deployment edit before anything else, so a Deployment-restricted admin is refused 42501 and never reaches the licence check (a2's old licence_blocked reply is now the editor's, below)
select is((select reply->>'sqlstate' from t_r where k = 'a'), '42501', 'file: a Deployment-restricted admin is refused by the Deployment gate before the licence check (catches a filing that checks the licence first and lets a non-editor see the override state)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(1)), 0, 'file: nothing half-applied (no movement row)');
select is((select status from public.employees where id = pg_temp.g(1)), 'reserve', 'file: the employee is unchanged');
set local role authenticated;
insert into t_r values ('b', pg_temp.fm(1, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve', 'a real reason'));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'b'), '42501', 'file: a reason from a non-editor changes nothing (the Deployment gate refuses first; the SQL issuer decides)');
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('c', pg_temp.fm(1, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve'));
reset role;
select is((select reply->>'reason' from t_r where k = 'c'), 'licence_blocked', 'file: a blocked assignment order is a CONFLICT reply (not a permission error from an internal helper)');
select is((select reply->>'licence_state' from t_r where k = 'c'), 'expired', 'file: the reply names the state');
select is((select (reply->>'can_override')::boolean from t_r where k = 'c'), true, 'file: can_override is true for the editor (no reason yet)');
set local role authenticated;
insert into t_r values ('d', pg_temp.fm(1, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve', 'covering a vacancy'));
reset role;
select is((select reply->>'status' from t_r where k = 'd'), 'committed', 'file: a Deployment editor with a reason commits');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'file: the guard is now on duty');
select is(pg_temp.ev(pg_temp.g(1), 'overridden'), 1, 'file: exactly one overridden event');
select is((select licence_override_reason from public.guard_movement_reports where guard_id = pg_temp.g(1)), 'covering a vacancy', 'file: the display columns carry the reason');
select is((select count(*)::int from public.guard_movement_transition_audit where reason = 'Licence override: covering a vacancy'), 1, 'file: one Licence override audit row');
-- off duty, supervisor-type, pending renewal
select pg_temp.mk(2, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-5));
set local role authenticated;
insert into t_r values ('e', pg_temp.fm(2, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
select is((select reply->>'status' from t_r where k = 'e'), 'committed', 'file: moving an expired guard OFF duty is never blocked');
select pg_temp.mk(3, 'supervisor', 'reserve', null, null);
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');  -- the Deployment editor: a Deployment-restricted admin is refused by the gate first (PR 5)
set local role authenticated;
insert into t_r values ('f', pg_temp.fm(3, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve'));
reset role;
select is((select reply->>'licence_state' from t_r where k = 'f'), 'missing', 'file: a supervisor with no licence date is blocked (O1)');
-- report mode: filed, logged with the writer's own path
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.mk(4, 'guard', 'reserve', null, pg_temp.d(-5));
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('g', pg_temp.fm(4, 'assignment_order', 'd7d7d7d7-0000-4000-8000-000000000001', 'reserve'));
reset role;
select is((select reply->>'status' from t_r where k = 'g'), 'committed', 'file: report mode commits a blocked filing');
select is((select path from public.licence_posting_events where employee_id = pg_temp.g(4) and outcome = 'would_block'), 'gm_file_movement', 'file: report mode logs would_block with path gm_file_movement (not trigger)');
update public.licence_posting_settings set mode = 'enforce' where id;

-- ======================================================================================================================
-- 2. reversals
-- ======================================================================================================================
-- a REAL operation: a valid guard put on leave through the writer, licence lapses, the revert passes for the restricted admin
select pg_temp.mk(10, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('l10', pg_temp.fm(10, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
select is((select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(10) and movement_id = (select (reply->>'id')::uuid from t_r where k = 'l10') and superseded_at is null), 1,
  'reversal: the filing wrote one ledger row naming the new movement (a later revert has provenance)');
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(10);
set local role authenticated;
insert into t_r values ('r10', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'l10'), 10, 'on_sick_leave', 'on_duty'));
reset role;
select is((select reply->>'status' from t_r where k = 'r10'), 'committed', 'reversal: the revert of a REAL leave restores an expired guard (O2: allowed, kept flagged)');
select is((select status from public.employees where id = pg_temp.g(10)), 'on_duty', 'reversal: the guard is back on duty');
select is(pg_temp.ev(pg_temp.g(10), 'restored_flagged'), 1, 'reversal: logged restored_flagged');
-- a FORGED movement row for an expired guard HR took off duty by a plain edit: no ledger row, so it is unprovable
select pg_temp.mk(11, 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-5));
insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status, prior_status, prior_detachment_id)
values ('f7000000-0000-4000-8000-000000000011', pg_temp.g(11), 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-1), 'a7a7a7a7-0000-4000-8000-0000000000a2', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a2', now(), true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001');
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_r values ('r11', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty'));
reset role;
select is((select reply->>'reason' from t_r where k = 'r11'), 'licence_unprovable', 'forged: a revert justified only by a movement row is refused with the unprovable conflict (nothing written)');
select is((select status from public.employees where id = pg_temp.g(11)), 'on_sick_leave', 'forged: the guard is unmoved');
select is((select review_status from public.guard_movement_reports where id = 'f7000000-0000-4000-8000-000000000011'), 'acknowledged', 'forged: the movement is untouched');
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(11)), 0, 'forged: no grant row is left behind');
-- the reason box: refused for a restricted admin and an invalid reason, completed by the editor
set local role authenticated;
insert into t_r values ('r11b', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty', 'a perfectly good reason'));
reset role;
select is((select reply->>'reason' from t_r where k = 'r11b'), 'licence_unprovable', 'reason box: a restricted admin''s reason is refused (a weaker path than every other override)');
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('r11c', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty', repeat('x', 501)));
insert into t_r values ('r11d', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty', '   '));
insert into t_r values ('r11e', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty', null));
reset role;
select is((select count(*)::int from t_r where k in ('r11c', 'r11d', 'r11e') and reply->>'reason' = 'licence_unprovable' and (reply->>'can_override')::boolean), 3, 'reason box: a 501-character, a blank and a missing reason all leave the conflict (can_override true for the editor)');
set local role authenticated;
insert into t_r values ('r11f', pg_temp.rv('f7000000-0000-4000-8000-000000000011', 11, 'on_sick_leave', 'on_duty', 'verified by phone with HR'));
reset role;
select is((select reply->>'status' from t_r where k = 'r11f'), 'committed', 'reason box: the Deployment editor completes it with a reason');
select is(pg_temp.ev(pg_temp.g(11), 'overridden'), 1, 'reason box: exactly one overridden event');
select is((select reason from public.licence_posting_events where employee_id = pg_temp.g(11) and outcome = 'overridden'), 'verified by phone with HR', 'reason box: the event carries the editor''s reason');
select is((select actor_id::text from public.licence_posting_events where employee_id = pg_temp.g(11) and outcome = 'overridden'), 'a7a7a7a7-0000-4000-8000-0000000000a1', 'reason box: and the editor as actor');
select is((select count(*)::int from public.guard_movement_transition_audit where reason like '%Licence override: verified by phone with HR%'), 1, 'reason box: the audit row carries the Licence override suffix');
-- a reason on a call that HAS provenance changes nothing; a valid guard writes no override event
select pg_temp.mk(12, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
set local role authenticated;
insert into t_r values ('l12', pg_temp.fm(12, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
select is(
  (select reply->>'status' from (select pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'l12'), 12, 'on_sick_leave', 'on_duty', 'unneeded reason') as reply) x), 'committed',
  'reversal: a valid guard reverts');
select is(pg_temp.ev(pg_temp.g(12), 'overridden'), 0, 'reversal: no spurious override event for a valid guard');
-- replay of a spent operation
select pg_temp.mk(13, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
set local role authenticated;
insert into t_r values ('l13', pg_temp.fm(13, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(13);
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('r13a', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'l13'), 13, 'on_sick_leave', 'on_duty'));
reset role;
-- the same leave is filed again by hand (a plain edit puts the guard back on leave, then the old operation is "reverted" again)
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(13);
update public.guard_movement_reports set review_status = 'acknowledged' where id = (select (reply->>'id')::uuid from t_r where k = 'l13');
set local role authenticated;
insert into t_r values ('r13b', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'l13'), 13, 'on_sick_leave', 'on_duty'));
reset role;
select is((select reply->>'reason' from t_r where k = 'r13b'), 'licence_unprovable', 'replay: a spent / overtaken operation is not reversible a second time');

-- ======================================================================================================================
-- 3. bulk undo
-- ======================================================================================================================
select pg_temp.mk(20, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(21, 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-5));
set local role authenticated;
insert into t_r values ('l20', pg_temp.fm(20, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(20);
insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status, prior_status, prior_detachment_id)
values ('f7000000-0000-4000-8000-000000000021', pg_temp.g(21), 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-1), 'a7a7a7a7-0000-4000-8000-0000000000a2', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a2', now(), true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001');
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
create temp table t_b as select * from public.bulk_undo_guard_movement_rows(array[(select (reply->>'id')::uuid from t_r where k = 'l20'), 'f7000000-0000-4000-8000-000000000021'::uuid], array[null, null]::uuid[], false);
reset role;
select is((select o_undone from t_b where o_guard_id = pg_temp.g(20)), true, 'bulk undo: the row with provenance is undone');
select is((select o_skip_reason from t_b where o_guard_id = pg_temp.g(21)), 'licence_blocked', 'bulk undo: the blocked row without provenance is SKIPPED licence_blocked (the batch never raises)');
select is((select status from public.employees where id = pg_temp.g(21)), 'on_sick_leave', 'bulk undo: the skipped row left the employee untouched');
select is((select count(*)::int from public.guard_movement_reports where id = 'f7000000-0000-4000-8000-000000000021'), 1, 'bulk undo: and its movement row');
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
-- #2900 PR 3 file B: the legacy wrapper (it raised EWL01 on a skip) is owner-only; the rows API above is the only session entry, and it answers a skip as a row
select throws_ok($$select public.bulk_undo_guard_movement(array['f7000000-0000-4000-8000-000000000021'::uuid], array[null]::uuid[])$$, '42501', null, 'bulk undo: the legacy wrapper is denied to a Deployment editor (owner-only since PR 3 file B)');
reset role;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
create temp table t_b2 as select * from public.bulk_undo_guard_movement_rows(array['f7000000-0000-4000-8000-000000000021'::uuid], array[null]::uuid[], false, 'checked with the guard''s office');
reset role;
select is((select o_undone from t_b2), true, 'bulk undo: the editor''s batch reason completes the provenanceless row');
select is(pg_temp.ev(pg_temp.g(21), 'overridden'), 1, 'bulk undo: one overridden event for the provenanceless row only');

-- ======================================================================================================================
-- 4. bulk apply
-- ======================================================================================================================
select pg_temp.mk(30, 'guard', 'reserve', null, pg_temp.d(-5));       -- expired
select pg_temp.mk(31, 'guard', 'reserve', null, pg_temp.d(100));      -- valid
select pg_temp.mk(32, 'guard', 'reserve', null, null);                -- no date
select pg_temp.mk(33, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002', pg_temp.d(-5));   -- expired, already at the target
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
create temp table t_a as select * from public.bulk_apply_guard_movement(array[pg_temp.g(30), pg_temp.g(31), pg_temp.g(32), pg_temp.g(33)], 'assignment_order', pg_temp.d(0), 'bulk', 'd7d7d7d7-0000-4000-8000-000000000002', null);
reset role;
select is((select o_skip_reason from t_a where o_guard_id = pg_temp.g(30)), 'licence_expired', 'bulk apply: the expired person is skipped licence_expired');
select is((select o_skip_reason from t_a where o_guard_id = pg_temp.g(32)), 'licence_missing', 'bulk apply: a NULL date is skipped licence_missing');
select is((select o_applied from t_a where o_guard_id = pg_temp.g(31)), true, 'bulk apply: the valid person is applied beside the skipped ones (no abort)');
select is((select o_skip_reason is null from t_a where o_guard_id = pg_temp.g(33)), true, 'bulk apply: an expired guard already at the target store is NOT skipped (nothing would be posted)');
select is((select status from public.employees where id = pg_temp.g(30)), 'reserve', 'bulk apply: the skipped person is untouched');

-- ======================================================================================================================
-- 5. ACL matrix of migration B
-- ======================================================================================================================
select is(has_function_privilege('authenticated', 'public.licence_grant_reversal(uuid,uuid,uuid,text,uuid,text,text)', 'EXECUTE'), true, 'ACL: licence_grant_reversal allowed for authenticated');
select is(has_function_privilege('service_role', 'public.licence_grant_reversal(uuid,uuid,uuid,text,uuid,text,text)', 'EXECUTE'), true, 'ACL: licence_grant_reversal allowed for service_role (the INVOKER writers keep theirs)');
select is(has_function_privilege('anon', 'public.licence_grant_reversal(uuid,uuid,uuid,text,uuid,text,text)', 'EXECUTE'), false, 'ACL: licence_grant_reversal denied for anon');
select is(has_function_privilege('anon', 'public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)', 'EXECUTE'), false, 'ACL: licence_grant_reversal_request denied for anon');
select is(has_function_privilege('service_role', 'public.licence_request_override_set(uuid,text)', 'EXECUTE'), false, 'ACL: licence_request_override_set is authenticated-only');
select is(has_function_privilege('authenticated', 'public.licence_request_override_clear()', 'EXECUTE') or has_function_privilege('service_role', 'public.licence_request_override_clear()', 'EXECUTE'), false, 'ACL: there is no callable clear');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select is(public.licence_grant_reversal(null, 'f7000000-0000-4000-8000-0000000000ff', pg_temp.g(30), 'on_duty', null), 'proceed', 'F10: a service-role call issues nothing and does not raise');
reset role;

-- ======================================================================================================================
-- 6. stacked operations, loans, exits and the AWOL pair (rev 5, F3 / F4): real roles, enforce; every operation is filed through the writer (so its
--    ledger row exists), the licence lapses afterwards, the restricted admin reverses it
-- ======================================================================================================================
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP LWP D3', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
create function pg_temp.fmx(p_g int, p_type text, p_det uuid, p_expected text, p_extra jsonb default '{}') returns jsonb language plpgsql as $f$
begin
  return public.gm_file_movement(jsonb_build_object('expected_status', p_expected,
    'row', jsonb_build_object('guard_id', pg_temp.g(p_g), 'movement_type', p_type, 'detachment_id', p_det, 'effective_date', pg_temp.d(0)) || p_extra));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.cancel_loan(p_loan uuid, p_g int, p_patch_det uuid, p_exp_det uuid, p_reason jsonb default null) returns jsonb language plpgsql as $f$
begin
  return public.gm_cancel_loan_safely(jsonb_build_object('id', p_loan, 'from', 'borrowed',
    'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', auth.uid(), 'cancel_reason', 'pgtap'),
    'employee', jsonb_build_object('id', pg_temp.g(p_g), 'status', 'borrowed', 'detachment_id', p_patch_det, 'expected_status', 'borrowed', 'expected_detachment_id', p_exp_det)
                || case when p_reason is null then '{}'::jsonb else jsonb_build_object('licence_override_reason', p_reason) end,
    'linked', null,
    'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'cancelled', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'pgtap')));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.ret(p_mid uuid, p_reason text default null) returns jsonb language plpgsql as $f$
begin return public.gm_return_borrowed(p_mid, false, p_reason);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;

-- 6a. loan chain (F4): A -> borrowed at B (loan 1) -> borrowed at C (loan 2); the licence lapses; cancelling loan 2 passes (its ledger row), then loan 1 is
--     returned from B to A (the cancel re-activated loan 1's row). Failure caught: an earlier operation stranded by the later one's ledger row.
select pg_temp.mk(40, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('c1', pg_temp.fmx(40, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000002"}'));
insert into t_r values ('c2', pg_temp.fmx(40, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000002', 'borrowed', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000003"}'));
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(40);
set local role authenticated;
insert into t_r values ('c2x', pg_temp.cancel_loan((select (reply->>'id')::uuid from t_r where k = 'c2'), 40, 'd7d7d7d7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000003'));
reset role;
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(40)), 'borrowed/d7d7d7d7-0000-4000-8000-000000000002', 'chain: cancelling loan 2 puts the expired guard back at loan 1''s store (the cancel has provenance)');
set local role authenticated;
insert into t_r values ('c1r', pg_temp.ret((select (reply->>'id')::uuid from t_r where k = 'c1')));
reset role;
select is((select reply->>'status' from t_r where k = 'c1r'), 'returned', 'chain: then loan 1 returns although the licence lapsed meanwhile (the earlier operation is not stranded)');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(40)), 'on_duty/d7d7d7d7-0000-4000-8000-000000000001', 'chain: the guard is on duty at the home store');
select is(pg_temp.ev(pg_temp.g(40), 'restored_flagged'), 2, 'chain: both reversals logged restored_flagged (kept flagged, never silently cleared)');

-- #2900 PR 2 R2-B3 (catches a JSON array / object / number sent as licence_override_reason reading as visible text such as "[]" and overriding the provenance check of a loan cancel;
-- a chain whose ledger rows are gone is the unprovable case). Allow: the same cancel with a written string reason completes.
select pg_temp.mk(45, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
set local role authenticated;
insert into t_r values ('n1', pg_temp.fmx(45, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000002"}'));
insert into t_r values ('n2', pg_temp.fmx(45, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000002', 'borrowed', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000003"}'));
reset role;
delete from public.licence_applied_ops where employee_id = pg_temp.g(45);
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(45);
set local role authenticated;
insert into t_r values ('n2arr', pg_temp.cancel_loan((select (reply->>'id')::uuid from t_r where k = 'n2'), 45, 'd7d7d7d7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000003', '[]'::jsonb));
insert into t_r values ('n2ok', pg_temp.cancel_loan((select (reply->>'id')::uuid from t_r where k = 'n2'), 45, 'd7d7d7d7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000003', '"verified by phone"'::jsonb));
reset role;
select is((select reply->>'reason' from t_r where k = 'n2arr'), 'licence_unprovable', 'loan cancel: a JSON array as the override reason is no reason (R2-B3)');
select is((select reply->>'status' from t_r where k = 'n2ok'), 'committed', 'loan cancel: a written string reason still completes it (allow)');

-- 6b. loans: a REAL loan returns by hand and by the nightly job for an expired guard; a FORGED loan (guard really borrowed at T, loan row written by hand)
--     is refused by hand (conflict, nothing written) and closed as not_moved by the nightly job (guard stays at T, the run completes)
select pg_temp.mk(42, 'guard', 'borrowed', 'd7d7d7d7-0000-4000-8000-000000000002', pg_temp.d(-5));
insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
                                           prior_status, prior_detachment_id, borrowed_to_detachment_id, expected_return)
values ('f7000000-0000-4000-8000-000000000042', pg_temp.g(42), 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-3), 'a7a7a7a7-0000-4000-8000-0000000000a2', 'borrowed',
        'a7a7a7a7-0000-4000-8000-0000000000a2', now(), true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002', pg_temp.d(-1));
select pg_temp.mk(43, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(44, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
set local role authenticated;
insert into t_r values ('l43', pg_temp.fmx(43, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000002"}'));
insert into t_r values ('l44', pg_temp.fmx(44, 'on_duty_borrowed', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"borrowed_to_detachment_id":"d7d7d7d7-0000-4000-8000-000000000002"}'));
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id in (pg_temp.g(43), pg_temp.g(44));
update public.guard_movement_reports set expected_return = pg_temp.d(-1) where id = (select (reply->>'id')::uuid from t_r where k = 'l43');
set local role authenticated;
insert into t_r values ('r42', pg_temp.ret('f7000000-0000-4000-8000-000000000042'));
insert into t_r values ('r42t', pg_temp.ret('f7000000-0000-4000-8000-000000000042', E'\t'));
insert into t_r values ('r44', pg_temp.ret((select (reply->>'id')::uuid from t_r where k = 'l44')));
reset role;
select is((select reply->>'reason' from t_r where k = 'r42'), 'licence_unprovable', 'forged loan: the hand return of a loan row nobody filed through the writer is the unprovable conflict');
select is((select status from public.employees where id = pg_temp.g(42)), 'borrowed', 'forged loan: the guard is unmoved by the hand return');
-- #2900 PR 2 R1-B2 (catches a tab-only reason passing as an override reason on the hand return: the forged loan would return and the audit row would carry a blank reason)
select is((select reply->>'reason' from t_r where k = 'r42t'), 'licence_unprovable', 'forged loan: a tab-only override reason is no reason, the return stays the unprovable conflict');
select is((select reply->>'status' from t_r where k = 'r44'), 'returned', 'real loan: the hand return of an expired guard completes (O2)');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(44)), 'on_duty/d7d7d7d7-0000-4000-8000-000000000001', 'real loan: back on duty at the home store');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select public.cron_return_due_borrowed();
reset role;
select is((select status from public.employees where id = pg_temp.g(42)), 'borrowed', 'nightly: the forged loan leaves the guard at the store they are at (the run completes, no raise)');
select isnt((select returned_at from public.guard_movement_reports where id = 'f7000000-0000-4000-8000-000000000042'), null, 'nightly: the forged loan is still closed (not_moved), never left open for ever');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(43)), 'on_duty/d7d7d7d7-0000-4000-8000-000000000001', 'nightly: a real due loan of an expired guard is returned');
select is(pg_temp.ev(pg_temp.g(43), 'restored_flagged'), 1, 'nightly: and logged restored_flagged with provenance');

-- 6c. undo of an exit (F3): a mistaken exit of an expired guard is cancelled (single row and bulk) and the guard stays flagged; a plain edit after the exit
--     makes the cancel unprovable (overtaken exit)
select pg_temp.mk(50, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(51, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(52, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
select pg_temp.mk(53, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('x50', pg_temp.fmx(50, 'resigned', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"exit_sub_reason":"pay","desirable":true}'));
insert into t_r values ('x53', pg_temp.fmx(53, 'resigned', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty', '{"exit_sub_reason":"pay","desirable":true}'));
create temp table t_x as select * from public.bulk_apply_guard_movement(array[pg_temp.g(51), pg_temp.g(52)], 'resigned', pg_temp.d(0), 'bulk exit', null, null);
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id in (pg_temp.g(50), pg_temp.g(51), pg_temp.g(52), pg_temp.g(53));
set local role authenticated;
insert into t_r values ('u50', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'x50'), 50, (select status from public.employees where id = pg_temp.g(50)), 'on_duty'));
create temp table t_u as select * from public.bulk_undo_guard_movement_rows(
  (select array_agg(id order by guard_id) from public.guard_movement_reports where guard_id in (pg_temp.g(51), pg_temp.g(52)) and movement_type = 'resigned'),
  array[null, null]::uuid[], false);
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'u50'), null, 'exit undo: the single-row cancel of a mistaken exit of an expired guard passes (no EWL01)');
select is((select status from public.employees where id = pg_temp.g(50)), 'on_duty', 'exit undo: the guard is back on duty');
select is(pg_temp.ev(pg_temp.g(50), 'restored_flagged'), 1, 'exit undo: and stays flagged (restored_flagged logged once)');
select is((select count(*)::int from t_u where o_undone), 2, 'exit undo: a bulk exit of two expired guards is undone for both (rows API)');
select is((select count(*)::int from public.employees where id in (pg_temp.g(51), pg_temp.g(52)) and status = 'on_duty'), 2, 'exit undo: both bulk-exited guards are on duty again');
update public.employees set status = 'reserve' where id = pg_temp.g(53);   -- a plain HR edit after the exit: the exit is no longer the live operation
set local role authenticated;
insert into t_r values ('u53', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'x53'), 53, 'reserve', 'on_duty'));
reset role;
select is((select reply->>'reason' from t_r where k = 'u53'), 'licence_unprovable', 'exit undo: an exit overtaken by a plain edit is not reversible without a reason (overtaken exit)');

-- 6d. AWOL pair: leave -> apply_awol_unverified -> revert_awol_unverified -> the leave's cancel still has provenance (F4)
select pg_temp.mk(60, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(100));
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('a60', pg_temp.fmx(60, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 'on_duty'));
reset role;
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(60);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
insert into t_r values ('awol', jsonb_build_object('id', public.apply_awol_unverified(pg_temp.g(60), (select (reply->>'id')::uuid from t_r where k = 'a60'))));
insert into t_r values ('awolr', jsonb_build_object('r', public.revert_awol_unverified((select (reply->>'id')::uuid from t_r where k = 'awol'))));
reset role;
select isnt((select reply->>'id' from t_r where k = 'awol'), null, 'awol: the lapsed leave is flipped to awol_unverified');
select is((select (reply->>'r')::boolean from t_r where k = 'awolr'), true, 'awol: and the flip is reverted');
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('a60x', pg_temp.rv((select (reply->>'id')::uuid from t_r where k = 'a60'), 60, 'on_sick_leave', 'on_duty'));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'a60x'), null, 'awol: the leave''s cancel after an AWOL flip and back passes for an expired guard (the leave is not left unprovable)');
select is((select status from public.employees where id = pg_temp.g(60)), 'on_duty', 'awol: the guard is back on duty');

-- ======================================================================================================================
-- 7. gm_revert_request_bound (#2900 PR 4; was gm_revert_request_restoring_guard), closed home store (recheck R4): the grant is for the tuple the restore really writes, expired guard, enforce.
--    The ledger row of the transfer (applied by the request) is seeded as the owner; the caller is the Deployment editor. The guard, the restore store and the audit actor are derived
--    from the request now (a transfer restores its request.detachment_id), so the fixtures link the movement through the posting row the materializer writes (link evidence).
-- ======================================================================================================================
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d7d7d7d7-0000-4000-8000-000000000004', 'pgTAP LWP Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'terminated', pg_temp.d(-40));
create function pg_temp.rq(n int) returns uuid language sql immutable as $f$ select ('f7f7f7f7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- an expired guard on leave at the host store D1 whose approved transfer request (home store p_home) applied the leave; p_ledger seeds the ledger row
create function pg_temp.mkreq(n int, p_home uuid, p_ledger boolean) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-5));
  -- #2647 PR B R2-B2: the restore RPC only restores a request that links the movement it posted, so the request links one (applied and acknowledged: a dead movement would be released, not restored, R1-F2)
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
  values (('b7b7b7b7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, pg_temp.g(n), 'd7d7d7d7-0000-4000-8000-000000000001', 'assignment_order', pg_temp.d(-3), 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a3', true, 'on_duty');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, materialized_movement_id)
  values (pg_temp.rq(n), 'transfer', 'approved', pg_temp.g(n), 'a7a7a7a7-0000-4000-8000-0000000000a3', p_home, pg_temp.d(-3), null, pg_temp.d(-4), ('b7b7b7b7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid);
  insert into public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date)
  values (pg_temp.rq(n), ('b7b7b7b7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, pg_temp.g(n), 'transfer', pg_temp.d(-3));
  if p_ledger then
    insert into public.licence_applied_ops (employee_id, request_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid)
    values (pg_temp.g(n), pg_temp.rq(n), 'on_duty', p_home, 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', 0);
  end if;
end $f$;
create function pg_temp.rr(n int, p_home uuid, p_flag boolean) returns jsonb language plpgsql as $f$
begin
  -- p_home is only documentation now: the restore store is the request's own detachment_id (derived); p_flag = the confirm (unassign if the store closed)
  return public.gm_revert_request_bound(pg_temp.rq(n), 'approved',
    jsonb_build_object('status', 'cancelled', 'cancelled_at', now()),
    jsonb_build_object('reason', 'pgtap'), p_flag, null,
    p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.rq(n)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.rq(n)));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
select pg_temp.mkreq(70, 'd7d7d7d7-0000-4000-8000-000000000004', true);    -- confirmed unassign, with provenance
select pg_temp.mkreq(71, 'd7d7d7d7-0000-4000-8000-000000000004', true);    -- NOT confirmed, with provenance
select pg_temp.mkreq(72, 'd7d7d7d7-0000-4000-8000-000000000004', false);   -- confirmed, no ledger row
select pg_temp.mkreq(73, 'd7d7d7d7-0000-4000-8000-000000000002', true);    -- plain cancel to an open home store, with provenance
-- #2900 PR 0: a writer without Deployment edit can no longer file, revert or undo a movement; this step must SUCCEED, so the Deployment editor runs it (the restricted admin's refusals stay on a2).
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('q70', pg_temp.rr(70, 'd7d7d7d7-0000-4000-8000-000000000004', true));
insert into t_r values ('q71', pg_temp.rr(71, 'd7d7d7d7-0000-4000-8000-000000000004', false));
insert into t_r values ('q72', pg_temp.rr(72, 'd7d7d7d7-0000-4000-8000-000000000004', true));
insert into t_r values ('q73', pg_temp.rr(73, 'd7d7d7d7-0000-4000-8000-000000000002', false));
reset role;
select is((select reply->>'status' from t_r where k = 'q70'), 'restored', 'closed home: a confirmed cancel of an expired guard (grant for the pre-unassign tuple would raise EWL01) is restored');
select is((select status || '/' || coalesce(detachment_id::text, 'none') from public.employees where id = pg_temp.g(70)), 'on_duty/none', 'closed home: on duty with NO store (the grant tuple is (on_duty, NULL))');
select is((select status from public.guard_requests where id = pg_temp.rq(70)), 'cancelled', 'closed home: the request is cancelled');
select is(pg_temp.ev(pg_temp.g(70), 'restored_flagged'), 1, 'closed home: logged restored_flagged (kept flagged)');
select is((select reply->>'reason' from t_r where k = 'q71'), 'store_closed', 'closed home: the unconfirmed cancel still answers store_closed');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(71)), 'on_sick_leave/d7d7d7d7-0000-4000-8000-000000000001', 'closed home: and writes nothing to the guard');
select is((select count(*)::int from public.licence_posting_grants where employee_id = pg_temp.g(71)), 0, 'closed home: and leaves NO grant row behind (no stranded grant)');
select is((select reply->>'reason' from t_r where k = 'q72'), 'licence_unprovable', 'closed home: with no ledger row the confirmed cancel is the unprovable conflict');
select is((select status from public.guard_requests where id = pg_temp.rq(72)), 'approved', 'closed home: and the request keeps its status');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(73)), 'on_duty/d7d7d7d7-0000-4000-8000-000000000002', 'open home: a real transfer cancelled returns the expired guard to the home store');

-- ======================================================================================================================
-- 6. gm_commit_transition check_only (R2-B1, migration 20270120131500): the queue's "close request, guard already on duty" cancel locks the guard and
--    compares its status, and writes nothing to the guard or the licence ledger. Failure caught: a guard put on leave after the app's re-read still got
--    the request closed with "Guard already back on duty" (no employee object, so no lock and no compare).
-- ======================================================================================================================
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('f7000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mkrb(n int) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(300));
  insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status)
  values (pg_temp.mid(n), pg_temp.g(n), 'request_back_to_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(-1), 'a7a7a7a7-0000-4000-8000-0000000000a2', 'approved_back_to_duty');
end $f$;
create function pg_temp.try_rw(p jsonb) returns jsonb language plpgsql as $f$   -- gm_review_movement as the caller, a raise shown as a value
begin
  return public.gm_review_movement(p);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
-- the shortcut's cancel of an approved back-to-duty request; p_emp is the employee object after {id}
create function pg_temp.ck(n int, p_emp jsonb) returns jsonb language plpgsql as $f$
begin
  return pg_temp.core_ct(jsonb_build_object('id', pg_temp.mid(n), 'from', 'approved_back_to_duty', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(n)) || p_emp, 'linked', null,
    'audit', jsonb_build_object('from_status', 'approved_back_to_duty', 'to_status', 'cancelled', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'Guard already back on duty')));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
-- a VALID applying transition under #2834 / #2885 (steps 1b / 1c): a pending sick-leave movement applied to an on-duty guard; the positive control for the ledger = 0 above
create function pg_temp.mkap(n int) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(300));
  insert into public.guard_movement_reports (id, guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status)
  values (pg_temp.mid(n), pg_temp.g(n), 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001', pg_temp.d(0), 'a7a7a7a7-0000-4000-8000-0000000000a2', 'pending');
end $f$;
create function pg_temp.ap(n int) returns jsonb language plpgsql as $f$
begin
  return pg_temp.core_ct(jsonb_build_object('id', pg_temp.mid(n), 'from', 'pending',
    'update', jsonb_build_object('review_status', 'acknowledged', 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', 'd7d7d7d7-0000-4000-8000-000000000001'),
    'employee', jsonb_build_object('id', pg_temp.g(n), 'status', 'on_sick_leave', 'expected_status', 'on_duty'), 'linked', null,
    'audit', jsonb_build_object('from_status', 'pending', 'to_status', 'acknowledged', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'control')));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.mvs(n int) returns text language sql as $f$ select review_status from public.guard_movement_reports where id = pg_temp.mid(n) $f$;
-- the provenance ledger row an applied movement leaves: the 'op' note in licence_posting_grants is single-use (the employees trigger deletes it in the same
-- transaction and records licence_applied_ops), so the lasting row to count is licence_applied_ops for this guard and movement
create function pg_temp.ledger(n int) returns int language sql as $f$ select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(n) and movement_id = pg_temp.mid(n) $f$;
create function pg_temp.audits(n int) returns int language sql as $f$ select count(*)::int from public.guard_movement_transition_audit where movement_id = pg_temp.mid(n) $f$;

select pg_temp.mkrb(n) from generate_series(90, 95) n;
select pg_temp.mkap(99);
select pg_temp.mkap(100);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(92);   -- went on leave after the app's re-read
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('k90', pg_temp.ck(90, '{"expected_status":"on_duty","check_only":true}'));
insert into t_r values ('k91', pg_temp.ck(91, '{"expected_status":"on_duty"}'));
insert into t_r values ('k99', pg_temp.ap(99));
insert into t_r values ('k92', pg_temp.ck(92, '{"expected_status":"on_duty","check_only":true}'));
insert into t_r values ('k93', pg_temp.ck(93, '{"expected_status":"on_duty","check_only":true,"status":"on_sick_leave"}'));
insert into t_r values ('k94', pg_temp.ck(94, '{"check_only":true}'));
insert into t_r values ('k95', pg_temp.ck(95, '{"expected_status":"on_duty","check_only":true,"detachment_id":"d7d7d7d7-0000-4000-8000-000000000002"}'));
reset role;
-- allow: the status still matches
select is((select reply->>'status' from t_r where k = 'k90'), 'committed', 'check_only: a guard still in the expected status commits the cancel');
select is(pg_temp.mvs(90), 'cancelled', 'check_only: the request is cancelled');
select is(pg_temp.audits(90), 1, 'check_only: with its one transition-audit row');
select is((select status || '/' || detachment_id::text from public.employees where id = pg_temp.g(90)), 'on_duty/d7d7d7d7-0000-4000-8000-000000000001', 'check_only: the guard row is unchanged');
select is(pg_temp.ledger(90), 0, 'check_only: no licence ledger row is written');
-- control: the same payload WITHOUT check_only is an employee patch on an edge that neither applies nor reverts, which #2885 (step 1c) refuses; check_only is what makes the compare legal
select is((select reply->>'sqlstate' from t_r where k = 'k91'), '22023', 'control: the same payload without check_only is refused (22023, step 1c)');
select is(pg_temp.mvs(91), 'approved_back_to_duty', 'control: and nothing was written for it');
-- positive control: a transition that APPLIES (accepted by steps 1b / 1c) does write the ledger row, so the zero for check_only above has teeth
select is((select reply->>'status' from t_r where k = 'k99'), 'committed', 'control: a valid applying transition with an employee patch commits');
select is(pg_temp.ledger(99), 1, 'control: and writes a licence ledger row (what check_only skips)');
-- deny: the guard moved after the read
select is((select reply->>'reason' from t_r where k = 'k92'), 'guard_status', 'check_only: a guard who is no longer in the expected status is a guard_status conflict');
select is((select reply->>'current_status' from t_r where k = 'k92'), 'on_sick_leave', 'check_only: and the reply names the status found under the lock');
select is(pg_temp.mvs(92), 'approved_back_to_duty', 'check_only: the request is left open');
select is(pg_temp.audits(92), 0, 'check_only: and no transition-audit row is written');
select is((select status from public.employees where id = pg_temp.g(92)), 'on_sick_leave', 'check_only: the guard is untouched');
-- deny: check_only is compare-only
select is((select reply->>'sqlstate' from t_r where k = 'k93'), '22023', 'check_only: a status key beside it is refused (22023)');
select is(pg_temp.mvs(93), 'approved_back_to_duty', 'check_only: and nothing was written for it');
select is((select reply->>'sqlstate' from t_r where k = 'k94'), '22023', 'check_only: without expected_status it is refused (22023), never a silent no-check');
select is((select reply->>'sqlstate' from t_r where k = 'k95'), '22023', 'check_only: a detachment_id key beside it is refused (22023)');
select is(pg_temp.mvs(95), 'approved_back_to_duty', 'check_only: and nothing was written for it either');
-- deny: a non-admin cannot lock the guard (the compare needs the employees UPDATE policy), so the cancel is refused whole
select pg_temp.mkrb(96);
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a3');
set local role authenticated;
-- #2900 PR 3: the compare-only cancel is sent to gm_review_movement (expected_status is its own compare); a supervisor is refused at its gate with the same payload (it was P0002 at the guard row lock under RLS)
insert into t_r values ('k96', (select pg_temp.try_rw(jsonb_build_object('id', pg_temp.mid(96), 'from', 'approved_back_to_duty', 'to_status', 'cancelled', 'expected_status', 'on_duty', 'reason', 'Guard already back on duty'))));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'k96'), '42501', 'check_only: a supervisor is refused at the review entry point gate, not let through unchecked');
select is(pg_temp.mvs(96), 'approved_back_to_duty', 'check_only: and the request is left open');
-- deny (R4-B1): the payload names a DIFFERENT guard than the request's guard_id (the guard was corrected after the app's read); the named guard's
-- status matches, so only the movement binding stops it. Failure caught: the request of a guard on leave cancelled with "Guard already back on duty".
select pg_temp.mkrb(97);
select pg_temp.mkrb(98);
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_r values ('k97', pg_temp.ck(97, jsonb_build_object('id', pg_temp.g(98), 'expected_status', 'on_duty', 'check_only', true)));
reset role;
select is((select reply->>'status' from t_r where k = 'k97'), 'conflict', 'check_only: a guard that is not the request''s guard is a conflict');
select is(pg_temp.mvs(97), 'approved_back_to_duty', 'check_only: and the request is left open');
select is(pg_temp.audits(97), 0, 'check_only: and no transition-audit row is written');
select is((select status from public.employees where id = pg_temp.g(98)), 'on_duty', 'check_only: and the named guard is untouched');
select is(pg_temp.ledger(97) + pg_temp.ledger(98), 0, 'check_only: and no licence ledger row is written');
-- deny (R7-B1): check_only is legal on ONE edge only (approved_back_to_duty -> cancelled). Here it rides an APPLYING edge (pending -> flagged with applied_to_status and the guard's own prior_*),
-- which would skip steps 1b / 1c and commit the movement as applied with the guard untouched. Failure caught: a Deployment editor marking a pending request applied without the guard moving.
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
select throws_ok($$select pg_temp.core_ct(jsonb_build_object('id', pg_temp.mid(100), 'from', 'pending',
  'update', jsonb_build_object('review_status', 'flagged', 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', 'd7d7d7d7-0000-4000-8000-000000000001'),
  'employee', jsonb_build_object('id', pg_temp.g(100), 'expected_status', 'on_duty', 'check_only', true), 'linked', null,
  'audit', jsonb_build_object('from_status', 'pending', 'to_status', 'flagged', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'forged')))$$,
  '22023', 'gm_commit_transition: check_only is only for approved_back_to_duty -> cancelled', 'check_only: on an applying edge it is refused (22023), nothing committed as applied');
-- deny (R8-B1): check_only on its legal edge but with a linked walk-back naming ANOTHER guard's request. Step 3 would reopen that request
-- (review_status back to approved_back_to_duty, its order link cleared). Failure caught: the compare-only cancel rewriting an unrelated request.
select pg_temp.mkrb(101);
select pg_temp.mkrb(102);
update public.guard_movement_reports set review_status = 'back_to_duty' where id = pg_temp.mid(102);   -- a completed request
select throws_ok($$select pg_temp.core_ct(jsonb_build_object('id', pg_temp.mid(101), 'from', 'approved_back_to_duty',
  'update', jsonb_build_object('review_status', 'cancelled'),
  'employee', jsonb_build_object('id', pg_temp.g(101), 'expected_status', 'on_duty', 'check_only', true),
  'linked', jsonb_build_object('id', pg_temp.mid(102), 'update', jsonb_build_object('review_status', 'approved_back_to_duty', 'resulting_movement_id', null),
    'audit', jsonb_build_object('from_status', 'back_to_duty', 'to_status', 'approved_back_to_duty', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'forged')),
  'audit', jsonb_build_object('from_status', 'approved_back_to_duty', 'to_status', 'cancelled', 'actor_id', auth.uid(), 'actor_role', 'admin', 'reason', 'Guard already back on duty')))$$,
  '22023', 'gm_commit_transition: check_only takes no linked walk-back', 'check_only: a linked walk-back beside it is refused (22023)');
select is(pg_temp.mvs(102), 'back_to_duty', 'check_only: and the other guard''s completed request stays completed');

select * from finish();
rollback;
