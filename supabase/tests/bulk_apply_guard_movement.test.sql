-- Proof for public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) after migration E of PR 4b (20261118120400_bulk_undo_lock_order_relief_rls.sql, X1).
-- No pgTAP covered this function before. Run by `supabase test db`.
--
-- What E changes (X1, owner 2026-11-12): the function locked each guard's employees row INSIDE its loop, in the CALLER's array order, while
-- bulk_undo_guard_movement (also E) locks in employees.id order, so a bulk apply and a bulk undo over overlapping guards could meet 40P01. E adds an
-- id-ordered employees pre-lock of every guard in p_guard_ids BEFORE any per-row work (the shape of the bulk undo pre-lock) and a 55000 refusal (non-retryable) for
-- a guard that is locked in the loop but was not in the pre-locked set (a row that became visible between the pre-lock and the loop). The
-- processing order, the result order, the duplicate handling, every skip reason and the result columns are unchanged.
--
--   1. shape: SECURITY INVOKER, proconfig exactly {search_path=public} (no lock_timeout), ACL = owner + authenticated + service_role, nothing for anon / PUBLIC
--   2. behaviour parity on synthetic fixtures: applied rows (leave, offboarding with its closed episode, assignment order), every skip reason,
--      a repeated guard in one call, a descending-id array (result order = given order), the argument raises, and an RLS-hidden caller
--   3. text tripwire for the lock order (NOT a runtime proof: the interleavings need a second session, which a single pgTAP transaction cannot
--      provide; runtime interleavings stay unproven, owner decision O6)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(67);

insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-bag-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000b1', 'pgtap-bag-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000b1';
insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP BAG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP BAG D1', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP BAG D2', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.as_user(p_id text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_id || '","role":"authenticated"}', true)
$f$;
create function pg_temp.as_admin() returns void language sql as $f$ select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1') $f$;
-- guards 1..14 on duty at D1; 15 has no detachment
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001' from generate_series(1, 14) n;
insert into public.employees (id, employee_type, status) values (pg_temp.g(15), 'guard', 'on_duty');
-- guard 2 is terminal, guard 4 is already suspended
update public.employees set status = 'resigned' where id = pg_temp.g(2);
update public.employees set status = 'suspended' where id = pg_temp.g(4);
-- guard 5 already has the same-key movement (type, effective date, detachment) -> duplicate
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status)
  values ('f8f8f8f8-0000-4000-8000-000000000001', pg_temp.g(5), 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-10', 'pending',
          'a8a8a8a8-0000-4000-8000-0000000000a1', false);

create temp table t_res(k text, ord bigint, guard uuid, movement uuid, applied boolean, skip text, epi uuid);
grant all on t_res to authenticated;
create temp table t_r(k text primary key, v text);
-- one call, stored with its row order
create function pg_temp.run(p_k text, p_guards uuid[], p_type text, p_det uuid default null, p_exp date default null) returns void language sql as $f$
  insert into t_res
  select p_k, r.ord, r.o_guard_id, r.o_movement_id, r.o_applied, r.o_skip_reason, r.o_episode_closed_id
    from public.bulk_apply_guard_movement(p_guards, p_type, date '2026-11-10', 'pgTAP reason', p_det, p_exp) with ordinality
         as r(o_guard_id, o_movement_id, o_applied, o_skip_reason, o_episode_closed_id, ord)
$f$;

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'bulk_apply_guard_movement', array['uuid[]', 'text', 'date', 'text', 'uuid', 'date'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure), true, 'it is SECURITY DEFINER (#2900 PR 5: the Deployment gate is _gm_require)');
select is((select proretset from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure), true, 'it returns a set');
select is((select proconfig from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure),
          array['search_path=public, pg_temp'], 'proconfig is exactly search_path=public, pg_temp (DEFINER: pg_temp added, still no lock_timeout)');
select is(has_function_privilege('anon', 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)', 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)', 'EXECUTE'), true, 'service_role can execute');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure),
          array['authenticated', 'postgres', 'service_role'], 'the ACL is exactly the owner, authenticated and service_role');
select is((select count(*)::int from pg_proc where proname = 'bulk_apply_guard_movement' and pronamespace = 'public'::regnamespace), 1,
          'exactly one bulk_apply_guard_movement overload exists');

-- ===== 2. behaviour parity ===================================================================================================
-- argument raises (P0001, unchanged text) and the missing caller
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(1)], 'on_sick_leave', date '2026-11-10', 'r', null, date '2026-11-12') $$,
                 '42501', 'Not signed in or the account is not active', 'without a caller: refused by the Deployment gate');
select pg_temp.as_admin();
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(1)], 'deceased', date '2026-11-10', 'r', null, null) $$,
                 'P0001', 'movement type deceased not allowed for bulk apply', 'a type outside the list is refused');
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(1)], 'assignment_order', date '2026-11-10', 'r', null, null) $$,
                 'P0001', 'assignment_order requires a target detachment', 'an assignment order without a target is refused');
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(1)], 'on_sick_leave', date '2026-11-10', 'r', null, null) $$,
                 'P0001', 'this movement type requires an end date', 'a leave without an end date is refused');
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(1)], 'on_sick_leave', date '2026-11-10', 'r', null, date '2026-11-09') $$,
                 'P0001', 'end date must be on or after the effective date', 'an end date before the effective date is refused');
select throws_ok($$ select * from public.bulk_apply_guard_movement((select array_agg(pg_temp.g(1)) from generate_series(1, 201)), 'resigned', date '2026-11-10', 'r', null, null) $$,
                 'P0001', 'too many guards (201) -- refine the filter to <= 200', 'more than 200 guards are refused');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'the refused calls changed nothing');

-- (a) one sick-leave call: applied, terminal, an unknown id, no detachment, illegal, duplicate, and the first guard again (now illegal)
select pg_temp.run('a', array[pg_temp.g(1), pg_temp.g(2), 'e8e8e8e8-0000-4000-8000-0000000000ff'::uuid, pg_temp.g(15), pg_temp.g(4), pg_temp.g(5), pg_temp.g(1)],
                   'on_sick_leave', null, date '2026-11-12');
select results_eq($$ select ord::int, guard::text, applied, skip from t_res where k = 'a' order by ord $$,
                  $$ values (1, pg_temp.g(1)::text, true,  null::text),
                            (2, pg_temp.g(2)::text, false, 'terminal'),
                            (3, 'e8e8e8e8-0000-4000-8000-0000000000ff', false, 'not_found'),
                            (4, pg_temp.g(15)::text, false, 'no_detachment'),
                            (5, pg_temp.g(4)::text, false, 'illegal:suspended'),
                            (6, pg_temp.g(5)::text, false, 'duplicate'),
                            (7, pg_temp.g(1)::text, false, 'illegal:on_sick_leave') $$,
                  'result rows come back in the given order with the original skip reasons (a repeated guard is judged against its new status)');
select is((select count(*)::int from t_res where k = 'a'), 7, 'one result row per array element, a repeated guard included');
select ok((select movement is not null and epi is null from t_res where k = 'a' and ord = 1), 'the applied row carries a movement id and no closed episode');
select ok((select bool_and(movement is null and epi is null) from t_res where k = 'a' and ord > 1), 'every skipped row has no movement and no episode');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(1) $$,
                  $$ values ('on_sick_leave'::text, 'd8d8d8d8-0000-4000-8000-000000000001'::text) $$, 'the applied guard has the new status and keeps the detachment');
select results_eq($$ select movement_type, review_status, applied_to_status, prior_status, prior_detachment_id::text, detachment_id::text, expected_return::text,
                            submitted_by::text, reviewer_id::text, reviewer_notes
                       from public.guard_movement_reports where id = (select movement from t_res where k = 'a' and ord = 1) $$,
                  $$ values ('on_sick_leave'::text, 'acknowledged'::text, true, 'on_duty'::text, 'd8d8d8d8-0000-4000-8000-000000000001'::text,
                             'd8d8d8d8-0000-4000-8000-000000000001'::text, '2026-11-12'::text, 'a8a8a8a8-0000-4000-8000-0000000000a1'::text,
                             'a8a8a8a8-0000-4000-8000-0000000000a1'::text, 'pgTAP reason'::text) $$,
                  'the movement row is acknowledged and applied with the prior-state snapshot, the actor as submitter and reviewer, and the reason');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(2), pg_temp.g(4), pg_temp.g(15))), 0, 'no movement was written for terminal / illegal / no-detachment guards');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(5)), 1, 'the duplicate guard got no second movement (only the fixture row)');
select results_eq($$ select status from public.employees where id in (pg_temp.g(2), pg_temp.g(4), pg_temp.g(5)) order by id $$,
                  $$ values ('resigned'::text), ('suspended'::text), ('on_duty'::text) $$, 'the skipped guards keep their statuses');

-- (b) offboarding: the open episode the flip closes is reported
insert into t_r select 'epi6', id::text from public.employee_employment_episodes where employee_id = pg_temp.g(6) and exit_reason is null;
select is((select count(*)::int from t_r where k = 'epi6'), 1, 'fixture: guard 6 has one open episode');
select pg_temp.run('b', array[pg_temp.g(6)], 'resigned');
select results_eq($$ select applied, skip, epi::text from t_res where k = 'b' $$, $$ select true, null::text, v from t_r where k = 'epi6' $$,
                  'offboarding: applied, and o_episode_closed_id is the episode that was open');
select results_eq($$ select status from public.employees where id = pg_temp.g(6) $$, $$ values ('resigned'::text) $$, 'offboarding: the guard is resigned');
select is((select exit_reason from public.employee_employment_episodes where id = (select v::uuid from t_r where k = 'epi6')), 'resigned', 'offboarding: the lifecycle trigger closed that episode');

-- (c) assignment order: status on_duty AND detachment D2, prior snapshot kept; a blocked-by-legality guard (suspended) is skipped
select pg_temp.run('c', array[pg_temp.g(7), pg_temp.g(4)], 'assignment_order', 'd8d8d8d8-0000-4000-8000-000000000002');
select results_eq($$ select ord::int, applied, skip from t_res where k = 'c' order by ord $$,
                  $$ values (1, true, null::text), (2, false, 'illegal:suspended') $$, 'assignment order: guard 7 applied, the suspended guard is illegal');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(7) $$,
                  $$ values ('on_duty'::text, 'd8d8d8d8-0000-4000-8000-000000000002'::text) $$, 'assignment order: the guard is moved to the target detachment');
select results_eq($$ select detachment_id::text, prior_detachment_id::text, prior_status, expected_return::text from public.guard_movement_reports where id = (select movement from t_res where k = 'c' and ord = 1) $$,
                  $$ values ('d8d8d8d8-0000-4000-8000-000000000002'::text, 'd8d8d8d8-0000-4000-8000-000000000001'::text, 'on_duty'::text, null::text) $$,
                  'assignment order: the movement targets D2, snapshots D1 / on_duty and carries no end date');

-- (d) a descending-id array: the result order is the GIVEN order (the pre-lock sorts, the loop does not)
select pg_temp.run('d', array[pg_temp.g(9), pg_temp.g(8)], 'suspended', null, date '2026-11-15');
select results_eq($$ select ord::int, guard::text, applied from t_res where k = 'd' order by ord $$,
                  $$ values (1, pg_temp.g(9)::text, true), (2, pg_temp.g(8)::text, true) $$, 'a descending-id array: both applied, rows in the given order');
select results_eq($$ select status from public.employees where id in (pg_temp.g(8), pg_temp.g(9)) $$, $$ values ('suspended'::text), ('suspended'::text) $$, 'both guards are suspended');

-- (e) an empty array and an array with only NULL are no-ops / unchanged behaviour
select is((select count(*)::int from public.bulk_apply_guard_movement('{}'::uuid[], 'resigned', date '2026-11-10', 'r', null, null)), 0, 'an empty array returns no rows');
select pg_temp.run('e', array[null::uuid], 'resigned');
select results_eq($$ select applied, skip from t_res where k = 'e' $$, $$ values (false, 'not_found') $$, 'a NULL element is reported as not_found');

-- (f) a caller who cannot see the guards (RLS: only admins update employees) locks and applies nothing: every row is not_found
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000b1');
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(10), pg_temp.g(11)], 'resigned', date '2026-11-10', 'r', null, null) $$,
                 '42501', 'Admin access required', 'a non-admin caller is refused by the Deployment gate before any lock (#2900 PR 5), nothing is written');
reset role;
select is((select count(*)::int from public.employees where id in (pg_temp.g(10), pg_temp.g(11)) and status = 'on_duty'), 2, 'a non-admin caller: the guards are untouched');

-- (g) an admin session role applies through RLS exactly as the privileged connection did
set local role authenticated;
select pg_temp.as_admin();
select pg_temp.run('g', array[pg_temp.g(12), pg_temp.g(13)], 'on_vacation_leave', null, date '2026-11-20');
reset role;
select results_eq($$ select ord::int, applied, skip from t_res where k = 'g' order by ord $$, $$ values (1, true, null::text), (2, true, null::text) $$,
                  'an admin session (authenticated): both guards applied through RLS');
select is((select count(*)::int from public.employees where id in (pg_temp.g(12), pg_temp.g(13)) and status = 'on_vacation_leave'), 2, 'an admin session: both guards are on vacation leave');

-- ===== 3. text tripwire (not a runtime proof) =================================================================================
create temp table t_def as
  select d, substr(d, strpos(d, 'foreach g in array')) as loop_part,
         substr(d, strpos(d, 'insert into public.guard_movement_reports')) as after_insert
    from (select lower(pg_get_functiondef('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure)) as d) x;
select ok((select strpos(d, 'order by e.id for update') > 0 from t_def), 'the employees pre-lock (order by e.id for update) exists');
select ok((select strpos(d, 'order by e.id for update') < strpos(d, 'foreach g in array') from t_def),
          'lock order (1): the id-ordered employees pre-lock comes BEFORE the per-guard loop (and so before any per-row work)');
select ok((select strpos(d, 'order by e.id for update') < strpos(d, 'select e.status, e.detachment_id') from t_def),
          'lock order (1b): the pre-lock comes before the first per-row read of an employee');
select ok((select strpos(d, 'any(p_guard_ids)') > 0 and strpos(d, 'any(p_guard_ids)') < strpos(d, 'foreach g in array') from t_def),
          'the pre-lock covers exactly the guards of p_guard_ids');
select is((select count(*)::int from t_def, regexp_matches(d, 'for update', 'g')), 2,
          'exactly two FOR UPDATE in the function: the employees pre-lock and the one per-row employees lock the original had');
select is((select count(*)::int from t_def, regexp_matches(loop_part, 'for update', 'g')), 1, 'the loop has exactly one FOR UPDATE (the original per-row employees lock, kept as is)');
select ok((select strpos(loop_part, 'where e.id = g for update') > 0 from t_def), 'the loop lock is on the loop variable''s employees row (the guard the pre-lock already holds)');
select ok((select position('for update' in after_insert) = 0 and position('lock table' in d) = 0 from t_def),
          'lock order (2): after the first movement INSERT there is no further FOR UPDATE, and no LOCK TABLE anywhere');
select ok((select strpos(loop_part, 'errcode = ''55000''') > strpos(loop_part, 'where e.id = g for update')
              and strpos(loop_part, 'errcode = ''55000''') < strpos(loop_part, 'v_status = any(v_terminal)')
             from t_def),
          'the 55000 not-pre-locked refusal sits right after the loop lock, before any skip rule or write');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] ~ 'errcode = ''55000''' and m[1] like '%bulk apply: guard changed during the call, reload and try again%'), 1,
          'the not-pre-locked refusal is 55000 with the fixed message');
select is((select strpos(d, '40001') from t_def), 0, 'no hand-raised 40001 anywhere in the function text (PostgREST retries it without bound; lint:serialization-raise)');
-- P0001 tripwire: the six pre-existing argument raises are the only RAISE without an explicit ERRCODE
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] !~ 'errcode'), 6,
          'P0001 tripwire: exactly the six pre-existing argument RAISEs have no explicit ERRCODE, so no new P0001 path was added');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] ~ 'p0001' and m[1] not like '%run the filing on its own, not inside a repeatable-read or serializable transaction%'), 0,
          'no RAISE names P0001 except the R2-B3 isolation refusal (same errcode as the filing core''s)');
-- PR 3b-1 (resolution P2-6): the ONLY mention is the bounded store pre-lock window (save, set to 5s, restore: transaction-local set_config), never a function-level SET
select ok((select (select count(*) from regexp_matches(d, 'lock_timeout', 'g')) = 3
              and strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') > 0
              and strpos(d, 'set_config(''lock_timeout'', v_prev_lt, true)') > strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') from t_def),
          'lock_timeout appears only in the bounded store pre-lock window (save, set 5s, restore), no function-level SET (a wait elsewhere raises no new SQLSTATE)');

-- ===== 4. #1753: a cancelled / withdrawn / system-filed match is not a duplicate (the rule gm_file_movement step 5 applies) ===============
-- Failure caught: bulk apply skipped a guard as 'duplicate' because of an old CANCELLED / WITHDRAWN filing (or the import's own auto-filed AO),
-- so the live filing never happened and the sheet said "duplicate" for a movement nobody had in force.
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001' from generate_series(16, 19) n;
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status) values
  ('f8f8f8f8-0000-4000-8000-000000000011', pg_temp.g(14), 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-10', 'cancelled',
   'a8a8a8a8-0000-4000-8000-0000000000a1', false),
  ('f8f8f8f8-0000-4000-8000-000000000012', pg_temp.g(16), 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-10', 'withdrawn',
   'a8a8a8a8-0000-4000-8000-0000000000a1', false),
  ('f8f8f8f8-0000-4000-8000-000000000013', pg_temp.g(17), 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-10', 'acknowledged',
   'a8a8a8a8-0000-4000-8000-0000000000a1', true),
  ('f8f8f8f8-0000-4000-8000-000000000014', pg_temp.g(18), 'd8d8d8d8-0000-4000-8000-000000000002', 'assignment_order', '2026-11-10', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', true),
  ('f8f8f8f8-0000-4000-8000-000000000015', pg_temp.g(19), 'd8d8d8d8-0000-4000-8000-000000000002', 'assignment_order', '2026-11-10', 'acknowledged',
   'a8a8a8a8-0000-4000-8000-0000000000a1', true);
select pg_temp.as_admin();
select pg_temp.run('h', array[pg_temp.g(14), pg_temp.g(16), pg_temp.g(17)], 'on_sick_leave', null, date '2026-11-12');
select results_eq($$ select ord::int, applied, skip from t_res where k = 'h' order by ord $$,
                  $$ values (1, true, null::text), (2, true, null::text), (3, false, 'duplicate') $$,
                  'bulk_apply_cancelled_match_is_not_duplicate / withdrawn: both are applied; an acknowledged match is still a duplicate (deny side)');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(14), pg_temp.g(16)) and review_status = 'acknowledged' and applied_to_status), 2,
          'bulk_apply_cancelled_match_is_not_duplicate: one new live row per cancelled / withdrawn guard');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(17)), 1, 'bulk_apply_live_match_still_duplicate: no second row for the live match');
select is((select status from public.employees where id = pg_temp.g(17)), 'on_duty', 'bulk_apply_live_match_still_duplicate: the guard is untouched');
select pg_temp.run('i', array[pg_temp.g(18), pg_temp.g(19)], 'assignment_order', 'd8d8d8d8-0000-4000-8000-000000000002');
select results_eq($$ select ord::int, applied, skip from t_res where k = 'i' order by ord $$,
                  $$ values (1, true, null::text), (2, false, 'duplicate') $$,
                  'bulk_apply_system_filed_ao_is_not_duplicate: a system-filed AO to the same store does not block; a human-filed one still does');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(18) and submitted_by = 'a8a8a8a8-0000-4000-8000-0000000000a1'), 1,
          'bulk_apply_system_filed_ao_is_not_duplicate: the human filing was written next to the system row');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(19)), 1, 'a human-filed match: no second row');
select is((select (select count(*) from regexp_matches(d, 'review_status not in \(''cancelled'',\s*''withdrawn''\)', 'g')) from (select lower(pg_get_functiondef('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure)) as d) x), 1::bigint,
          'the duplicate SELECT carries the cancelled / withdrawn filter exactly once');
select is((select position('submitted_by = ''00000000-0000-0000-0000-0000000005a5''::uuid' in lower(pg_get_functiondef('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure)))> 0), true,
          'the duplicate SELECT carries the system-actor exclusion');
select is((select proconfig from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure), array['search_path=public, pg_temp'], 'the replacement kept search_path=public, pg_temp (public');


-- ===== #2900 PR 5: a Deployment-read-only admin is refused by the Deployment gate, before any lock; nothing is written ======================================
insert into auth.users (id, email, aud, role) values ('a8a8a8a8-0000-4000-8000-0000000000d2', 'pgtap-bag-readonly@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000d2';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write');
create temp table t_pre as select (select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(14)) as mv, (select status from public.employees where id = pg_temp.g(14)) as st;
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000d2');
select throws_ok($$ select * from public.bulk_apply_guard_movement(array[pg_temp.g(14)], 'resigned', date '2026-11-10', 'r', null, null) $$, '42501', 'Deployment edit access required',
                 'PR 5: a Deployment-read-only admin is refused by bulk apply (catches a DEFINER body with no gate, which would write for any admin)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(14)) || '/' || (select status from public.employees where id = pg_temp.g(14)),
          (select mv::text || '/' || st from t_pre), 'PR 5: the refused bulk call wrote no movement and changed no status');

select * from finish();
rollback;
