-- pgTAP proof for public.nav_badge_signals (20261010110000): the insert-only feed that moves the sidebar badges
-- `pendingUsers` and `outGuards`. Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Every assertion counts NEW ROWS PER KEY. Writes that stand for the app's own happen as the real `authenticated`
-- role (set local role + request.jwt.claims); the readbacks happen as the privileged connection, because the
-- table is admin-readable only. The signal table is emptied between cases so each case is counted on its own.
-- Synthetic fixtures only (.invalid addresses, fixed made-up uuids); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

-- ---- fixtures (privileged connection) --------------------------------------------------------------------------------
-- handle_new_user() creates each profile; no employee matches these addresses, so roles/status are set by hand.
insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a1', 'sig-admin@pgtap.invalid',   'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000b1', 'sig-guard@pgtap.invalid',   'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000c1', 'sig-pending@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';

insert into public.employees (id, employee_type, status, full_name) values
  ('e1e1e1e1-0000-4000-8000-000000000001', 'guard', 'on_duty', 'Signal Fixture One'),
  ('e1e1e1e1-0000-4000-8000-000000000002', 'guard', 'on_duty', 'Signal Fixture Two');

create function pg_temp.sigs(p_key text) returns bigint language sql as
  $$ select count(*) from public.nav_badge_signals where key = p_key $$;

-- ---- the table's shape and its closed doors ---------------------------------------------------------------------------
select is(
  (select relrowsecurity from pg_class where oid = 'public.nav_badge_signals'::regclass),
  true, 'row level security is enabled on nav_badge_signals'
);
select is(
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'nav_badge_signals'),
  1::bigint, 'exactly one policy'
);
select is(
  (select cmd from pg_policies where schemaname = 'public' and tablename = 'nav_badge_signals'),
  'SELECT', 'the one policy is a SELECT policy'
);
select ok(not has_table_privilege('anon', 'public.nav_badge_signals', 'select'), 'anon cannot select');
select ok(not has_table_privilege('anon', 'public.nav_badge_signals', 'insert'), 'anon cannot insert');
select ok(has_table_privilege('authenticated', 'public.nav_badge_signals', 'select'), 'authenticated can select');
select ok(
  not has_table_privilege('authenticated', 'public.nav_badge_signals', 'insert')
  and not has_table_privilege('authenticated', 'public.nav_badge_signals', 'update')
  and not has_table_privilege('authenticated', 'public.nav_badge_signals', 'delete'),
  'authenticated holds no write verb on the table'
);
select ok(
  has_table_privilege('service_role', 'public.nav_badge_signals', 'select')
  and has_table_privilege('service_role', 'public.nav_badge_signals', 'insert')
  and has_table_privilege('service_role', 'public.nav_badge_signals', 'update')
  and has_table_privilege('service_role', 'public.nav_badge_signals', 'delete'),
  'service_role holds select/insert/update/delete'
);
select ok(
  not has_function_privilege('authenticated', 'public.nav_badge_signal_bump(text)', 'execute')
  and not has_function_privilege('anon', 'public.nav_badge_signal_bump(text)', 'execute'),
  'the bump helper is not callable by authenticated or anon'
);
select ok(
  not has_function_privilege('authenticated', 'public.nav_badge_signals_employees_upd()', 'execute')
  and not has_function_privilege('authenticated', 'public.nav_badge_signals_profiles_upd()', 'execute'),
  'the trigger functions are not callable by authenticated'
);
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=public'])
     from pg_proc p where p.proname in ('nav_badge_signal_bump', 'nav_badge_signals_profiles_ins',
       'nav_badge_signals_profiles_upd', 'nav_badge_signals_profiles_del', 'nav_badge_signals_employees_ins',
       'nav_badge_signals_employees_upd', 'nav_badge_signals_employees_del') and p.pronamespace = 'public'::regnamespace),
  'every signal function is SECURITY DEFINER with a pinned search_path'
);
select is(
  (select count(*) from pg_trigger where tgname like 'nav_badge_signals_%' and not tgisinternal),
  6::bigint, 'six signal triggers'
);
select ok(
  exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'
            and tablename = 'nav_badge_signals'),
  'nav_badge_signals is in the supabase_realtime publication'
);
select ok(
  not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'
                and tablename = 'profiles'),
  'profiles is not in the supabase_realtime publication'
);
select ok(
  public.is_out_guard_status('suspended') and public.is_out_guard_status('awol_notice_sent')
  and not public.is_out_guard_status('on_duty') and not public.is_out_guard_status(null),
  'is_out_guard_status: out statuses true, on_duty and null false'
);

-- ---- visibility: an admin sees signal rows, a guard sees none ----------------------------------------------------------
delete from public.nav_badge_signals;
select public.nav_badge_signal_bump('outGuards');
select public.nav_badge_signal_bump('pendingUsers');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*) from public.nav_badge_signals), 2::bigint, 'an admin sees the signal rows');
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is((select count(*) from public.nav_badge_signals), 0::bigint, 'a guard sees no signal rows');
-- an admin whose profile is no longer active keeps the role but loses the feed (20261122143000)
reset role;
update public.profiles set status = 'inactive' where id = 'b1b1b1b1-0000-4000-8000-0000000000a1';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*) from public.nav_badge_signals), 0::bigint, 'an INACTIVE admin sees no signal rows');
reset role;
update public.profiles set status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000a1';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*) from public.nav_badge_signals), 2::bigint, 'the same admin sees the rows again once active');
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select throws_ok(
  $$ insert into public.nav_badge_signals (key) values ('outGuards') $$,
  '42501', null, 'a session cannot insert a signal row directly'
);
select throws_ok(
  $$ select public.nav_badge_signal_bump('outGuards') $$,
  '42501', null, 'a session cannot call the bump helper'
);
reset role;
select throws_ok(
  $$ insert into public.nav_badge_signals (key) values ('somethingElse') $$,
  '23514', null, 'the key check refuses an unknown key'
);

-- ---- profiles: the heartbeat never bumps ---------------------------------------------------------------------------
delete from public.nav_badge_signals;
update public.profiles set last_seen_at = now();
select is(pg_temp.sigs('pendingUsers') + pg_temp.sigs('outGuards'), 0::bigint, 'a heartbeat-style update of profiles.last_seen_at does not bump');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select public.touch_last_seen();
reset role;
select is(pg_temp.sigs('pendingUsers') + pg_temp.sigs('outGuards'), 0::bigint, 'touch_last_seen() run as a guard does not bump');

-- ---- profiles: signup and auth.users delete -------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
values ('b1b1b1b1-0000-4000-8000-0000000000d1', 'sig-signup@pgtap.invalid', 'authenticated', 'authenticated');
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'a non-admin signup (profile insert) bumps pendingUsers once');
select is(pg_temp.sigs('outGuards'), 0::bigint, 'a signup does not bump outGuards');

delete from public.nav_badge_signals;
delete from auth.users where id = 'b1b1b1b1-0000-4000-8000-0000000000d1';
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'an auth.users delete cascading to a non-admin profile bumps pendingUsers');

delete from public.nav_badge_signals;
insert into auth.users (id, email, aud, role)
values ('b1b1b1b1-0000-4000-8000-0000000000d2', 'sig-admin2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'] where id = 'b1b1b1b1-0000-4000-8000-0000000000d2';
delete from public.nav_badge_signals;
delete from auth.users where id = 'b1b1b1b1-0000-4000-8000-0000000000d2';
select is(pg_temp.sigs('pendingUsers'), 0::bigint, 'deleting an ADMIN profile does not bump (admins are never pending)');

-- ---- profiles: role changes, written as an admin session ---------------------------------------------------------------
delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.profiles set roles = array['admin'] where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'a role change INTO admin bumps pendingUsers (as authenticated)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.profiles set roles = array['guard'] where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'a role change OUT of admin bumps pendingUsers (as authenticated)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.profiles set roles = roles where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['guard'] where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';
reset role;
select is(pg_temp.sigs('pendingUsers'), 0::bigint, 'a no-op update (same roles) does not bump');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.profiles set roles = array['guard', 'sa'] where id = 'b1b1b1b1-0000-4000-8000-0000000000c1';
reset role;
select is(pg_temp.sigs('pendingUsers'), 0::bigint, 'a role change between two non-admin sets does not bump');

-- ---- employees: out-guard membership, written as an admin session --------------------------------------------------------
delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'suspended' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('outGuards'), 1::bigint, 'a status flip INTO the out set bumps outGuards (as authenticated)');
select is(pg_temp.sigs('pendingUsers'), 0::bigint, 'a status flip does not bump pendingUsers');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'on_sick_leave' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('outGuards'), 0::bigint, 'a flip between two OUT statuses does not bump (membership unchanged)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'on_duty' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('outGuards'), 1::bigint, 'a status flip OUT of the out set bumps outGuards (as authenticated)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'reserve' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
update public.employees set status = 'for_interview' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('outGuards'), 0::bigint, 'a flip between two NON-out statuses does not bump');

delete from public.nav_badge_signals;
update public.employees set full_name = 'Signal Fixture One Renamed' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
select is(pg_temp.sigs('outGuards') + pg_temp.sigs('pendingUsers'), 0::bigint, 'an unrelated employees column update does not bump');

-- ---- employees: links to a user account ----------------------------------------------------------------------------------
delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set user_id = 'b1b1b1b1-0000-4000-8000-0000000000c1' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'setting employees.user_id bumps pendingUsers (as authenticated)');
select is(pg_temp.sigs('outGuards'), 0::bigint, 'setting employees.user_id does not bump outGuards');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set user_id = null where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'clearing employees.user_id bumps pendingUsers (as authenticated)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set linked_user_ids = array['b1b1b1b1-0000-4000-8000-0000000000c1']::uuid[]
 where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'adding a user id to linked_user_ids bumps pendingUsers (as authenticated)');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set linked_user_ids = '{}' where id = 'e1e1e1e1-0000-4000-8000-000000000001';
reset role;
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'removing a user id from linked_user_ids bumps pendingUsers (as authenticated)');

-- ---- employees: insert / delete -----------------------------------------------------------------------------------------------
delete from public.nav_badge_signals;
insert into public.employees (id, employee_type, status, full_name)
values ('e1e1e1e1-0000-4000-8000-000000000003', 'guard', 'on_duty', 'Signal Fixture Three');
select is(pg_temp.sigs('outGuards') + pg_temp.sigs('pendingUsers'), 0::bigint, 'inserting an on_duty, unlinked employee does not bump');

insert into public.employees (id, employee_type, status, full_name)
values ('e1e1e1e1-0000-4000-8000-000000000004', 'guard', 'awol_confirmed', 'Signal Fixture Four');
select is(pg_temp.sigs('outGuards'), 1::bigint, 'inserting an out-status employee bumps outGuards');

delete from public.nav_badge_signals;
insert into public.employees (id, employee_type, status, full_name, linked_user_ids)
values ('e1e1e1e1-0000-4000-8000-000000000005', 'guard', 'on_duty', 'Signal Fixture Five',
        array['b1b1b1b1-0000-4000-8000-0000000000c1']::uuid[]);
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'inserting an employee with a linked account bumps pendingUsers');

delete from public.nav_badge_signals;
delete from public.employees where id = 'e1e1e1e1-0000-4000-8000-000000000004';
select is(pg_temp.sigs('outGuards'), 1::bigint, 'deleting an out-status employee bumps outGuards');
delete from public.nav_badge_signals;
delete from public.employees where id = 'e1e1e1e1-0000-4000-8000-000000000005';
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'deleting an employee with a linked account bumps pendingUsers');
delete from public.nav_badge_signals;
delete from public.employees where id = 'e1e1e1e1-0000-4000-8000-000000000003';
select is(pg_temp.sigs('outGuards') + pg_temp.sigs('pendingUsers'), 0::bigint, 'deleting an on_duty, unlinked employee does not bump');

-- ---- one row per key per STATEMENT ------------------------------------------------------------------------------------------------
delete from public.nav_badge_signals;
insert into public.employees (employee_type, status, full_name)
select 'guard', 'on_duty', 'Signal Bulk ' || g from generate_series(1, 25) g;
select is(pg_temp.sigs('outGuards') + pg_temp.sigs('pendingUsers'), 0::bigint, 'a 25-row insert of on_duty employees does not bump');

delete from public.nav_badge_signals;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'suspended' where full_name like 'Signal Bulk %';
reset role;
select is(pg_temp.sigs('outGuards'), 1::bigint, 'a 25-row status update inserts exactly ONE outGuards row');
select is(pg_temp.sigs('pendingUsers'), 0::bigint, 'and no pendingUsers row');

delete from public.nav_badge_signals;
-- The same login on 25 rows is only a way to make ONE statement touch both predicates; the one-holder trigger (20261230100000) is not under
-- test here, so it is off around this statement only.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
update public.employees
   set status = 'on_duty', linked_user_ids = array['b1b1b1b1-0000-4000-8000-0000000000c1']::uuid[]
 where full_name like 'Signal Bulk %';
alter table public.employees enable trigger trg_employees_one_holder_per_account;
select is(pg_temp.sigs('outGuards'), 1::bigint, 'one statement touching both predicates: exactly one outGuards row');
select is(pg_temp.sigs('pendingUsers'), 1::bigint, 'and exactly one pendingUsers row');

-- ---- rollback and prune ----------------------------------------------------------------------------------------------------------
delete from public.nav_badge_signals;
savepoint before_rolled_back_write;
update public.employees set status = 'suspended' where full_name like 'Signal Bulk %';
rollback to savepoint before_rolled_back_write;
select is(pg_temp.sigs('outGuards') + pg_temp.sigs('pendingUsers'), 0::bigint, 'a rolled-back write leaves no signal row');

delete from public.nav_badge_signals;
insert into public.nav_badge_signals (key, created_at)
select 'outGuards', now() - interval '2 days' from generate_series(1, 3);
insert into public.nav_badge_signals (key, created_at) values ('pendingUsers', now() - interval '1 hour');
select public.nav_badge_signal_bump('outGuards');
select is(
  (select count(*) from public.nav_badge_signals where created_at < now() - interval '1 day'),
  0::bigint, 'a bump prunes rows older than a day'
);
select is(
  (select count(*) from public.nav_badge_signals), 2::bigint,
  'and keeps the recent ones (the 1-hour-old row and the new row)'
);

delete from public.nav_badge_signals;
insert into public.nav_badge_signals (key, created_at)
select 'outGuards', now() - interval '3 days' from generate_series(1, 600);
select public.nav_badge_signal_bump('outGuards');
select is(
  (select count(*) from public.nav_badge_signals where created_at < now() - interval '1 day'),
  100::bigint, 'one bump prunes at most 500 rows'
);

-- ---- the prune stays bounded when the planner believes the table is empty ---------------------------------------------------------
-- The prune once read `delete ... where id in (select ... limit 500 for update skip locked)`. After an autovacuum ANALYZE of a
-- near-empty table (many rolled-back test writes) Postgres picks a Nested Loop Semi Join that rescans the LockRows+Limit subquery
-- per outer row; rows already deleted are skipped on the rescan, so the LIMIT pulls the next ones and ONE bump deleted every old
-- row. 20261125110000 selects the batch once (MATERIALIZED) and deletes with USING.
delete from public.nav_badge_signals;
analyze public.nav_badge_signals;
insert into public.nav_badge_signals (key, created_at)
select 'outGuards', now() - interval '3 days' from generate_series(1, 600);
insert into public.nav_badge_signals (key, created_at)
select 'pendingUsers', now() - interval '1 hour' from generate_series(1, 5);
select public.nav_badge_signal_bump('outGuards');
select is(
  (select count(*) from public.nav_badge_signals where created_at < now() - interval '1 day'),
  100::bigint, 'with stats saying the table is empty, one bump still prunes at most 500 rows'
);
select public.nav_badge_signal_bump('outGuards');
select is(
  (select count(*) from public.nav_badge_signals where created_at < now() - interval '1 day'),
  0::bigint, 'the next bump prunes the remaining old rows'
);
select is(
  (select count(*) from public.nav_badge_signals), 7::bigint,
  'and keeps the 5 recent rows plus the 2 bump rows'
);
select ok(
  (select prosrc ilike '%materialized%' and prosrc ilike '%limit 500%'
     from pg_proc where oid = 'public.nav_badge_signal_bump(text)'::regprocedure),
  'the bump selects its 500-row prune batch once (MATERIALIZED CTE)'
);

select * from finish();
rollback;
