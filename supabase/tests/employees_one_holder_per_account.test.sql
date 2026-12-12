-- Proof for 20261230100000_employees_one_holder_per_account.sql, run by `supabase test db`.
--
-- Also under test (second half of the file): trg_employees_links_version (20270120120000, #2505). Any UPDATE carrying a links_version other than
-- the stored one is refused 'employee_links_changed' and writes nothing (the stale HR form, links changed or not); writers that send no version
-- bump it; an INSERT starts at 0. The two-session race is the row lock + READ COMMITTED re-run of the BEFORE trigger on the newest row (CI cannot
-- interleave two sessions in one pgTAP file).
--
-- Under test: trigger trg_employees_one_holder_per_account (BEFORE INSERT OR UPDATE OF user_id, linked_user_ids). A login may be held by at
-- most one employee for EVERY writer; only NEWLY added accounts are checked, so legacy duplicates can still be cleaned up. The cross-session
-- proof (HR alias save vs the link function) is scripts/sql-arms/20261230100000-account-link-delete-race.mjs. The mixed-writer case (the
-- link function, then an HR-style update) lives in link_account_to_employee_atomic.test.sql.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(56);

insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a1', 'pgtap-oh-a1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a2', 'pgtap-oh-a2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a3', 'pgtap-oh-a3@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a4', 'pgtap-oh-a4@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a5', 'pgtap-oh-a5@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a6', 'pgtap-oh-a6@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a7', 'pgtap-oh-a7@pgtap.invalid', 'authenticated', 'authenticated');
-- a7 is a login whose profile row is gone (auth row survives, as after a restore): nothing to lock
delete from public.profiles where id = 'b1b1b1b1-0000-4000-8000-0000000000a7';

create function pg_temp.acc(n int) returns uuid language sql immutable as $f$ select ('b1b1b1b1-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('b2b2b2b2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mk(n int, p_user uuid default null, p_alias uuid[] default '{}') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, user_id, linked_user_ids)
  values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-OH-' || n, p_user, p_alias);
  return pg_temp.e(n);
end $f$;
create function pg_temp.row(n int) returns text language sql as $f$
  select coalesce(user_id::text, '-') || '|' || linked_user_ids::text from public.employees where id = pg_temp.e(n)
$f$;

-- e1 holds a1 as primary; e2 holds a2 as alias; e6 holds nothing
select pg_temp.mk(1, pg_temp.acc(1));
select pg_temp.mk(2, null, array[pg_temp.acc(2)]);
select pg_temp.mk(6);

-- ===== allow ==================================================================================================================
select lives_ok($$ select pg_temp.mk(3, pg_temp.acc(3)) $$, 'adding a new primary nobody holds succeeds (INSERT)');
select lives_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(4)] where id = pg_temp.e(6) $$,
                'adding a new alias nobody holds succeeds');
select is(pg_temp.row(6), '-|{' || pg_temp.acc(4) || '}', 'and the alias is stored');

-- a legacy duplicate holder (a1 on e1 AND e4), seeded with the trigger off; clearing and rewriting must stay possible
alter table public.employees disable trigger trg_employees_one_holder_per_account;
select pg_temp.mk(4, null, array[pg_temp.acc(1)]);
-- e5: an old alias array with a NULL element plus an account that no longer has a profile
select pg_temp.mk(5, null, array[null, pg_temp.acc(5), pg_temp.acc(7)]::uuid[]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;

select lives_ok($$ update public.employees set linked_user_ids = linked_user_ids where id = pg_temp.e(4) $$,
                'rewriting a row that already carries a legacy duplicate holder, without adding an account, is not blocked');
select lives_ok($$ update public.employees set user_id = user_id, linked_user_ids = linked_user_ids where id = pg_temp.e(1) $$,
                'the other holder of the legacy duplicate can be rewritten too');
select lives_ok($$ update public.employees set linked_user_ids = array_remove(linked_user_ids, pg_temp.acc(7)) where id = pg_temp.e(5) $$,
                'removing an account that has no profile succeeds (dead UUIDs can be cleaned up)');
select lives_ok($$ update public.employees set linked_user_ids = array_remove(linked_user_ids, pg_temp.acc(1)) where id = pg_temp.e(4) $$,
                'array_remove of a legacy duplicate alias succeeds');
select lives_ok($$ update public.employees set user_id = null where id = pg_temp.e(3) $$, 'clearing user_id succeeds');
select is(pg_temp.row(3), '-|{}', 'and it is cleared');
select throws_ok($$ update public.employees set linked_user_ids = array[null, pg_temp.acc(5), pg_temp.acc(2)]::uuid[] where id = pg_temp.e(5) $$,
                 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'an old alias array containing a NULL element does not hide a genuinely new alias: the new alias is still checked');

-- ===== deny (each asserts the row is unchanged) ================================================================================
select pg_temp.mk(7);
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(7)] where id = pg_temp.e(7) $$,
                 'P0001', 'account_not_found: This login no longer exists.',
                 'alias added for an account whose profile does not exist: P0001 account_not_found');
select is(pg_temp.row(7), '-|{}', 'and no alias survives');
select throws_ok($$ update public.employees set user_id = pg_temp.acc(7) where id = pg_temp.e(7) $$,
                 'P0001', 'account_not_found: This login no longer exists.', 'user_id for an account with no profile: account_not_found');
select throws_ok($$ select pg_temp.mk(8, pg_temp.acc(7)) $$,
                 'P0001', 'account_not_found: This login no longer exists.', 'INSERT carrying an account with no profile: account_not_found');
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(1)] where id = pg_temp.e(7) $$,
                 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'adding an alias another employee holds as primary: account_already_linked');
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(2)] where id = pg_temp.e(7) $$,
                 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'adding an alias another employee holds as alias: account_already_linked');
select throws_ok($$ update public.employees set user_id = pg_temp.acc(2) where id = pg_temp.e(7) $$,
                 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'setting user_id to an account another employee holds');
select throws_ok($$ select pg_temp.mk(9, pg_temp.acc(1)) $$,
                 'P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.',
                 'INSERT of a new employee carrying a held account');
select is(pg_temp.row(7), '-|{}', 'the refused updates left the row unchanged');

-- ===== grants ================================================================================================================
select is(has_function_privilege('authenticated', 'public.employees_one_holder_per_account()', 'EXECUTE'), false, 'authenticated may not execute the trigger function');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.employees'::regclass and tgname = 'trg_employees_one_holder_per_account' and tgenabled = 'O'),
          1, 'the trigger is enabled');

-- ===== links_version (stale HR form, #2505) =================================================================================
create function pg_temp.ver(n int) returns bigint language sql as $f$ select links_version from public.employees where id = pg_temp.e(n) $f$;
select pg_temp.mk(20);

select is(pg_temp.ver(20), 0::bigint, 'a new employee starts at links_version 0');
-- allow: the form loaded version 0 and nobody changed the links since
select lives_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(3)], links_version = 0 where id = pg_temp.e(20) $$,
                'a link change that carries the stored version succeeds');
select is(pg_temp.ver(20), 1::bigint, 'and bumps links_version by one');
-- deny: a second form that also loaded version 0 saves after the first
select throws_ok($$ update public.employees set linked_user_ids = array[pg_temp.acc(3), pg_temp.acc(6)], links_version = 0 where id = pg_temp.e(20) $$,
                 'P0001', 'employee_links_changed', 'a link change carrying an older version is refused: employee_links_changed');
select is(pg_temp.row(20), '-|{' || pg_temp.acc(3) || '}', 'and the stale form wrote nothing (links as the first save left them)');
select is(pg_temp.ver(20), 1::bigint, 'and the version did not move');
select lives_ok($$ update public.employees set user_id = pg_temp.acc(6), links_version = 1 where id = pg_temp.e(20) $$,
                'the same save with the reloaded version succeeds');
select is(pg_temp.ver(20), 2::bigint, 'and bumps again');
-- R1-B1: a save that leaves the links alone but carries a version other than the stored one is refused too. Two admins made the same
-- link edit; the second form's login list now equals the stored one, yet it would still write back its stale email list.
select throws_ok($$ update public.employees set remarks = 'pgtap', links_version = 1 where id = pg_temp.e(20) $$,
                 'P0001', 'employee_links_changed', 'a stale version is refused even when the links are unchanged: employee_links_changed');
select is(pg_temp.ver(20), 2::bigint, 'and the stored version is kept (a client cannot set the stamp)');
select is((select remarks from public.employees where id = pg_temp.e(20)), null, 'and the stale save wrote nothing else');
select lives_ok($$ update public.employees set remarks = 'pgtap', links_version = 2 where id = pg_temp.e(20) $$,
                'the same links-unchanged save with the stored version succeeds');
select is(pg_temp.ver(20), 2::bigint, 'and does not bump the version');
-- writers that do not know the column (link_account_to_employee, reset_profile_setup, unlink paths, prune) keep working and bump it
select lives_ok($$ update public.employees set linked_user_ids = '{}' where id = pg_temp.e(20) $$,
                'a link change from a writer that sends no version succeeds');
select is(pg_temp.ver(20), 3::bigint, 'and bumps the version');
-- #3092: a waiting sign-in email (email / emails) is part of the same version, so a removal cannot be written back by a stale form.
-- allow: a writer that names no version (the invite / link paths) changes the emails and bumps by one
select lives_ok($$ update public.employees set email = 'pgtap-w1@pgtap.invalid', emails = array['pgtap-w2@pgtap.invalid'] where id = pg_temp.e(20) $$,
                'an email change from a writer that sends no version succeeds');
select is(pg_temp.ver(20), 4::bigint, 'and bumps the version by one');
-- admin A (form loaded at 4) removes the waiting email w2; admin B still holds the form loaded at 4 with w2 in it
select lives_ok($$ update public.employees set emails = '{}', links_version = 4 where id = pg_temp.e(20) $$,
                'removing a waiting email with the loaded version succeeds');
select is(pg_temp.ver(20), 5::bigint, 'and moves the version');
-- deny: the stale form posts the whole list again, naming the pre-removal version
select throws_ok($$ update public.employees set emails = array['pgtap-w2@pgtap.invalid'], links_version = 4 where id = pg_temp.e(20) $$,
                 'P0001', 'employee_links_changed', 'a stale form that only brings a removed waiting email back is refused: employee_links_changed');
select is((select emails::text from public.employees where id = pg_temp.e(20)), '{}', 'and the removed waiting email stays removed');
-- allow: the current version with the emails unchanged leaves the version alone
select lives_ok($$ update public.employees set email = 'pgtap-w1@pgtap.invalid', emails = '{}', links_version = 5 where id = pg_temp.e(20) $$,
                'a save with the stored version and unchanged emails succeeds');
select is(pg_temp.ver(20), 5::bigint, 'and does not bump the version');
-- R1-S1: a primary-email-only change from a writer that names no version also bumps (catches `email` dropped from the trigger's UPDATE OF list
-- or from its comparison; the changes above all touch `emails`, or both columns).
select lives_ok($$ update public.employees set email = 'pgtap-w3@pgtap.invalid' where id = pg_temp.e(20) $$,
                'a primary-email-only change from a writer that sends no version succeeds');
select is(pg_temp.ver(20), 6::bigint, 'and bumps the version by one (email alone moves it)');
-- R1-B2 / R2-B1: the migration's last statement bumps the version of EVERY employee row, so a form opened before the apply is stale after it
-- (no history window: forms have no age check and older removals are not recorded). It runs once, at apply time, so this runs the same
-- statement (keep in step with 20270128100500) against e22 (email changed), e24 (no email change ever): both move by one.
select pg_temp.mk(22); select pg_temp.mk(24);
update public.employees set emails = array['pgtap-b2a@pgtap.invalid'] where id = pg_temp.e(22);
update public.employees set remarks = 'pgtap' where id = pg_temp.e(24);
create temp table bump_mark as select coalesce(max(id), 0) as id from public.employee_edit_history;
alter table public.employees disable trigger trg_employees_links_version;
alter table public.employees disable trigger a0_employees_edit_history_upd;
alter table public.employees disable trigger nav_badge_signals_employees_upd;
update public.employees set links_version = links_version + 1;
alter table public.employees enable trigger nav_badge_signals_employees_upd;
alter table public.employees enable trigger a0_employees_edit_history_upd;
alter table public.employees enable trigger trg_employees_links_version;
select is(pg_temp.ver(22), 2::bigint, 'an employee whose email changed gets one extra version bump at apply time');
select is(pg_temp.ver(24), 1::bigint, 'an employee with no email change gets it too (a removal older than the history, or than any window, is covered)');
-- #3092 follow-up: the first prod apply timed out on one history insert per employee; the bump must write no history row at all
select is((select count(*)::int from public.employee_edit_history where id > (select id from bump_mark)), 0,
          'the bump writes no edit-history row (the per-row history trigger is off for it)');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.employees'::regclass and tgenabled = 'O'
            and tgname in ('trg_employees_links_version', 'a0_employees_edit_history_upd', 'nav_badge_signals_employees_upd')),
          3, 'the links_version, edit-history and badge triggers are all enabled again after the bump');
update public.employees set remarks = 'pgtap-after-bump' where id = pg_temp.e(24);
select is((select count(*)::int from public.employee_edit_history where employee_id = pg_temp.e(24) and id > (select id from bump_mark)), 1,
          'a real edit after the bump is recorded in the history again');
-- R1-B6: an insert cannot set the stamp (an unbounded value would overflow or break the HR form's own check on every later link change)
select lives_ok($$ insert into public.employees (id, employee_type, status, guard_code, links_version) values (pg_temp.e(21), 'guard', 'on_duty', 'PGT-OH-21', 9223372036854775807) $$,
                'an insert that names a links_version succeeds');
select is(pg_temp.ver(21), 0::bigint, 'and the stored version starts at 0');
select is(has_column_privilege('authenticated', 'public.employees', 'links_version', 'SELECT'), true,
          'authenticated can read links_version back after the HR save (column-level SELECT grant)');
select is(has_function_privilege('authenticated', 'public.employees_links_version_guard()', 'EXECUTE'), false,
          'authenticated may not execute the links_version trigger function');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.employees'::regclass and tgname = 'trg_employees_links_version' and tgenabled = 'O'),
          1, 'the links_version trigger is enabled');

select * from finish();
rollback;
