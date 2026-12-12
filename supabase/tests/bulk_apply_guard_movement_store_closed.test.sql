-- Proof for the closed-store check in public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) (issue #1778, PR 3b-1, task B4;
-- migration 20261128100000_closed_store_batch_paths.sql). Run by `supabase test db`. The 4b-E behaviour of the function (id-ordered guard pre-lock, the
-- 55000 refusal, every other skip reason) is pinned by bulk_apply_guard_movement.test.sql; this file pins what 3b-1 adds:
--   1. shape: SECURITY INVOKER, proconfig still exactly {search_path=public} (NO function-level lock_timeout: the store pre-lock is bounded by a
--      transaction-local set_config around it, P2-6), result columns unchanged, ACL = owner + authenticated + service_role
--   2. behaviour: an assignment order onto a TERMINATED store skips each guard that would be newly placed there with o_skip_reason = 'store_closed'
--      (no movement, no employee write, no status-audit row), in a mixed batch where the other rows keep their own answers: a guard already on that
--      store is not "newly" placed (applies), a terminal guard stays 'terminal', an existing identical movement stays 'duplicate' (it is judged first),
--      an unknown guard stays 'not_found'; an assignment order onto an OPEN store, a leave and an offboarding of a guard stranded on the closed store
--      all still apply (the helper never blocks a status-only change)
--   3. lock_timeout: the transaction-local setting is restored to its previous value after the pre-lock window
--   4. text tripwire: the store pre-lock (FOR SHARE, id order) sits after the guard pre-lock and before the loop, wrapped by the 5s set_config and
--      its restore; the helper call sits after the duplicate and blocking-tag checks and before the movement INSERT; still no 40001
-- The two-session proofs (a store held past 5 s -> 55P03 and nothing applied; a termination in flight) are scripts/sql-arms/20261128100000-closed-store-batch-race.mjs.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back. The function is SECURITY INVOKER and reads auth.uid() from the
-- claims, so the fixtures run as the privileged connection with a claims GUC (RLS is not under test here).
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

insert into auth.users (id, email, aud, role) values
  ('a9a9a9a9-0000-4000-8000-0000000000a1', 'pgtap-bsc-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a9a9a9a9-0000-4000-8000-0000000000a1';
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP BSC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000001', 'pgTAP BSC D1', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000002', 'pgTAP BSC D2', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d9d9d9d9-0000-4000-8000-000000000003', 'pgTAP BSC Closed', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.as_admin() returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"a9a9a9a9-0000-4000-8000-0000000000a1","role":"authenticated"}', true)
$f$;
-- guards 1, 2, 6, 7, 8 on duty at D1; 3 resigned (no store); 4, 5, 9 on duty STRANDED on the closed store
insert into public.employees (id, employee_type, status, detachment_id) values
  (pg_temp.g(1), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(2), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(4), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000003'),
  (pg_temp.g(5), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000003'),
  (pg_temp.g(6), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(7), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(8), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(9), 'guard', 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000003');
insert into public.employees (id, employee_type, status) values (pg_temp.g(3), 'guard', 'resigned');
-- guard 7 already has the identical assignment order to the closed store on the same day (a 'duplicate' answer must win over 'store_closed')
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
values ('f9f9f9f9-0000-4000-8000-000000000007', pg_temp.g(7), 'd9d9d9d9-0000-4000-8000-000000000003', 'assignment_order', '2026-11-14', 'acknowledged',
        'a9a9a9a9-0000-4000-8000-0000000000a1', true, 'on_duty');
create temp table t_before as
  select (select count(*) from public.guard_movement_reports) as movements, (select count(*) from public.employees_status_audit) as audits;

-- ===== 1. shape and grants =================================================================================================
select is((select prosecdef from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure), true, 'it is SECURITY DEFINER (#2900 PR 5)');
select is((select proconfig from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure),
          array['search_path=public, pg_temp'], 'proconfig is exactly search_path=public, pg_temp (the 5s bound is a transaction-local set_config, not a function SET)');
select is((select proargnames from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure),
          array['p_guard_ids', 'p_movement_type', 'p_effective_date', 'p_reason', 'p_detachment_id', 'p_expected_return',
                'o_guard_id', 'o_movement_id', 'o_applied', 'o_skip_reason', 'o_episode_closed_id'], 'the argument and result columns are unchanged');
select is((select count(*)::int from pg_proc where proname = 'bulk_apply_guard_movement' and pronamespace = 'public'::regnamespace), 1, 'exactly one overload');
select is(has_function_privilege('anon', 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)', 'EXECUTE'), false, 'anon cannot execute');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure),
          array['authenticated', 'postgres', 'service_role'], 'the ACL is exactly the owner, authenticated and service_role');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');

-- ===== 2. behaviour ============================================================================================================
select pg_temp.as_admin();

-- (a) one mixed assignment-order batch onto the CLOSED store: new placement refused per row, every other row keeps its own answer
select results_eq(
  $$ select o_guard_id, o_applied, o_skip_reason from public.bulk_apply_guard_movement(
       array[pg_temp.g(1), pg_temp.g(3), pg_temp.g(4), pg_temp.g(7), pg_temp.g(99)], 'assignment_order', '2026-11-14', 'pgtap closed target',
       'd9d9d9d9-0000-4000-8000-000000000003', null) $$,
  $$ values (pg_temp.g(1), false, 'store_closed'::text),
            (pg_temp.g(3), false, 'terminal'::text),
            (pg_temp.g(4), true,  null::text),
            (pg_temp.g(7), false, 'duplicate'::text),
            (pg_temp.g(99), false, 'not_found'::text) $$,
  'closed target: guard 1 store_closed, 3 terminal, 4 (already on that store: not newly placed) applied, 7 duplicate, 99 not_found, in the given order');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(1)), 0, 'the refused guard got NO movement row');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(1) $$,
                  $$ values ('on_duty'::text, 'd9d9d9d9-0000-4000-8000-000000000001'::uuid) $$, 'the refused guard is untouched (still on duty at D1)');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(1)), 0, 'the refused guard has no status-audit row (no employee write at all)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(4) and detachment_id = 'd9d9d9d9-0000-4000-8000-000000000003'), 1,
          'guard 4 (already on the closed store) got exactly one movement');
select is(((select count(*) from public.guard_movement_reports) - (select movements from t_before))::int, 1, 'the whole batch filed exactly ONE movement (guard 4)');

-- (b) the same guard onto an OPEN store still applies (the refusal was the store, not the guard)
select results_eq(
  $$ select o_guard_id, o_applied, o_skip_reason from public.bulk_apply_guard_movement(
       array[pg_temp.g(1), pg_temp.g(3)], 'assignment_order', '2026-11-14', 'pgtap open target', 'd9d9d9d9-0000-4000-8000-000000000002', null) $$,
  $$ values (pg_temp.g(1), true, null::text), (pg_temp.g(3), false, 'terminal'::text) $$, 'open target: guard 1 applied, guard 3 still terminal');
select results_eq($$ select status, detachment_id from public.employees where id = pg_temp.g(1) $$,
                  $$ values ('on_duty'::text, 'd9d9d9d9-0000-4000-8000-000000000002'::uuid) $$, 'guard 1 is now at D2');

-- (c) status-only changes on a guard STRANDED on the closed store still apply: a leave, and an offboarding
select results_eq(
  $$ select o_guard_id, o_applied, o_skip_reason from public.bulk_apply_guard_movement(
       array[pg_temp.g(5)], 'on_sick_leave', '2026-11-14', 'pgtap stranded leave', null, '2026-11-20') $$,
  $$ values (pg_temp.g(5), true, null::text) $$, 'a leave on a guard stranded on the closed store applies (the guard keeps its store, no placement is made)');
select is((select status from public.employees where id = pg_temp.g(5)), 'on_sick_leave', 'guard 5 is on sick leave');
select is((select detachment_id from public.employees where id = pg_temp.g(5)), 'd9d9d9d9-0000-4000-8000-000000000003'::uuid, 'and keeps the closed store (status-only)');
select results_eq(
  $$ select o_guard_id, o_applied, o_skip_reason from public.bulk_apply_guard_movement(
       array[pg_temp.g(9), pg_temp.g(8)], 'resigned', '2026-11-14', 'pgtap stranded offboarding', null, null) $$,
  $$ values (pg_temp.g(9), true, null::text), (pg_temp.g(8), true, null::text) $$, 'an offboarding of a guard stranded on the closed store applies, like one on an open store');
select is((select status from public.employees where id = pg_temp.g(9)), 'resigned', 'guard 9 is resigned');

-- (d) a second closed-target batch of ONLY new placements: every row refused, nothing written at all
create temp table t_mid as select (select count(*) from public.guard_movement_reports) as movements, (select count(*) from public.employees_status_audit) as audits;
select results_eq(
  $$ select o_guard_id, o_applied, o_skip_reason, o_movement_id, o_episode_closed_id from public.bulk_apply_guard_movement(
       array[pg_temp.g(2), pg_temp.g(6)], 'assignment_order', '2026-11-15', 'pgtap all refused', 'd9d9d9d9-0000-4000-8000-000000000003', null) $$,
  $$ values (pg_temp.g(2), false, 'store_closed'::text, null::uuid, null::uuid), (pg_temp.g(6), false, 'store_closed'::text, null::uuid, null::uuid) $$,
  'an all-refused batch answers store_closed for each row with NULL movement and episode ids');
select is(((select count(*) from public.guard_movement_reports) - (select movements from t_mid))::int, 0, 'nothing was filed');
select is(((select count(*) from public.employees_status_audit) - (select audits from t_mid))::int, 0, 'no guard was written');

-- (e) #2900 PR 5: the whole mixed batch in one call (applied, duplicate, illegal state, store_closed) answers today's rows, files nothing for the
-- duplicate, and the applied assignment order is undone by the rows API (catches a DEFINER body whose rows or order drifted, or a filed row the undo cannot take back)
insert into public.employees (id, employee_type, status, detachment_id) values
  (pg_temp.g(10), 'guard', 'suspended', 'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(11), 'guard', 'on_duty',   'd9d9d9d9-0000-4000-8000-000000000001'),
  (pg_temp.g(12), 'guard', 'on_duty',   'd9d9d9d9-0000-4000-8000-000000000003');
create temp table t_mix as
  select o_guard_id, o_movement_id, o_applied, o_skip_reason from public.bulk_apply_guard_movement(
    array[pg_temp.g(12), pg_temp.g(7), pg_temp.g(10), pg_temp.g(11)], 'assignment_order', '2026-11-14', 'pgtap mixed', 'd9d9d9d9-0000-4000-8000-000000000003', null);
select results_eq($$ select o_guard_id, o_applied, o_skip_reason from t_mix $$,
  $$ values (pg_temp.g(12), true, null::text), (pg_temp.g(7), false, 'duplicate'::text), (pg_temp.g(10), false, 'illegal:suspended'::text), (pg_temp.g(11), false, 'store_closed'::text) $$,
  'PR 5 mixed batch: applied, duplicate, illegal state and store_closed each keep their own answer, in the given order');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(7), pg_temp.g(10), pg_temp.g(11))), 1,
          'PR 5 mixed batch: no row for the duplicate, the illegal or the closed-store guard (guard 7 keeps only its fixture row)');
select results_eq($$ select o_movement_id, o_undone, o_skip_reason from public.bulk_undo_guard_movement_rows(array[(select o_movement_id from t_mix where o_applied)], array[null]::uuid[]) $$,
  $$ select o_movement_id, true, null::text from t_mix where o_applied $$, 'PR 5 mixed batch: the applied assignment order is undone by bulk_undo_guard_movement_rows');

-- ===== 3. lock_timeout is restored after the pre-lock window ===================================================================
set local lock_timeout = '7s';
select is((select count(*)::int from public.bulk_apply_guard_movement(array[pg_temp.g(2)], 'assignment_order', '2026-11-16', 'pgtap lt', 'd9d9d9d9-0000-4000-8000-000000000002', null)), 1,
          'a call that takes the store pre-lock returns its row');
select is(current_setting('lock_timeout'), '7s', 'the transaction-local lock_timeout is back to its previous value (7s) after the 5s pre-lock window');
select is((select count(*)::int from public.bulk_apply_guard_movement(array[pg_temp.g(6)], 'on_sick_leave', '2026-11-16', 'pgtap lt2', null, '2026-11-20')), 1,
          'a call without a store pre-lock (a leave) returns its row');
select is(current_setting('lock_timeout'), '7s', 'and leaves lock_timeout alone');
reset lock_timeout;

-- ===== 4. text tripwire ======================================================================================================
create temp table t_def as select lower(pg_get_functiondef('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure)) as d;
select ok((select strpos(d, 'order by e.id for update') > 0 from t_def), 'the guard pre-lock (order by e.id for update) is still there (4b E)');
select ok((select strpos(d, 'for share') > strpos(d, 'order by e.id for update') from t_def), 'lock order: the store pre-lock (FOR SHARE) comes AFTER the guard pre-lock');
select ok((select strpos(d, 'for share') < strpos(d, 'foreach g in array') from t_def), 'the store pre-lock comes BEFORE the per-guard loop');
select ok((select strpos(d, 'order by d.id') > 0 and strpos(d, 'order by d.id') < strpos(d, 'for share') from t_def), 'the stores are locked in detachments.id order');
select is((select count(*)::int from t_def, regexp_matches(d, 'for share', 'g')), 2, 'exactly two FOR SHARE in the function: the store pre-lock and the per-guard blocking-tag read (#2900 PR 5 R1-B2); the per-row helper finds its store lock already held');
select is((select count(*)::int from t_def, regexp_matches(d, 'for update', 'g')), 2, 'still exactly two FOR UPDATE: the guard pre-lock and the per-row guard lock (no new exclusive lock)');
select ok((select strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') > 0
              and strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') < strpos(d, 'for share')
              and strpos(d, 'set_config(''lock_timeout'', v_prev_lt, true)') > strpos(d, 'for share')
              and strpos(d, 'set_config(''lock_timeout'', v_prev_lt, true)') < strpos(d, 'foreach g in array')
              and strpos(d, 'v_prev_lt := current_setting(''lock_timeout'')') < strpos(d, 'set_config(''lock_timeout'', ''5s'', true)') from t_def),
          'the 5s bound is a transaction-local set_config immediately around the store pre-lock, restored right after it (P2-6)');
select is((select count(*)::int from t_def, regexp_matches(d, 'lock_timeout', 'g')), 3, 'lock_timeout appears only in that window (save, set, restore) and nowhere else in the body');
select ok((select strpos(d, 'gm_closed_store_conflict(') > strpos(d, 'select public.has_blocking_tag(g)')
              and strpos(d, 'gm_closed_store_conflict(') > strpos(d, 'r.duplicate_of is null')
              and strpos(d, 'gm_closed_store_conflict(') < strpos(d, 'insert into public.guard_movement_reports') from t_def),
          'the helper call sits after the duplicate and blocking-tag checks and before the movement INSERT');
select ok((select strpos(d, 'o_skip_reason := ''store_closed''') > strpos(d, 'gm_closed_store_conflict(')
              and strpos(d, 'o_skip_reason := ''store_closed''') < strpos(d, 'insert into public.guard_movement_reports') from t_def),
          'the store_closed skip is answered before anything is written');
select ok((select strpos(d, 'errcode = ''55000''') > 0 from t_def), 'the 55000 changed-guard refusal is still there (4b E)');
select is((select strpos(d, '40001') from t_def), 0, 'no hand-raised 40001 anywhere in the function text (PostgREST retries it without bound)');
select is((select count(*)::int from t_def, regexp_matches(d, 'raise exception[^;]*;', 'g') m where m[1] ~ 'p0001' and m[1] not like '%run the filing on its own, not inside a repeatable-read or serializable transaction%'), 0, 'no RAISE names P0001 except the R2-B3 isolation refusal (same errcode as the filing core''s)');

select * from finish();
rollback;
