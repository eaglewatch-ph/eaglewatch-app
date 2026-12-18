-- Proof for public.bulk_undo_guard_movement(uuid[], uuid[]) after migration E of PR 4b (20261118120400_bulk_undo_lock_order_relief_rls.sql).
-- No pgTAP covered this function before. Run by `supabase test db`.
--
-- What E changes (#1713): the function used to lock each MOVEMENT row first (select ... for update) and only then update the guard's
-- EMPLOYEES row, while gm_file_movement / gm_commit_transition / bulk_apply_guard_movement lock the employee first and the movement second, so a
-- bulk undo racing a single-movement transition could deadlock (40P01). E locks every guard the call can touch in id order BEFORE any movement
-- row, and refuses (55000, non-retryable) a movement whose guard_id changed between that read and its own lock instead of locking an employee after a movement.
--
--   1. shape: SECURITY INVOKER, proconfig exactly {search_path=public} (no lock_timeout), ACL = owner + authenticated + service_role, nothing for anon / PUBLIC
--   2. behaviour parity on synthetic fixtures (an applied resignation, an assignment order, skipped rows, the episode arm, two movements of one guard)
--   3. who may undo (#2900 PR 3): an admin without Deployment edit is refused 42501 with nothing written; a Deployment editor's undo goes through even for a guard the caller's RLS hides
--      (this replaced the R2-F4 55000 refusal, which relied on the INVOKER body reading under the caller's RLS)
--   4. text tripwire for the lock order and the 55000 raise position (a second-session interleaving is still not provable in one transaction; runtime
--      interleavings stay unproven, owner decision O6)
--
-- PR 3b-1 (#1778, task B5; migration 20261128100000_closed_store_batch_paths.sql) re-implements this integer function as a WRAPPER over the new per-row API
-- public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean DEFAULT false) and moves 4b E's body (employee-first pre-lock, the 55000 refusal, no 40001)
-- into the rows function byte for byte, adding the closed-store check. So this file now also pins:
--   5. the rows API: shape and ACL; a mixed batch where a movement whose old store has closed is refused per row ('store_closed': movement, employee and
--      episode untouched) while the others undo fully; skip reasons; the paired-episode order; the unassign flag path ("Undo without a store"); the 55000
--      refusal and the text tripwires of section 3 / 4 now on the rows function (plus the bounded store pre-lock: FOR SHARE after the guard pre-lock,
--      the 5s transaction-local set_config around it, restored after)
--   6. the legacy wrapper contract: (a) an all-clear batch returns the same integer as before, (b) a batch with ANY closed-store skip raises P0001 and undoes NOTHING,
--      (c) a batch skipped only for other reasons keeps today's silent behaviour; the wrapper never passes the flag
-- The two-session proofs (store held past 5 s -> 55P03 and nothing undone; bulk undo vs a Guard Request cancel of the same movement, no 40P01) are
-- scripts/sql-arms/20261128100000-closed-store-batch-race.mjs.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back. The function is SECURITY INVOKER and reads auth.uid() from the
-- claims, so the fixtures run as the privileged connection with a claims GUC (RLS is not under test here).
begin;
create extension if not exists pgtap with schema extensions;
select plan(153);

insert into auth.users (id, email, aud, role) values
  ('b7b7b7b7-0000-4000-8000-0000000000a1', 'pgtap-bug-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP BUG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP BUG D1', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP BUG D2', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int)   returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('f7f7f7f7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.as_admin() returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"b7b7b7b7-0000-4000-8000-0000000000a1","role":"authenticated"}', true)
$f$;
-- a TERMINATED store (PR 3b-1): the old store a guard would be restored onto
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP BUG Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31');
-- one guard per scenario, on duty at D1
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001' from generate_series(1, 12) n;
-- a movement of guard n; p_prior_status is the snapshot the undo restores
-- p_eff: a resignation undo is only proven when the closed episode's end date (the run day) is within 45 days of the
-- effective date, so the resignation fixtures pass the run day instead of a fixed date that ages out
create function pg_temp.mv(p_id uuid, n int, p_type text, p_review text, p_applied boolean, p_prior text, p_prior_det uuid default 'd7d7d7d7-0000-4000-8000-000000000001', p_det uuid default 'd7d7d7d7-0000-4000-8000-000000000001',
                           p_eff date default '2026-11-01')
returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by,
                                             applied_to_status, prior_status, prior_detachment_id)
  values (p_id, pg_temp.g(n), p_det, p_type, p_eff, p_review, 'b7b7b7b7-0000-4000-8000-0000000000a1',
          p_applied, p_prior, p_prior_det)
$f$;
create temp table t_r(k text primary key, v text);

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'bulk_undo_guard_movement', array['uuid[]', 'uuid[]'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure), false, 'it is SECURITY INVOKER');
select is((select prorettype::regtype::text from pg_proc where oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure), 'integer', 'it returns integer');
select is((select proconfig from pg_proc where oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure),
          array['search_path=public'], 'proconfig is exactly search_path=public (h33: carried as is, no lock_timeout added)');
select is(has_function_privilege('anon', 'public.bulk_undo_guard_movement(uuid[], uuid[])', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.bulk_undo_guard_movement(uuid[], uuid[])', 'EXECUTE'), false, 'authenticated can no longer execute the legacy wrapper (#2900 PR 3 file B)');
select is(has_function_privilege('service_role', 'public.bulk_undo_guard_movement(uuid[], uuid[])', 'EXECUTE'), false, 'service_role can no longer execute it either');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure),
          array['postgres'], 'the ACL is exactly the owner (owner-only after file B)');
select is((select count(*)::int from pg_proc where proname = 'bulk_undo_guard_movement' and pronamespace = 'public'::regnamespace), 1,
          'exactly one bulk_undo_guard_movement overload exists');

-- the rows API (PR 3b-1): same signature family, an extra flag, a per-row result
select has_function('public', 'bulk_undo_guard_movement_rows', array['uuid[]', 'uuid[]', 'boolean', 'text'], 'the rows API exists');
select is((select prosecdef from pg_proc where oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure), true, 'the rows API is SECURITY DEFINER (#2900 PR 3)');
select is((select proconfig from pg_proc where oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure),
          array['search_path=public, pg_temp', 'lock_timeout=5s'], 'rows API proconfig is exactly search_path=public, pg_temp and lock_timeout=5s (h33, F5)');
select is((select proargnames from pg_proc where oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure),
          array['p_movement_ids', 'p_episode_ids', 'p_unassign_if_store_closed', 'p_licence_override_reason', 'o_movement_id', 'o_undone', 'o_skip_reason', 'o_unassigned', 'o_closed_store_id', 'o_guard_id'],
          'the rows API result columns (o_guard_id last: the audit trail names the guard of a deleted movement, R1-F2)');
select is((select pg_get_expr(p.proargdefaults, 0) from pg_proc p where p.oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure), 'false, NULL::text',
          'the unassign flag defaults to false');
select is(has_function_privilege('anon', 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)', 'EXECUTE'), false, 'anon cannot execute the rows API');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure),
          array['authenticated', 'postgres', 'service_role'], 'the rows API ACL is exactly the owner, authenticated and service_role (no PUBLIC)');
select is((select count(*)::int from pg_proc where proname = 'bulk_undo_guard_movement_rows' and pronamespace = 'public'::regnamespace), 1, 'exactly one rows overload');

-- ===== 2. behaviour parity ===================================================================================================
-- no caller
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select public.bulk_undo_guard_movement(array[pg_temp.mid(1)], array[null::uuid]) $$, '42501', 'Not signed in or the account is not active', 'without a caller: refused 42501 (the DEFINER gate)');
select pg_temp.as_admin();
-- an active admin-tier caller from here on: the real bulk apply of section 2 (b) and the audit read of section 7 are gated on it (was set only in section 3)
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a1';

-- an empty call is a no-op
select is(public.bulk_undo_guard_movement('{}'::uuid[], '{}'::uuid[]), 0, 'an empty call returns 0');

-- (a) an applied, acknowledged resignation with its closed episode: the guard goes back to prior_status, the movement is deleted, the closed episode reopens
select pg_temp.mv(pg_temp.mid(1), 1, 'resigned', 'acknowledged', true, 'on_duty', p_eff => (now() at time zone 'Asia/Manila')::date);
update public.employees set status = 'resigned' where id = pg_temp.g(1);
select is((select status from public.employees where id = pg_temp.g(1)), 'resigned', 'fixture: the guard is resigned');
insert into t_r select 'epi1', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(1) and exit_reason = 'resigned';
select is((select count(*)::int from t_r where k = 'epi1'), 1, 'fixture: the resignation closed the guard''s episode');
update public.employee_employment_episodes set exit_sub_reason = 'pay', exit_movement_id = pg_temp.mid(1) where id = (select v::uuid from t_r where k = 'epi1');
insert into t_r values ('ret1', public.bulk_undo_guard_movement(array[pg_temp.mid(1)], array[(select v::uuid from t_r where k = 'epi1')])::text);
select is((select v from t_r where k = 'ret1'), '1', 'the resignation undo returns 1');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'the guard is back to prior_status');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(1)), 0, 'the movement is deleted');
select results_eq($$ select id::text, exit_reason, end_date, exit_sub_reason, exit_movement_id::text from public.employee_employment_episodes where employee_id = pg_temp.g(1) $$,
                  $$ select v, null::text, null::date, null::text, null::text from t_r where k = 'epi1' $$,
                  'the episode arm: the status-flip episode is deleted, the closed one is reopened with its exit facts cleared (exactly one episode)');

-- (b) an assignment order built by a REAL bulk apply (the old fixture wrote the guard as issued_assignment_order, a state bulk apply never leaves: it writes
-- on_duty at the new store): status AND detachment restored, and the guard IS still in the applied state (bulk_undo_in_applied_state_still_undoes)
insert into t_r select 'mid2', o_movement_id::text from public.bulk_apply_guard_movement(array[pg_temp.g(2)], 'assignment_order', '2026-11-01'::date, 'pgtap', 'd7d7d7d7-0000-4000-8000-000000000002'::uuid, null::date);
select is((select count(*)::int from t_r where k = 'mid2'), 1, 'fixture: a real bulk apply filed the assignment order');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(2) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000002'::text) $$, 'fixture: bulk apply left the guard on duty at the new store (the applied state the undo check expects)');
insert into t_r values ('ret2', public.bulk_undo_guard_movement(array[(select v::uuid from t_r where k = 'mid2')], array[null::uuid])::text);
select is((select v from t_r where k = 'ret2'), '1', 'the assignment order undo returns 1 (the guard is still in the applied state)');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(2) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000001'::text) $$, 'an assignment order: status and detachment restored');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(2)), 0, 'the assignment order movement is deleted');

-- (c) a non-acknowledged id and a not-applied id are skipped, the return counts only undone rows
select pg_temp.mv(pg_temp.mid(3), 3, 'on_sick_leave', 'pending', false, 'on_duty');
select pg_temp.mv(pg_temp.mid(4), 4, 'on_sick_leave', 'acknowledged', false, 'on_duty');
select pg_temp.mv(pg_temp.mid(5), 5, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(3), pg_temp.g(4), pg_temp.g(5));
insert into t_r values ('ret3', public.bulk_undo_guard_movement(array[pg_temp.mid(3), pg_temp.mid(4), pg_temp.mid(5), pg_temp.mid(99)], array[null, null, null, null]::uuid[])::text);
select is((select v from t_r where k = 'ret3'), '1', 'two skipped rows and an unknown id: the return counts only the one undone row');
select results_eq($$ select status from public.employees where id in (pg_temp.g(3), pg_temp.g(4)) $$, $$ values ('on_sick_leave'::text), ('on_sick_leave'::text) $$,
                  'the skipped rows left their guards untouched');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.mid(3), pg_temp.mid(4))), 2, 'the skipped movements are kept');
select is((select status from public.employees where id = pg_temp.g(5)), 'on_duty', 'the acknowledged, applied row was undone');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(5)), 0, 'the undone movement is deleted');

-- (d) two movements of the same guard in one call. REVISED (#1752): the old fixture gave two unrelated snapshots and let the LAST one in the array win while the
-- guard sat in a state neither movement had left; a movement is now only undone while the guard still shows the state THAT movement left. So the movements
-- form a real chain (vacation leave came after sick leave: its prior_status is on_sick_leave) and the given order matters: newest first undoes both,
-- oldest first keeps the older one (its guard has already moved on to the newer state).
select pg_temp.mv(pg_temp.mid(6), 6, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(7), 6, 'on_vacation_leave', 'acknowledged', true, 'on_sick_leave');
select pg_temp.mv(pg_temp.mid(8), 7, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(9), 7, 'on_vacation_leave', 'acknowledged', true, 'on_sick_leave');
update public.employees set status = 'on_vacation_leave' where id in (pg_temp.g(6), pg_temp.g(7));
insert into t_r values ('ret4', public.bulk_undo_guard_movement(array[pg_temp.mid(7), pg_temp.mid(6)], array[null, null]::uuid[])::text);
select is((select v from t_r where k = 'ret4'), '2', 'guard 6, newest movement first: both are undone, the return is 2');
select results_eq($$ select status from public.employees where id = pg_temp.g(6) $$, $$ values ('on_duty'::text) $$,
                  'guard 6 (newest first): each snapshot is applied in turn, the guard ends on the oldest movement''s prior status');
select results_eq($$ select o_movement_id, o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(8), pg_temp.mid(9)], array[null, null]::uuid[]) $$,
                  $$ values (pg_temp.mid(8), false, 'guard_moved'::text), (pg_temp.mid(9), true, null::text) $$,
                  'guard 7, OLDEST first: the older sick-leave movement is skipped (the guard is on vacation leave now), the newer one is undone');
select results_eq($$ select status from public.employees where id = pg_temp.g(7) $$, $$ values ('on_sick_leave'::text) $$, 'guard 7: ends on the vacation movement''s prior status');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(8)), 1, 'guard 7: the skipped older movement is kept');
select pg_temp.mv(pg_temp.mid(10), 8, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(11), 8, 'on_vacation_leave', 'acknowledged', true, 'on_sick_leave');
update public.employees set status = 'on_vacation_leave' where id = pg_temp.g(8);
insert into t_r values ('ret5', public.bulk_undo_guard_movement(array[pg_temp.mid(11), pg_temp.mid(10)], array[null, null]::uuid[])::text);
select results_eq($$ select status from public.employees where id = pg_temp.g(8) $$, $$ values ('on_duty'::text) $$,
                  'guard 8 (newest first again): the guard ends on the oldest movement''s prior status');

-- (e) a guard in the middle of several is locked once per call: two guards, ids given in descending order, both undone (the pre-lock sorts, the loop does not)
select pg_temp.mv(pg_temp.mid(12), 12, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(13), 11, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(11), pg_temp.g(12));
select is(public.bulk_undo_guard_movement(array[pg_temp.mid(12), pg_temp.mid(13)], array[null, null]::uuid[]), 2,
          'guards given in descending id order are both undone (the loop keeps the given order)');
select is((select count(*)::int from public.employees where id in (pg_temp.g(11), pg_temp.g(12)) and status = 'on_duty'), 2, 'both guards are back on duty');

-- ===== 3. who may undo in bulk (replaces the 55000 hidden-guard refusal of R2-F4) =========================================================
-- BEFORE #2900 PR 3 the rows function was SECURITY INVOKER: a test-local RESTRICTIVE SELECT policy hid guard 16 from the signed-in admin, the pre-lock missed it and its movement was refused 55000
-- (RLS decided what the caller could lock). It is DEFINER now and runs as the owner, so RLS no longer sees the caller there: the protection moved to the gate (_gm_require('deployment_edit'), 42501, first
-- statement, before any lock). Treatment (b): the same call, by an admin without Deployment edit, is refused 42501 with nothing written; a Deployment editor's undo goes through even with the hiding
-- policy in place (the owner-run body does not depend on what the caller's RLS shows). The 55000 raise itself (a movement whose guard changed between the pre-lock and its own lock) stays as the text tripwire of section 4.
-- Three guards on sick leave with an acknowledged, applied movement each; user a2 is an admin whose Deployment section is restricted (read-only).
insert into auth.users (id, email, aud, role) values ('b7b7b7b7-0000-4000-8000-0000000000a2', 'pgtap-bug-ro@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a1';
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001' from generate_series(14, 16) n;
select pg_temp.mv(pg_temp.mid(14), 14, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(15), 15, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(16), 16, 'on_sick_leave', 'acknowledged', true, 'on_duty');
create policy bug_t_hide_16 on public.employees as restrictive for select to authenticated
  using (id <> 'e7e7e7e7-0000-4000-8000-000000000016'::uuid);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b7b7b7b7-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select * from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(14), pg_temp.mid(15), pg_temp.mid(16)], array[null, null, null]::uuid[]) $$,
                 '42501', null,
                 'an admin without Deployment edit is refused 42501 by the rows API gate (catches a DEFINER undo that lets a read-only admin delete movements and revert guards)');
select throws_ok($$ select * from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(14), pg_temp.mid(15), pg_temp.mid(16)], array[null, null, null]::uuid[], true) $$,
                 '42501', null,
                 'and so is a call carrying the unassign flag (the flag never bypasses the gate)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.mid(14), pg_temp.mid(15), pg_temp.mid(16))), 3,
          'the refusals wrote nothing: the three movements are NOT deleted');
select is((select count(*)::int from public.employees where id in (pg_temp.g(14), pg_temp.g(15), pg_temp.g(16)) and status = 'on_sick_leave'), 3,
          'and their guards were NOT reverted (all three still on sick leave)');
-- allow: a Deployment editor's undo goes through, hidden guard 16 included (the hiding policy is still in place: the DEFINER body does not read as the caller)
set local role authenticated;
select pg_temp.as_admin();
select is((select count(*)::int from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(14), pg_temp.mid(15), pg_temp.mid(16)], array[null, null, null]::uuid[]) where o_undone), 3,
          'a Deployment editor undoes all three, the guard hidden by the caller''s RLS included (catches an undo that still depends on the caller''s row visibility)');
reset role;
drop policy bug_t_hide_16 on public.employees;
select is((select count(*)::int from public.employees where id in (pg_temp.g(14), pg_temp.g(15), pg_temp.g(16)) and status = 'on_duty'), 3, 'the three guards are back on duty');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.mid(14), pg_temp.mid(15), pg_temp.mid(16))), 0, 'the three movements are deleted');
select pg_temp.as_admin();

-- ===== 5. the rows API: closed-store check, skip reasons, pairing, the unassign flag =====================================================
-- no caller
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select * from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(1)], array[null::uuid]) $$, '42501', 'Not signed in or the account is not active', 'rows API without a caller: refused 42501 (the DEFINER gate)');
select pg_temp.as_admin();
select is((select count(*)::int from public.bulk_undo_guard_movement_rows('{}'::uuid[], '{}'::uuid[])), 0, 'an empty rows call returns no rows');

insert into public.employees (id, employee_type, status, detachment_id) values
  (pg_temp.g(20), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002'),   -- AO to D2, prior store D1 (open); on duty at D2 = the state bulk apply leaves (was issued_assignment_order, #1752)
  (pg_temp.g(21), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002'),   -- AO to D2, prior store D3 (CLOSED)
  (pg_temp.g(22), 'guard', 'on_sick_leave',           'd7d7d7d7-0000-4000-8000-000000000001'),   -- a pending movement: not undoable
  (pg_temp.g(23), 'guard', 'on_sick_leave',           'd7d7d7d7-0000-4000-8000-000000000003'),   -- stranded ON the closed store: a status-only undo
  (pg_temp.g(24), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002');   -- AO, prior store open (flag with no conflict)
select pg_temp.mv(pg_temp.mid(20), 20, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(21), 21, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000003', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(22), 22, 'on_sick_leave',    'pending',      false, 'on_duty');
select pg_temp.mv(pg_temp.mid(23), 23, 'on_sick_leave',    'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(24), 24, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
insert into t_r select 'epi21', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(21) and exit_reason is null;
select is((select count(*)::int from t_r where k = 'epi21'), 1, 'fixture: guard 21 has one open episode');

-- (a) the mixed batch, flag off: guard 21's old store is closed, so ONLY that row is refused; its paired episode must not be repaired
create temp table t_rows as
  select row_number() over () as n, o.* from public.bulk_undo_guard_movement_rows(
    array[pg_temp.mid(20), pg_temp.mid(21), pg_temp.mid(22), pg_temp.mid(23), pg_temp.mid(99)],
    array[null, (select v::uuid from t_r where k = 'epi21'), null, null, null]::uuid[]) o;
select results_eq($$ select o_movement_id, o_undone, o_skip_reason, o_unassigned, o_closed_store_id, o_guard_id from t_rows order by n $$,
  $$ values (pg_temp.mid(20), true,  null::text,           false, null::uuid, pg_temp.g(20)),
            (pg_temp.mid(21), false, 'store_closed'::text, false, 'd7d7d7d7-0000-4000-8000-000000000003'::uuid, pg_temp.g(21)),
            (pg_temp.mid(22), false, 'not_undoable'::text, false, null::uuid, null::uuid),
            (pg_temp.mid(23), true,  null::text,           false, null::uuid, pg_temp.g(23)),
            (pg_temp.mid(99), false, 'not_undoable'::text, false, null::uuid, null::uuid) $$,
  'mixed batch: 20 undone, 21 store_closed (closed store id reported), 22 not_undoable (pending), 23 undone (a status-only undo of a stranded guard), 99 not_undoable, in the given order; o_guard_id names the movement''s guard (null when the movement is not undoable)');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(20) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000001'::uuid) $$, 'guard 20: status AND store restored');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(20)), 0, 'guard 20: the movement is deleted');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(21) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000002'::uuid) $$, 'guard 21 (refused): the employee is untouched');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(21)), 1, 'guard 21 (refused): the movement row is KEPT');
select results_eq($$ select id::text, exit_reason from public.employee_employment_episodes where employee_id = pg_temp.g(21) $$,
                  $$ select v, null::text from t_r where k = 'epi21' $$, 'guard 21 (refused): NO episode repair ran (the open episode is still the only one, unchanged)');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(23) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000003'::uuid) $$, 'guard 23: status restored, the closed store it already sat on is kept (not newly placed)');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(23)), 0, 'guard 23: the movement is deleted');
select results_eq($$ select status from public.employees where id = pg_temp.g(22) $$, $$ values ('on_sick_leave'::text) $$, 'guard 22 (not undoable): untouched');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(22)), 1, 'guard 22 (not undoable): the movement is kept');

-- (b) the unassign flag ("Undo without a store") for ONLY the refused movement
create temp table t_flag as select * from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(21)], array[null]::uuid[], true);
select results_eq($$ select o_movement_id, o_undone, o_skip_reason, o_unassigned, o_closed_store_id, o_guard_id from t_flag $$,
  $$ values (pg_temp.mid(21), true, null::text, true, 'd7d7d7d7-0000-4000-8000-000000000003'::uuid, pg_temp.g(21)) $$,
  'flag path: undone, o_unassigned = true, the closed store id and the guard id reported (the audit metadata store_closed_unassigned is built from them by the caller; the movement row is deleted, R1-F2)');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(21) $$,
                  $$ values ('on_duty'::text, null::uuid) $$, 'flag path: the guard gets prior_status and NO store');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(21)), 0, 'flag path: the movement is deleted');
create temp table t_flag2 as select * from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(24)], array[null]::uuid[], true);
select results_eq($$ select o_undone, o_skip_reason, o_unassigned, o_closed_store_id from t_flag2 $$, $$ values (true, null::text, false, null::uuid) $$,
                  'flag on, old store open: a normal undo, o_unassigned = false');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(24) $$,
                  $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000001'::uuid) $$, 'flag on, old store open: the old store IS restored');

-- (c) the paired episodes of an offboarding undo stay paired when the arrays are not in guard order
insert into public.employees (id, employee_type, status, detachment_id) values
  (pg_temp.g(25), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001'),
  (pg_temp.g(26), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001');
select pg_temp.mv(pg_temp.mid(25), 25, 'resigned', 'acknowledged', true, 'on_duty', p_eff => (now() at time zone 'Asia/Manila')::date);
select pg_temp.mv(pg_temp.mid(26), 26, 'resigned', 'acknowledged', true, 'on_duty', p_eff => (now() at time zone 'Asia/Manila')::date);
update public.employees set status = 'resigned' where id in (pg_temp.g(25), pg_temp.g(26));
insert into t_r select 'epi25', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(25) and exit_reason = 'resigned';
insert into t_r select 'epi26', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(26) and exit_reason = 'resigned';
select is((select count(*)::int from t_r where k in ('epi25', 'epi26')), 2, 'fixture: both resignations closed an episode');
create temp table t_rows2 as
  select o.* from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(26), pg_temp.mid(25)],
    array[(select v::uuid from t_r where k = 'epi26'), (select v::uuid from t_r where k = 'epi25')]) o;
select results_eq($$ select o_movement_id, o_undone from t_rows2 $$, $$ values (pg_temp.mid(26), true), (pg_temp.mid(25), true) $$, 'both resignation undos return in the given (shuffled) order');
select results_eq($$ select id::text, exit_reason, end_date from public.employee_employment_episodes where employee_id = pg_temp.g(25) $$,
                  $$ select v, null::text, null::date from t_r where k = 'epi25' $$, 'guard 25: ITS closed episode is the one reopened (pairing kept with shuffled arrays)');
select results_eq($$ select id::text, exit_reason, end_date from public.employee_employment_episodes where employee_id = pg_temp.g(26) $$,
                  $$ select v, null::text, null::date from t_r where k = 'epi26' $$, 'guard 26: ITS closed episode is the one reopened');

-- ===== 6. the legacy integer wrapper (old app code against the new migration) ===========================================================
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002' from generate_series(28, 34) n;   -- on duty at D2: the state an AO to D2 leaves (was issued_assignment_order, #1752)
-- (a) an all-clear batch: the same integer as before
select pg_temp.mv(pg_temp.mid(28), 28, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(29), 29, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select is(public.bulk_undo_guard_movement(array[pg_temp.mid(28), pg_temp.mid(29)], array[null, null]::uuid[]), 2, 'wrapper (a): an all-clear batch returns 2, as before');
select is((select count(*)::int from public.employees where id in (pg_temp.g(28), pg_temp.g(29)) and status = 'on_duty' and detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001'), 2,
          'wrapper (a): both guards are back on duty at the old store');
-- (b) ANY closed-store skip: P0001 and NOTHING is undone (the whole legacy call rolls back, including the row processed before the refused one)
select pg_temp.mv(pg_temp.mid(30), 30, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(31), 31, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000003', 'd7d7d7d7-0000-4000-8000-000000000002');
select throws_ok($$ select public.bulk_undo_guard_movement(array[pg_temp.mid(30), pg_temp.mid(31)], array[null, null]::uuid[]) $$, 'P0001',
                 'bulk_undo_guard_movement: 1 undo(s) refused because the old store has closed; update the app or undo them one at a time',
                 'wrapper (b): a mixed batch raises P0001 with the actionable message');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.mid(30), pg_temp.mid(31))), 2, 'wrapper (b): NOTHING undone: both movements still exist');
select is((select count(*)::int from public.employees where id in (pg_temp.g(30), pg_temp.g(31)) and status = 'on_duty' and detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002'), 2,
          'wrapper (b): NOTHING undone: both guards are unchanged (the one processed before the refused row was rolled back too)');
-- (c) skipped only for non-closed-store reasons: today's silent behaviour (count of the undone ones)
select pg_temp.mv(pg_temp.mid(32), 32, 'on_sick_leave', 'pending', false, 'on_duty');
select pg_temp.mv(pg_temp.mid(33), 33, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select is(public.bulk_undo_guard_movement(array[pg_temp.mid(32), pg_temp.mid(33), pg_temp.mid(98)], array[null, null, null]::uuid[]), 1,
          'wrapper (c): a pending row and an unknown id are skipped silently, the return counts only the undone row');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(32)), 1, 'wrapper (c): the skipped movement is kept');
select is((select count(*)::int from public.employees where id = pg_temp.g(31) and detachment_id is null), 0, 'the wrapper never unassigns a guard');

-- ===== 7. a moved-on guard is skipped (#1752): guard_moved, nothing written for the row ===========================================================
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001' from generate_series(40, 52) n;
-- the audit trigger stamps every row of one transaction with the same changed_at: move a movement's newest audit rows to a distinct, rising time so the
-- "latest apply event" rule sees a real order
create function pg_temp.audit_at(p_mid uuid, p_secs int) returns void language sql as $f$
  update public.guard_movement_audit set changed_at = now() + make_interval(secs => p_secs) where movement_id = p_mid and changed_at = now()
$f$;

-- (a) bulk_undo_moved_on_status: a sick-leave movement whose guard is now suspended; the episode id paired with it must stay untouched
select pg_temp.mv(pg_temp.mid(40), 40, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'suspended' where id = pg_temp.g(40);
insert into t_r select 'epi40', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(40) and exit_reason is null;
select results_eq($$ select o_movement_id, o_undone, o_skip_reason, o_unassigned, o_closed_store_id, o_guard_id
                       from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(40)], array[(select v::uuid from t_r where k = 'epi40')]) $$,
                  $$ values (pg_temp.mid(40), false, 'guard_moved'::text, false, null::uuid, pg_temp.g(40)) $$,
                  'bulk_undo_moved_on_status: a sick-leave movement whose guard is now suspended is skipped guard_moved');
select results_eq($$ select status from public.employees where id = pg_temp.g(40) $$, $$ values ('suspended'::text) $$, 'bulk_undo_moved_on_status: the guard is unchanged');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(40)), 1, 'bulk_undo_moved_on_status: the movement row is KEPT');
select results_eq($$ select id::text, exit_reason from public.employee_employment_episodes where employee_id = pg_temp.g(40) $$,
                  $$ select v, null::text from t_r where k = 'epi40' $$, 'bulk_undo_moved_on_status: the paired episode was not repaired (its open episode is still the only one)');

-- (b) bulk_undo_moved_on_store: an assignment order to D2 whose guard is on duty at D1 now
select pg_temp.mv(pg_temp.mid(41), 41, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(41)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_moved_on_store: an AO whose guard is on duty at another store is skipped guard_moved');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(41) $$, $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000001'::uuid) $$, 'bulk_undo_moved_on_store: the guard is unchanged');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(41)), 1, 'bulk_undo_moved_on_store: the movement row is KEPT');

-- (c) an edited record (A1): an AO to D2, the guard later put at D1 by hand and the record's destination edited to D1 so the row and the guard AGREE:
-- only the audit says the record was edited. Run as a signed-in admin so the audit SELECT policy of the invoker is part of the proof.
select pg_temp.mv(pg_temp.mid(42), 42, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000003', 'd7d7d7d7-0000-4000-8000-000000000002');
update public.employees set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' where id = pg_temp.g(42);
update public.guard_movement_reports set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' where id = pg_temp.mid(42);
select pg_temp.mv(pg_temp.mid(43), 43, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001');   -- control: the same agreement, never edited
update public.employees set status = 'on_duty' where id = pg_temp.g(43);
set local role authenticated;
select pg_temp.as_admin();
select results_eq($$ select o_movement_id, o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(42), pg_temp.mid(43)], array[null, null]::uuid[]) $$,
                  $$ values (pg_temp.mid(42), false, 'guard_moved'::text), (pg_temp.mid(43), true, null::text) $$,
                  'bulk_undo_edited_record: an applied AO whose destination was edited is skipped guard_moved; the same row never edited is undone (admin caller, audit read under RLS)');
reset role;
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(42) $$, $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000001'::uuid) $$, 'bulk_undo_edited_record: the guard is unchanged');
select results_eq($$ select detachment_id from public.guard_movement_reports where id = pg_temp.mid(42) $$, $$ values ('d7d7d7d7-0000-4000-8000-000000000001'::uuid) $$, 'bulk_undo_edited_record: the movement row is kept as edited');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(43) $$, $$ values ('on_duty'::text, 'd7d7d7d7-0000-4000-8000-000000000002'::uuid) $$, 'bulk_undo_edited_record control: the never-edited row restored its prior store');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(43)), 0, 'bulk_undo_edited_record control: the never-edited movement is deleted');

-- (c2) #2685. Failure caught: the A1 store-field edit check counted a corrected detachment_id on a STATUS-ONLY movement (a sick leave never moved the guard's
-- store, the undo restores status only), so a bulk undo skipped a perfectly undoable leave as guard_moved for ever. Only an assignment order / a loan counts a store
-- edit; (c) above stays the deny side (its AO is still skipped). Same shape as (c): the store is corrected after apply, the guard is still on sick leave.
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(80), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001');
select pg_temp.mv(pg_temp.mid(80), 80, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(80);
update public.guard_movement_reports set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002' where id = pg_temp.mid(80);
select ok(exists (select 1 from public.guard_movement_audit where movement_id = pg_temp.mid(80) and op = 'update' and changed_fields @> array['detachment_id']),
          'bulk_undo_status_only_store_edit fixture: the audit holds an update that changed detachment_id');
set local role authenticated;
select pg_temp.as_admin();
select results_eq($$ select o_movement_id, o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(80)], array[null]::uuid[]) $$,
                  $$ values (pg_temp.mid(80), true, null::text) $$,
                  'bulk_undo_status_only_store_edit: a sick leave whose store was corrected after apply is undone, not skipped guard_moved (admin caller)');
reset role;
select results_eq($$ select status from public.employees where id = pg_temp.g(80) $$, $$ values ('on_duty'::text) $$, 'bulk_undo_status_only_store_edit: the guard got its prior status back');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(80)), 0, 'bulk_undo_status_only_store_edit: the movement is deleted');

-- (c3) R1-S1. Failure caught: only the post-apply update scan sees an AO destination edited away and then edited BACK (the row equals the apply snapshot again, so the
-- snapshot compare is clean). An AO to D2, its destination corrected to D1 and back to D2 after apply, the guard still on duty at D2: skipped guard_moved.
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(81), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(81), 81, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
update public.guard_movement_reports set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000001' where id = pg_temp.mid(81);
update public.guard_movement_reports set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002' where id = pg_temp.mid(81);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(81)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_edited_back_record: an AO whose destination was edited away and back to the apply-time store is still skipped guard_moved');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(81)), 1, 'bulk_undo_edited_back_record: the movement row is KEPT');

-- (c4) #215. Failure caught: "edited after apply" was decided by audit changed_at order, which is the START of the writing transaction. An edit whose transaction began before the apply
-- (its audit row sorts BEFORE the apply row) was not seen, so a bulk undo reverted a record that was edited after it applied. The edit now counts when its audit row carries the movement's CURRENT
-- applied_seq on both sides (fixture: the audit row's changed_at is forged to sort before the apply). Deny side: the sick leave (mid 200) is skipped guard_moved and kept.
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001' from generate_series(200, 201) n;
select pg_temp.mv(pg_temp.mid(200), 200, 'on_sick_leave', 'acknowledged', true, 'on_duty');
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields, changed_at)
  select r.id, 'update', to_jsonb(r), to_jsonb(r) || jsonb_build_object('movement_type', 'on_vacation_leave'), array['movement_type'], now() - interval '3 hours'
    from public.guard_movement_reports r where r.id = pg_temp.mid(200);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(200)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_edit_before_apply_stamp: an edit of the type under the current applied_seq whose audit time sorts BEFORE the apply is still an edit: skipped guard_moved');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(200)), 1, 'bulk_undo_edit_before_apply_stamp: the movement row is KEPT');

-- (c5) #215 allow side. Failure caught: an edit left over from a PREVIOUS apply cycle (an older applied_seq) blocked the undo of the re-applied record for ever because its audit time sorts after
-- the apply. Fixture: an audit update on mid 201 whose old / new rows carry applied_seq - 1 and whose changed_at sorts after the apply: not an edit of this application, the undo goes ahead.
select pg_temp.mv(pg_temp.mid(201), 201, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(201);
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields, changed_at)
  select r.id, 'update', jsonb_set(to_jsonb(r), '{applied_seq}', to_jsonb(r.applied_seq - 1)),
         jsonb_set(to_jsonb(r), '{applied_seq}', to_jsonb(r.applied_seq - 1)) || jsonb_build_object('movement_type', 'on_vacation_leave'), array['movement_type'], now() + interval '1 hour'
    from public.guard_movement_reports r where r.id = pg_temp.mid(201);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(201)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_edit_previous_cycle: an edit carrying an older applied_seq is not an edit of this application: the undo goes ahead');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(201)), 0, 'bulk_undo_edit_previous_cycle: the movement is deleted');

-- (d) a pending-time edit is legitimate: filed applied, moved back to pending, retyped while pending, re-acknowledged => trusted (only the audit rows from the
-- most recent apply event on count), so the undo goes ahead
select pg_temp.mv(pg_temp.mid(44), 44, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.audit_at(pg_temp.mid(44), 1);
update public.guard_movement_reports set applied_to_status = false, review_status = 'pending' where id = pg_temp.mid(44);
select pg_temp.audit_at(pg_temp.mid(44), 2);
update public.guard_movement_reports set movement_type = 'on_vacation_leave' where id = pg_temp.mid(44);
select pg_temp.audit_at(pg_temp.mid(44), 3);
update public.guard_movement_reports set applied_to_status = true, review_status = 'acknowledged' where id = pg_temp.mid(44);
select pg_temp.audit_at(pg_temp.mid(44), 4);
update public.employees set status = 'on_vacation_leave' where id = pg_temp.g(44);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(44)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_pending_edit_reapplied_is_trusted: an edit made while pending, then re-acknowledged, does not block the undo');
select results_eq($$ select status from public.employees where id = pg_temp.g(44) $$, $$ values ('on_duty'::text) $$, 'bulk_undo_pending_edit_reapplied_is_trusted: the guard is restored');

-- (e) a newer live movement (A6): the same state again; a cancelled newer movement does not block
select pg_temp.mv(pg_temp.mid(45), 45, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(46), 45, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(47), 46, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(48), 46, 'on_sick_leave', 'cancelled', true, 'on_duty');
select pg_temp.audit_at(pg_temp.mid(45), 1);   -- applied first
select pg_temp.audit_at(pg_temp.mid(46), 5);   -- applied later (R1-B3: the apply event orders, not reviewed_at)
select pg_temp.audit_at(pg_temp.mid(47), 1);
select pg_temp.audit_at(pg_temp.mid(48), 5);
update public.guard_movement_reports set reviewed_at = '2026-11-01 08:00+00' where id in (pg_temp.mid(45), pg_temp.mid(47));
update public.guard_movement_reports set reviewed_at = '2026-11-05 08:00+00' where id in (pg_temp.mid(46), pg_temp.mid(48));
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(45), pg_temp.g(46));
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(45)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_newer_movement: the older of two live sick-leave movements is skipped even though the guard matches its state');
select results_eq($$ select status from public.employees where id = pg_temp.g(45) $$, $$ values ('on_sick_leave'::text) $$, 'bulk_undo_newer_movement: the guard is unchanged');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(45)), 1, 'bulk_undo_newer_movement: the older movement row is kept');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(47)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_newer_movement deny side: a CANCELLED newer movement does not block the undo');
select results_eq($$ select status from public.employees where id = pg_temp.g(46) $$, $$ values ('on_duty'::text) $$, 'bulk_undo_newer_movement deny side: the guard is restored');

-- (e2) R2-B2. Failure caught: overlapping applications for one guard are stamped by the START of their transactions, which can be the reverse of the order
-- they really applied in. Y (mid 71) applied first (lower applied_seq) but its audit stamp is the LATER one; X (mid 72) applied second with the earlier stamp.
-- By the audit rule Y looked newest and a bulk undo of Y reverted the guard under the live X. applied_seq decides when both rows carry one.
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(70), 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001');
select pg_temp.mv(pg_temp.mid(71), 70, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(72), 70, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.audit_at(pg_temp.mid(71), 5);
select pg_temp.audit_at(pg_temp.mid(72), 1);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(70);
select ok((select y.applied_seq < x.applied_seq from public.guard_movement_reports y, public.guard_movement_reports x where y.id = pg_temp.mid(71) and x.id = pg_temp.mid(72)),
          'bulk_undo_apply_seq fixture: Y was applied first (lower applied_seq) yet carries the later audit stamp');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(71)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_apply_seq: the really-older movement is skipped guard_moved although its audit stamp is the later one');
select results_eq($$ select status from public.employees where id = pg_temp.g(70) $$, $$ values ('on_sick_leave'::text) $$, 'bulk_undo_apply_seq: the guard is unchanged');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(72)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_apply_seq deny side: the really-newer movement (highest applied_seq, earlier stamp) is undone, not blocked by the older one');

-- (e3) #2703. Failure caught: the same one-sided NULL as the single cancel. A (mid 121) is a legacy row with no applied_seq whose audit stamp is LATER than B's (mid 122, stamped, really
-- applied after it); with exactly one side stamped the rule fell back to audit time and let a bulk undo of A revert the guard under the live B (and skipped B for the live A).
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(60), 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001'),
  (pg_temp.g(61), 'guard', 'on_sick_leave', 'd7d7d7d7-0000-4000-8000-000000000001');
select pg_temp.mv(pg_temp.mid(121), 60, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(122), 60, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(123), 61, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(124), 61, 'on_sick_leave', 'acknowledged', true, 'on_duty');
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id in (pg_temp.mid(121), pg_temp.mid(123));
set local session_replication_role = origin;
select pg_temp.audit_at(pg_temp.mid(121), 5);
select pg_temp.audit_at(pg_temp.mid(122), 1);
select pg_temp.audit_at(pg_temp.mid(123), 5);
select pg_temp.audit_at(pg_temp.mid(124), 1);
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(60), pg_temp.g(61));
select ok((select a.applied_seq is null and b.applied_seq is not null from public.guard_movement_reports a, public.guard_movement_reports b where a.id = pg_temp.mid(121) and b.id = pg_temp.mid(122)),
          'bulk_undo_null_seq fixture: A carries no applied_seq, B does, and A has the later audit stamp');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(121)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_null_seq: the unstamped movement is skipped guard_moved although its audit stamp is later than the stamped one''s');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(124)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_null_seq deny side: the stamped (newest) movement is undone, not blocked by the unstamped one with the later audit stamp');

-- (f) the mixed batch (Review Focus 4): one moved-on guard, one normal row: only that row is skipped
select pg_temp.mv(pg_temp.mid(49), 47, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(50), 48, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'suspended' where id = pg_temp.g(47);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(48);
select results_eq($$ select o_movement_id, o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(49), pg_temp.mid(50)], array[null, null]::uuid[]) $$,
                  $$ values (pg_temp.mid(49), false, 'guard_moved'::text), (pg_temp.mid(50), true, null::text) $$, 'bulk_undo_mixed_batch: the moved-on row is skipped, the normal row is undone');
select results_eq($$ select status from public.employees where id = pg_temp.g(47) $$, $$ values ('suspended'::text) $$, 'bulk_undo_mixed_batch: the moved-on guard is unchanged');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(49)), 1, 'bulk_undo_mixed_batch: the skipped movement is kept');
select results_eq($$ select status from public.employees where id = pg_temp.g(48) $$, $$ values ('on_duty'::text) $$, 'bulk_undo_mixed_batch: the normal guard is restored');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(50)), 0, 'bulk_undo_mixed_batch: the normal movement is deleted');

-- (g) the legacy wrapper: a guard_moved skip raises P0001 (fixed text) and rolls back an otherwise valid sibling row
select pg_temp.mv(pg_temp.mid(51), 49, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(52), 50, 'on_sick_leave', 'acknowledged', true, 'on_duty');
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(49);
update public.employees set status = 'suspended' where id = pg_temp.g(50);
select throws_ok($$ select public.bulk_undo_guard_movement(array[pg_temp.mid(51), pg_temp.mid(52)], array[null, null]::uuid[]) $$, 'P0001',
                 'bulk_undo_guard_movement: 1 undo(s) refused because the guard has moved on or the movement was edited since; update the app or undo them one at a time',
                 'wrapper (d): a guard_moved skip raises P0001 with the fixed message');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.mid(51), pg_temp.mid(52))), 2, 'wrapper (d): the valid sibling row was rolled back with it: both movements still exist');
select results_eq($$ select status from public.employees where id in (pg_temp.g(49), pg_temp.g(50)) order by status $$, $$ values ('on_sick_leave'::text), ('suspended'::text) $$,
                  'wrapper (d): both guards are unchanged');

-- (h) R1-B2: a movement materialized from an approved Guard Request has NO reviewed_at (created_at only); it is still the newer one
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001' from generate_series(53, 56) n;
select pg_temp.mv(pg_temp.mid(53), 53, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(54), 53, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.audit_at(pg_temp.mid(53), 1);
select pg_temp.audit_at(pg_temp.mid(54), 5);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(53);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(53)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_materialized_newer: a later movement with a NULL reviewed_at still counts as newer: the older one is skipped');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(53)), 1, 'bulk_undo_materialized_newer: the older movement row is kept');

-- (i) R1-B3: re-flagging an OLD movement re-stamps its reviewed_at without applying it again: mid(55) was applied first and re-flagged last,
-- mid(56) was applied later. The later APPLICATION decides.
select pg_temp.mv(pg_temp.mid(55), 54, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.mv(pg_temp.mid(56), 54, 'on_sick_leave', 'acknowledged', true, 'on_duty');
select pg_temp.audit_at(pg_temp.mid(55), 1);
select pg_temp.audit_at(pg_temp.mid(56), 5);
update public.guard_movement_reports set reviewed_at = '2026-11-09 08:00+00' where id = pg_temp.mid(55);
update public.guard_movement_reports set reviewed_at = '2026-11-05 08:00+00' where id = pg_temp.mid(56);
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(54);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(55)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_reflagged_old: the re-flagged old movement is skipped: the later-applied one is newer although its reviewed_at is earlier');
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(56)], array[null]::uuid[]) $$,
                  $$ values (true, null::text) $$, 'bulk_undo_reflagged_old deny side: the later-applied movement is NOT blocked by the re-flagged older one');

-- (j) R1-B6: a corrected guard_id is an edit: the row now names guard 57, who happens to stand where the AO put guard 55
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(57), 'guard', 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000002');
select pg_temp.mv(pg_temp.mid(57), 55, 'assignment_order', 'acknowledged', true, 'on_duty', 'd7d7d7d7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000002');
update public.employees set detachment_id = 'd7d7d7d7-0000-4000-8000-000000000002' where id = pg_temp.g(55);
update public.guard_movement_reports set guard_id = pg_temp.g(57) where id = pg_temp.mid(57);
select results_eq($$ select o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.mid(57)], array[null]::uuid[]) $$,
                  $$ values (false, 'guard_moved'::text) $$, 'bulk_undo_guard_corrected: an applied movement whose guard_id was corrected afterwards is skipped');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(57)), 1, 'bulk_undo_guard_corrected: the movement row is kept');

-- ===== 4. text tripwires on the ROWS function (4b E's raise position and lock order, plus the 3b-1 store pre-lock) ===========================
create temp table t_def as
  select d, substr(substr(d, strpos(d, 'r.id = v_mid and r.review_status')), position('for update' in substr(d, strpos(d, 'r.id = v_mid and r.review_status'))) + 10) as after_mv
    from (select lower(pg_get_functiondef('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure)) as d) x;
select ok((select strpos(d, 'order by e.id for update') > 0 from t_def), 'rows: the employees pre-lock (order by e.id for update) exists');
select ok((select strpos(d, 'order by e.id for update') < strpos(d, 'r.id = v_mid and r.review_status') from t_def),
          'rows lock order (1): the employees pre-lock comes BEFORE the movement row lock');
select is((select count(*)::int from t_def, regexp_matches(d, 'for update', 'g')), 4, 'rows: exactly four FOR UPDATE: the employees pre-lock, the movement lock, the unlinked-episode proof lock (R3-B3) and the competing-movement lock (R4-B2)');
select ok((select (select count(*) from regexp_matches(after_mv, 'for update', 'g')) = 2 and position('lock table' in after_mv) = 0 from t_def),
          'rows lock order (2): after the movement lock the only further FOR UPDATE are the unlinked-episode proof lock (R3-B3) and the competing-movement lock (R4-B2), and there is no LOCK TABLE (the per-row guard read for the check is a plain select)');
-- R3-B3 (a lock cannot be shown from one session, and a same-session edit passes its own lock, so this is a text tripwire): catches the unlinked-episode proof reading the candidate WITHOUT locking it,
-- so an end_date edit between the proof and the reopen that stays within 45 days of this exit but comes within 45 days of a second exit still passes the reopen's distance predicates and wrongly clears the exit
select ok((select strpos(d, 'employee_employment_episodes e') > 0
                  and d ~ 'from public\.employee_employment_episodes e\s+where e\.employee_id = v_guard and e\.exit_movement_id is null[^;]*for update\) c;'
                  and strpos(d, 'for update) c;') < strpos(d, 'v_cand > 1')
                  and strpos(d, 'for update) c;') > strpos(d, 'r.id = v_mid and r.review_status') from t_def),
          'R3-B3: the unlinked-episode proof query locks its candidate FOR UPDATE, after the movement lock and before the two-way proof and the reopen');
-- R4-B2 / R5-B1 (text tripwire, the race cannot be staged in one transaction): catches the 45-day competitor check reading the guard's other movements WITHOUT locking them, or locking only those of the same type
-- (a movement whose type is being edited into the exit's type is skipped by that filter, then commits after the check), so an ambiguous episode is reopened and the target movement deleted; and a lock taken when no single candidate remains
select ok((select d ~ 'if v_cand = 1 then perform 1 from public\.guard_movement_reports o where o\.guard_id = v_guard and o\.id <> v_mid order by o\.id for update; end if;'
                  and strpos(d, 'o.id <> v_mid order by o.id for update;') > strpos(d, 'for update) c;')
                  and strpos(d, 'o.id <> v_mid order by o.id for update;') < strpos(d, 'v_cand > 1') from t_def),
          'R4-B2 / R5-B1: with one candidate, ALL the guard''s other movements are locked (no type or date filter, ORDER BY id) after the candidate lock and before the 45-day competitor check');
select is((select count(*)::int from t_def, regexp_matches(d, 'for share', 'g')), 1, 'rows: exactly one FOR SHARE: the store pre-lock (the helper finds its lock already held)');
select ok((select strpos(d, 'for share') > strpos(d, 'order by e.id for update') and strpos(d, 'for share') < strpos(d, 'r.id = v_mid and r.review_status') from t_def),
          'rows lock order (3): the store pre-lock comes AFTER the employees pre-lock and BEFORE the first movement lock');
select ok((select strpos(d, 'order by d.id') > 0 and strpos(d, 'order by d.id') < strpos(d, 'for share') from t_def), 'rows: the stores are locked in detachments.id order');
select ok((select strpos(d, 'v_prev_lt := current_setting(''lock_timeout'')') > 0
              and strpos(d, 'v_prev_lt := current_setting(''lock_timeout'')') < strpos(d, 'set_config(''lock_timeout'', ''5s'', true)')
              and strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') < strpos(d, 'for share')
              and strpos(d, 'set_config(''lock_timeout'', v_prev_lt, true)') > strpos(d, 'for share')
              and strpos(d, 'set_config(''lock_timeout'', v_prev_lt, true)') < strpos(d, 'r.id = v_mid and r.review_status') from t_def),
          'rows: the 5s bound is a transaction-local set_config immediately around the store pre-lock and restored right after it (P2-6)');
select is((select count(*)::int from t_def, regexp_matches(d, 'lock_timeout', 'g')), 4, 'rows: lock_timeout appears only in that window (save, set, restore) plus the function-level SET lock_timeout of the DEFINER rebuild (#2900 PR 3)');
select ok((select strpos(d, 'errcode = ''55000''') > strpos(d, 'r.id = v_mid and r.review_status')
              and strpos(d, 'errcode = ''55000''') < strpos(d, 'update public.employees set status')
             from t_def),
          'rows: the 55000 changed-guard raise sits after the movement lock and before the first employees write');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] ~ 'errcode = ''55000''' and m[1] like '%bulk undo: movement changed during the call, reload and try again%'), 1,
          'rows: the changed-guard raise is 55000 with the fixed message, byte for byte as 4b E');
select ok((select strpos(d, 'gm_closed_store_conflict(') > strpos(d, 'errcode = ''55000''') and strpos(d, 'gm_closed_store_conflict(') < strpos(d, 'update public.employees set status') from t_def),
          'rows: the helper is asked after the changed-guard refusal and before the first employees write');
select ok((select strpos(d, 'delete from public.guard_movement_reports') > strpos(d, 'gm_closed_store_conflict(') from t_def),
          'rows: the movement DELETE comes after the check (a refused row never reaches it)');
select is((select strpos(d, '40001') from t_def), 0, 'rows: no hand-raised 40001 anywhere in the function text (PostgREST retries it without bound; lint:serialization-raise)');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] !~ 'errcode'), 0,
          'rows P0001 tripwire: no RAISE without an explicit ERRCODE (the not-authenticated raise moved into the _gm_require gate in #2900 PR 3), so no new P0001 path was added');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] ~ 'p0001'), 0, 'rows: no RAISE names P0001');
create temp table t_wdef as select lower(pg_get_functiondef('public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure)) as d;
select ok((select strpos(d, 'bulk_undo_guard_movement_rows(p_movement_ids, p_episode_ids, false)') > 0 from t_wdef), 'wrapper: calls the rows API with the unassign flag hard-wired to false');
select is((select count(*)::int from t_wdef, regexp_matches(d, 'errcode = ''p0001''', 'g')) + (select count(*)::int from t_wdef where strpos(d, 'undo(s) refused because the old store has closed') > 0)
          + (select count(*)::int from t_wdef where strpos(d, 'undo(s) refused because the guard has moved on or the movement was edited since') > 0), 4,
          'wrapper: exactly two RAISEs with P0001 (closed store, guard moved on), each with its actionable message (#1752)');
select is((select strpos(d, '40001') from t_wdef), 0, 'wrapper: no 40001');
select ok((select strpos(d, 'for update') = 0 and strpos(d, 'for share') = 0 from t_wdef), 'wrapper: takes no lock of its own (all locking is in the rows function)');

select * from finish();
rollback;
