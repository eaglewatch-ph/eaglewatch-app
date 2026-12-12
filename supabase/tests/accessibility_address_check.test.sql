-- Proof for migration 20270120120200_accessibility_address_check (F6, PR 1): the records, the comparison helpers, the report write paths and the
-- submit RPC that records the check. Run by `supabase test db`, as the real session roles (`set local role` + request.jwt.claims).
--   * tables: RLS on, no policy; anon and authenticated refused on SELECT / INSERT / UPDATE / DELETE of every table; service_role allowed
--   * helpers: _aac_same (case, spaces, NULL = blank, no join ambiguity, the city leg through the option list: alias and rename), _aac_overdue boundaries
--   * report write paths: a session INSERT into accessibility_reports is refused; a report with a check cannot be deleted (waiting AND flagged with its case);
--     a report without one still deletes; deleting an employee cascades; deleting a decider or a login (delete_pending_account) never fails
--   * submit: first update waiting, chain kept / broken, carried, the open-case rules, the Required rule unchanged without a case
-- Later parts of this file prove the decision, HR and list functions. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(342);

-- ---- fixtures ------------------------------------------------------------------------------------------------------------
-- 11 guards (g01..g11) each with their own login, one supervisor employee (no login) and an admin + a pending login
create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('f6a00000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $f$ select ('f6e00000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;

insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 14) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(1, 11) n);
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set status = 'active', roles = array['admin'] where id = pg_temp.uid(12);          -- an admin (actor of the account delete)
-- pg_temp.uid(13) stays pending (no employee)

insert into public.option_list_values (list_key, label) values ('city', 'Cebu City'), ('city', 'Mandaue City');
insert into public.option_list_aliases (list_key, alias_norm, option_id)
  select 'city', 'cebu', v.id from public.option_list_values v where v.list_key = 'city' and v.label = 'Cebu City';

create function pg_temp.mk(n int, p_street text, p_brgy text, p_city text) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, contact_number, civil_status, user_id,
                                street, barangay, city, mode_of_transportation, travel_time_to_detachment, travel_time_home)
  values (pg_temp.eid(n), 'guard', 'reserve', 'Test', 'Guard' || n, 'F6A-' || lpad(n::text, 3, '0'), date '2024-01-01', '09000000001', 'single', pg_temp.uid(n),
          p_street, p_brgy, p_city, 'walk', '10 mins', '10 mins');
end $f$;

-- one filing as the guard n (the caller sets the role); the report id is kept under key k
create temp table t_rep (k text primary key, id uuid);
grant all on t_rep to authenticated, service_role;
create function pg_temp.sub(n int, k text, p_street text, p_brgy text, p_city text, p_cf text[]) returns void language plpgsql as $f$
begin
  insert into t_rep select k, public.submit_accessibility_report(pg_temp.eid(n), '09000000001', 'single', p_street, p_brgy, p_city, 'walk', '10 mins', '10 mins',
                                                                 null, null, false, p_cf);
end $f$;
create function pg_temp.as_guard(n int) returns void language plpgsql as $f$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, true);
end $f$;
create function pg_temp.ck(p_k text) returns public.accessibility_address_checks language sql stable as $f$
  select c.* from public.accessibility_address_checks c where c.report_id = (select r.id from t_rep r where r.k = p_k) $f$;
-- statements that a session role must be refused (SQLSTATE 42501), counted
create function pg_temp.denied() returns int language plpgsql as $f$
declare r record; n int := 0; stmt text;
begin
  for r in select * from (values ('accessibility_address_checks', 'seq'), ('accessibility_address_cases', 'status'), ('accessibility_address_confirmed', 'city'),
                                 ('accessibility_address_check_events', 'event'), ('accessibility_address_check_settings', 'live_since')) t(tbl, col) loop
    foreach stmt in array array[format('select 1 from public.%I', r.tbl), format('insert into public.%I default values', r.tbl),
                                format('update public.%I set %I = null', r.tbl, r.col), format('delete from public.%I', r.tbl)] loop
      begin execute stmt; exception when insufficient_privilege then n := n + 1; when others then null; end;
    end loop;
  end loop;
  return n;
end $f$;

-- ===== tables ==================================================================================================================
select is((select count(*)::int from pg_class where oid in ('public.accessibility_address_checks'::regclass, 'public.accessibility_address_cases'::regclass,
            'public.accessibility_address_confirmed'::regclass, 'public.accessibility_address_check_events'::regclass,
            'public.accessibility_address_check_settings'::regclass) and relrowsecurity), 5, 'tables_rls_on: RLS is on for all five F6 tables');
select is((select count(*)::int from pg_policy where polrelid in ('public.accessibility_address_checks'::regclass, 'public.accessibility_address_cases'::regclass,
            'public.accessibility_address_confirmed'::regclass, 'public.accessibility_address_check_events'::regclass,
            'public.accessibility_address_check_settings'::regclass)), 0, 'tables_no_policies: none of the five tables has a policy');
-- the replayed schema includes the after-deploy go-live file (20270122090000): go-live is set once there. Read it BEFORE the role checks below (service_role's
-- update/delete statements clear the row). The rest of this file runs as it did before PR 2, with go-live unset.
select isnt((select live_since from public.accessibility_address_check_settings), null, 'go_live_migration_ran: the settings row exists and the after-deploy migration set live_since');
update public.accessibility_address_check_settings set live_since = null;
set local role anon;
select is(pg_temp.denied(), 20, 'anon_denied: anon is refused SELECT, INSERT, UPDATE and DELETE on every F6 table (42501)');
reset role;
set local role authenticated;
select is(pg_temp.denied(), 20, 'authenticated_denied: a signed-in session is refused SELECT, INSERT, UPDATE and DELETE on every F6 table (42501)');
reset role;
set local role service_role;
select is(pg_temp.denied(), 0, 'service_role_allowed: service_role is not refused on any of the 20 statements');
reset role;
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where a.grantee = 0 and c.oid in ('public.accessibility_address_checks'::regclass,
            'public.accessibility_address_cases'::regclass, 'public.accessibility_address_confirmed'::regclass, 'public.accessibility_address_check_events'::regclass,
            'public.accessibility_address_check_settings'::regclass, 'public.accessibility_address_check_seq'::regclass)), 0, 'PUBLIC holds nothing on the tables or the sequence');
select ok(not has_sequence_privilege('authenticated', 'public.accessibility_address_check_seq', 'USAGE') and has_sequence_privilege('service_role', 'public.accessibility_address_check_seq', 'USAGE'),
          'the check sequence is closed to sessions and open to service_role');

-- ===== the comparison helpers ==================================================================================================
select ok(public._aac_same('1  Main St', ' Brgy One', 'Cebu City', '1 main st', 'BRGY ONE', 'cebu city'), 'same_address_ignores_case_space: case and repeated spaces never matter');
select ok(public._aac_same('1 Main St', null, 'Cebu City', '1 Main St', '', 'Cebu City'), 'same_address_ignores_null: NULL and blank are the same');
select ok(not public._aac_same('1 Main St', 'Brgy One', 'Cebu City', '1 Main St', 'Brgy Two', 'Cebu City'), 'a differing barangay is not the same address');
select ok(not public._aac_same('a b', 'c', 'Cebu City', 'a', 'b c', 'Cebu City'), 'no join ambiguity: (a b, c) and (a, b c) are different addresses');
select ok(public._aac_same('1 Main St', 'B', 'Cebu', '1 Main St', 'B', 'Cebu City'), 'F2: the city leg resolves an alias to its option (Cebu = Cebu City)');
select ok(not public._aac_same('1 Main St', 'B', 'Cebu City', '1 Main St', 'B', 'Mandaue City'), 'two listed cities are different addresses');
select ok(public._aac_same('1 Main St', 'B', 'Unlisted  Town', '1 Main St', 'B', 'unlisted town'), 'an unlisted city compares as cleaned lower-case text');
update public.option_list_values set label = 'Cebu Metro' where list_key = 'city' and label = 'Cebu City';
insert into public.option_list_aliases (list_key, alias_norm, option_id) select 'city', 'cebu city', id from public.option_list_values where list_key = 'city' and label = 'Cebu Metro';
select ok(public._aac_same('1 Main St', 'B', 'Cebu City', '1 Main St', 'B', 'Cebu Metro'), 'F2: after a rename the stored old spelling still equals the new label (alias leg)');
update public.option_list_values set label = 'Cebu City' where list_key = 'city' and label = 'Cebu Metro';
delete from public.option_list_aliases where list_key = 'city' and alias_norm = 'cebu city';

select is(public._aac_overdue(null, null, now()), false, 'overdue_boundaries: no go-live means never overdue');
select is(public._aac_overdue(timestamptz '2027-01-01 00:00+08', null, timestamptz '2028-01-01 00:00+08'), false, 'overdue: live_since NULL stays false however old the update is');
select is(public._aac_overdue(timestamptz '2026-12-01 00:00+08', timestamptz '2027-01-10 00:00+08', timestamptz '2027-01-16 23:59+08'), false, 'overdue: an update from before launch counts from launch (6 d 23 h 59 m: not yet)');
select is(public._aac_overdue(timestamptz '2026-12-01 00:00+08', timestamptz '2027-01-10 00:00+08', timestamptz '2027-01-17 00:00+08'), true, 'overdue: exactly 7 days after launch is overdue');
select is(public._aac_overdue(timestamptz '2027-01-12 00:00+08', timestamptz '2027-01-01 00:00+08', timestamptz '2027-01-19 00:00+08' - interval '1 microsecond'), false, 'overdue: 7 days minus 1 microsecond after the update is not overdue');
select is(public._aac_overdue(timestamptz '2027-01-12 00:00+08', timestamptz '2027-01-01 00:00+08', timestamptz '2027-01-19 00:00+08'), true, 'overdue: exactly 7 days after the update is overdue');

-- ===== registry rows ===========================================================================================================
select is((select count(*)::int from public.notification_registry where key in ('accessibility_address_flagged', 'accessibility_address_flag_withdrawn',
            'accessibility_address_ruled', 'accessibility_address_ruled_supervisor', 'accessibility_address_flag_opened')), 5, 'the five registry rows exist');
select is((select count(*)::int from public.notification_registry where key in ('accessibility_address_flagged', 'accessibility_address_flag_withdrawn',
            'accessibility_address_ruled', 'accessibility_address_ruled_supervisor') and mandatory and enabled), 4, 'the four SQL-written kinds cannot be switched off (mandatory)');

-- ===== report write paths ======================================================================================================
select pg_temp.mk(1, '1 Old St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(1);
select throws_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, had_changes) values (pg_temp.eid(1), pg_temp.uid(1), false) $$,
                 '42501', null, 'direct_session_insert_refused: a signed-in guard can no longer insert into accessibility_reports (the submit RPC is the only path)');
select pg_temp.sub(1, 'g1a', '1 Old St', 'Brgy One', 'Cebu City', '{}'::text[]);
reset role;
select ok((select count(*) = 1 from public.accessibility_reports where employee_id = pg_temp.eid(1)), 'positive control: the same guard files through submit_accessibility_report');
select is(has_table_privilege('authenticated', 'public.accessibility_reports', 'INSERT'), false, 'authenticated holds no INSERT on accessibility_reports');
select is((select count(*)::int from pg_policy where polrelid = 'public.accessibility_reports'::regclass and polname = 'accessibility_reports: self insert'), 0, 'the self insert policy is gone');

-- a waiting check and a flagged one with its case cannot lose their report
select pg_temp.mk(2, '2 Old St', 'Brgy One', 'Cebu City');
select pg_temp.mk(3, '3 Old St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(2);
select pg_temp.sub(2, 'g2a', '2 New St', 'Brgy One', 'Cebu City', array['address_line_1']);
select pg_temp.as_guard(3);
select pg_temp.sub(3, 'g3a', '3 New St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
update public.accessibility_address_checks set status = 'flagged' where report_id = (select id from t_rep where k = 'g3a');
insert into public.accessibility_address_cases (employee_id, check_id, restored_street, restored_city, flagged_street, flagged_city, restore_outcome, restored_never_checked, status)
  values (pg_temp.eid(3), (select id from t_rep where k = 'g3a'), '3 Old St', 'Cebu City', '3 New St', 'Cebu City', 'restored', true, 'open');
set local role service_role;
select throws_ok($$ delete from public.accessibility_reports where id = (select id from t_rep where k = 'g2a') $$, '23503', null, 'delete_report_with_check_refused: a report with a waiting check cannot be deleted');
select throws_ok($$ delete from public.accessibility_reports where id = (select id from t_rep where k = 'g3a') $$, '23503', null, 'delete_report_with_check_refused: a report with a flagged check and its case cannot be deleted');
reset role;
select is((select count(*)::int from public.accessibility_reports r join public.accessibility_address_checks c on c.report_id = r.id where r.id in (select id from t_rep where k in ('g2a', 'g3a'))), 2, '... and both reports and checks are intact');
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(3)), 1, '... and the case is intact');

-- a pre-launch report (no check row) deletes as before
select pg_temp.mk(4, '4 Old St', 'Brgy One', 'Cebu City');
insert into public.accessibility_reports (id, employee_id, submitted_by, had_changes) values ('f6c00000-0000-4000-8000-000000000004', pg_temp.eid(4), pg_temp.uid(4), false);
set local role service_role;
select lives_ok($$ delete from public.accessibility_reports where id = 'f6c00000-0000-4000-8000-000000000004' $$, 'pre_launch_report_delete_ok: a report without a check row still deletes');
reset role;

-- R2-B1: a report that has a check row keeps its address against a session UPDATE (the submitter or an admin through the table API); an unchecked report and any other column stay editable
insert into public.accessibility_reports (id, employee_id, submitted_by, address_line_1, address_line_2, city, had_changes)
  values ('f6c00000-0000-4000-8000-000000000021', pg_temp.eid(4), pg_temp.uid(4), '4 Old St', 'Brgy One', 'Cebu City', false);
set local role authenticated;
select pg_temp.as_guard(2);
select throws_ok($$ update public.accessibility_reports set address_line_1 = '2 Elsewhere St' where id = (select id from t_rep where k = 'g2a') $$, '42501', null,
                 'frozen_address_guard_denies_submitter: the guard cannot change the address of a report that has a check row');
select pg_temp.as_guard(12);
select throws_ok($$ update public.accessibility_reports set city = 'Mandaue City' where id = (select id from t_rep where k = 'g2a') $$, '42501', null,
                 'frozen_address_guard_denies_admin: an admin cannot change the address of a checked report either');
select pg_temp.as_guard(2);
update public.accessibility_reports set contact_number = '09000000002' where id = (select id from t_rep where k = 'g2a');
select is((select r.contact_number from public.accessibility_reports r where r.id = (select id from t_rep where k = 'g2a')), '09000000002',
          'frozen_address_guard_allows_other_columns: a checked report can still change a non-address column');
select lives_ok($$ update public.accessibility_reports set address_line_1 = '2 New St', address_line_2 = 'Brgy One', city = 'Cebu City' where id = (select id from t_rep where k = 'g2a') $$,
          'frozen_address_guard_allows_same_values: an update that sets the address columns to the values they already hold is not a change');
select pg_temp.as_guard(4);
update public.accessibility_reports set address_line_1 = '4 New St' where id = 'f6c00000-0000-4000-8000-000000000021';
select is((select r.address_line_1 from public.accessibility_reports r where r.id = 'f6c00000-0000-4000-8000-000000000021'), '4 New St',
          'frozen_address_guard_allows_unchecked: a report with no check row (filed before launch) can still change its address');
reset role;
select is((select address_line_1 from public.accessibility_reports where id = (select id from t_rep where k = 'g2a')), '2 New St'::text, '... and the checked report kept the address it was checked with');

-- R2-B2: the form posted a populated street / city it did not list as changed, and the employee's value was cleared before the filing took the row lock: the
-- effective address (the locked, blank one) is judged, so it is the stale-form refusal, not a blank Required field filed
update public.employees set street = null where id = pg_temp.eid(4);
set local role authenticated;
select pg_temp.as_guard(4);
select throws_ok($$ select pg_temp.sub(4, 'cleared_street', '4 New St', 'Brgy One', 'Cebu City', '{}'::text[]) $$, 'P0001', 'The form changed. Refresh the page and fill in Line 1.',
                 'cleared_street_refused: an unlisted street that the locked row has cleared is refused as the stale form');
reset role;
update public.employees set street = '4 New St', city = null where id = pg_temp.eid(4);
set local role authenticated;
select pg_temp.as_guard(4);
select throws_ok($$ select pg_temp.sub(4, 'cleared_city', '4 New St', 'Brgy One', 'Cebu City', '{}'::text[]) $$, 'P0001', 'The form changed. Refresh the page and fill in City.',
                 'cleared_city_refused: an unlisted city that the locked row has cleared is refused as the stale form');
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(4)), 1, '... and nothing was filed by either refusal');

-- deleting a guard cascades through every F6 table
select pg_temp.mk(5, '5 Old St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(5);
select pg_temp.sub(5, 'g5a', '5 New St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
update public.accessibility_address_checks set status = 'flagged' where report_id = (select id from t_rep where k = 'g5a');
insert into public.accessibility_address_cases (employee_id, check_id, restored_street, restored_city, flagged_street, flagged_city, restore_outcome, restored_never_checked, status)
  values (pg_temp.eid(5), (select id from t_rep where k = 'g5a'), '5 Old St', 'Cebu City', '5 New St', 'Cebu City', 'restored', true, 'open');
insert into public.accessibility_address_confirmed (employee_id, street, city, source, confirmed_at) values (pg_temp.eid(5), '5 Old St', 'Cebu City', 'hr', now());
insert into public.accessibility_address_check_events (employee_id, check_id, event) values (pg_temp.eid(5), (select id from t_rep where k = 'g5a'), 'flagged');
select lives_ok($$ delete from public.employees where id = pg_temp.eid(5) $$, 'employee_delete_still_cascades: an employee with a report, check, case, confirmed row and events is deleted cleanly');
select is((select (select count(*) from public.accessibility_reports where employee_id = pg_temp.eid(5))
              + (select count(*) from public.accessibility_address_checks where employee_id = pg_temp.eid(5))
              + (select count(*) from public.accessibility_address_cases where employee_id = pg_temp.eid(5))
              + (select count(*) from public.accessibility_address_confirmed where employee_id = pg_temp.eid(5))
              + (select count(*) from public.accessibility_address_check_events where employee_id = pg_temp.eid(5))), 0::bigint, '... and nothing of it is left');

-- a former decider can be deleted: the check keeps its decision, the audit row stays
select pg_temp.mk(6, '6 Old St', 'Brgy One', 'Cebu City');
insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date)
  values (pg_temp.eid(20), 'supervisor', 'reserve', 'Test', 'Supervisor', 'F6A-020', date '2024-01-01');
set local role authenticated;
select pg_temp.as_guard(6);
select pg_temp.sub(6, 'g6a', '6 New St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
update public.accessibility_address_checks set status = 'confirmed', decided_by = pg_temp.uid(14), decided_by_employee = pg_temp.eid(20), decided_at = now(), how_checked = 'knows_area'
 where report_id = (select id from t_rep where k = 'g6a');
insert into public.audit_log (actor_id, actor_role, action, resource_type, resource_id) values (pg_temp.uid(14), 'supervisor', 'accessibility.address_confirm', 'accessibility_reports', (select id::text from t_rep where k = 'g6a'));
select lives_ok($$ delete from public.employees where id = pg_temp.eid(20) $$, 'decider_employee_delete_ok: deleting the supervisor who decided another guard''s check succeeds');
select is((select coalesce(decided_by_employee::text, '') || '/' || status from public.accessibility_address_checks where report_id = (select id from t_rep where k = 'g6a')), '/confirmed'::text,
          '... decided_by_employee is NULL and the decision stays');
select is((select count(*)::int from public.audit_log where action = 'accessibility.address_confirm' and resource_id = (select id::text from t_rep where k = 'g6a')), 1, '... and the audit row is intact');

-- F1: deleting a login (delete_pending_account) keeps the report and its check
select pg_temp.mk(7, '7 Old St', 'Brgy One', 'Cebu City');
insert into public.accessibility_reports (id, employee_id, submitted_by, had_changes) values ('f6c00000-0000-4000-8000-000000000013', pg_temp.eid(7), pg_temp.uid(13), false);
insert into public.accessibility_address_checks (report_id, employee_id, seq, submitted_at, chain_before_confirmed, status)
  values ('f6c00000-0000-4000-8000-000000000013', pg_temp.eid(7), nextval('public.accessibility_address_check_seq'), now(), false, 'waiting');
set local role service_role;
select is((public.delete_pending_account(pg_temp.uid(12), pg_temp.uid(13), '{}'::text[], 'pending', null)) ->> 'status', 'ok', 'account_delete_with_check: deleting a pending login whose report has a check succeeds');
reset role;
select is((select count(*)::int from auth.users where id = pg_temp.uid(13)), 0, '... the login is gone');
select is((select coalesce(submitted_by::text, '') || '/' || (select count(*) from public.accessibility_address_checks c where c.report_id = r.id)::text from public.accessibility_reports r where r.id = 'f6c00000-0000-4000-8000-000000000013'),
          '/1'::text, '... the report and its check survive with submitted_by NULL');
select is((select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'accessibility_reports' and column_name = 'submitted_by'), 'YES', 'submitted_by is nullable');

-- ===== submit_accessibility_report records the check (Task 2) ===================================================================
select pg_temp.mk(8, '8 Old St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(8);
select pg_temp.sub(8, 'a8', '8 New St', 'Brgy One', 'cebu  city', array['address_line_1', 'city']);
reset role;
select is((select status || '|' || before_street || '|' || sent_street || '|' || sent_city || '|' || chain_before_street || '|' || chain_before_confirmed::text from pg_temp.ck('a8')),
          'waiting|8 Old St|8 New St|Cebu City|8 Old St|false', 'first_update_waiting: before and sent captured, the sent city is the canonical label, the chain starts at the before address');
select is((select report_id from pg_temp.ck('a8')), (select id from t_rep where k = 'a8'), '... and the check is keyed to the report just filed');

select pg_temp.mk(9, 'A St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(9);
select pg_temp.sub(9, 'a9', 'B St', 'Brgy One', 'Cebu City', array['address_line_1']);
select pg_temp.sub(9, 'b9', 'C St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
select is((select status || '|' || (superseded_by = (select id from t_rep where k = 'b9'))::text from pg_temp.ck('a9')), 'superseded|true', 'second_update_supersedes: the first check is superseded by the second');
select is((select status || '|' || chain_before_street || '|' || before_street from pg_temp.ck('b9')), 'waiting|A St|B St', '... and the second keeps the chain: the restore target is the address before the first update');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(9) and event = 'superseded'), 1, '... one superseded event is logged');

select pg_temp.mk(10, 'A St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(10);
select pg_temp.sub(10, 'a10', 'B St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
update public.employees set street = 'C St' where id = pg_temp.eid(10);     -- HR (or an import) changes the address in between
set local role authenticated;
select pg_temp.sub(10, 'b10', 'D St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
select is((select chain_before_street from pg_temp.ck('b10')), 'C St', 'chain_breaks_on_external_change: a write that is not the previous update starts a new chain at its own before address');
select is((select status from pg_temp.ck('a10')), 'superseded', '... and the earlier waiting check is still superseded');

select pg_temp.mk(11, 'A St', 'Brgy One', 'Cebu City');
insert into public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_at)
  values (pg_temp.eid(11), 'A St', 'Brgy One', 'Cebu City', 'supervisor', 'f6c00000-0000-4000-8000-0000000000aa', now());
set local role authenticated;
select pg_temp.as_guard(11);
select pg_temp.sub(11, 'a11', 'B St', 'Brgy One', 'Cebu City', array['address_line_1']);
select pg_temp.sub(11, 'b11', 'C St', 'Brgy One', 'Cebu City', array['address_line_1']);
reset role;
select is((select chain_before_confirmed::text || '|' || chain_before_street from pg_temp.ck('a11')), 'true|A St', 'chain_before_confirmed_captured: the first update started at the confirmed address');
select is((select chain_before_confirmed::text || '|' || chain_before_street from pg_temp.ck('b11')), 'true|A St', '... and the second update inherits both through the chain');
set local role authenticated;
select pg_temp.sub(11, 'c11', 'A St', 'brgy  one', 'Cebu City', array['address_line_1']);
reset role;
select is((select status || '|' || carried_from::text from pg_temp.ck('c11')), 'carried|f6c00000-0000-4000-8000-0000000000aa', 'same_as_confirmed_carried: an update that sends the confirmed address (ignoring case and spaces) is carried, never waiting');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(11) and event = 'carried'), 1, '... with one carried event');
select is((select status from pg_temp.ck('b11')), 'superseded', '... and it supersedes the earlier waiting update');

-- open case: the address is kept by the database
set local role authenticated;
select pg_temp.as_guard(1);
select pg_temp.sub(1, 'x', '1 Old St', 'Brgy One', 'Cebu City', '{}'::text[]);
reset role;
insert into public.accessibility_address_cases (employee_id, check_id, restored_street, restored_city, flagged_street, flagged_city, restore_outcome, restored_never_checked, status)
  values (pg_temp.eid(1), (select id from t_rep where k = 'g1a'), '1 Old St', 'Cebu City', '1 Old St', 'Cebu City', 'disputed', true, 'open');
update public.profiles set last_accessibility_at = null where id = pg_temp.uid(1);
set local role authenticated;
select pg_temp.as_guard(1);
select pg_temp.sub(1, 'oc', 'Posted St', 'Posted Brgy', 'Mandaue City', array['address_line_1', 'address_line_2', 'city']);
reset role;
select is((select street || '|' || barangay || '|' || city from public.employees where id = pg_temp.eid(1)), '1 Old St|Brgy One|Cebu City', 'submit_with_open_case_ignores_address: the posted address changed nothing');
select is((select status from pg_temp.ck('oc')), 'case_open', '... the check is marked case_open');
select is((select array_to_string(changed_fields, ',') from public.accessibility_reports where id = (select id from t_rep where k = 'oc')), '', '... no address key is listed as changed');
select is((select address_line_1 || '|' || city from public.accessibility_reports where id = (select id from t_rep where k = 'oc')), '1 Old St|Cebu City', '... the report keeps the locked address, not the posted one');
select ok((select last_accessibility_at is not null from public.profiles where id = pg_temp.uid(1)), '... and the update still counts as done (last_accessibility_at bumped)');
select is((select status from public.accessibility_address_cases where employee_id = pg_temp.eid(1)), 'open', '... the case is untouched');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(1) and event = 'case_open_update'), 1, '... one case_open_update event');

-- open case + partial address (street NULL, city set, Line 1 Required): still files
update public.employees set street = null where id = pg_temp.eid(1);
set local role authenticated;
select pg_temp.as_guard(1);
select pg_temp.sub(1, 'oc2', '', '', '', array['address_line_1', 'address_line_2', 'city']);
reset role;
select is((select count(*)::int from public.accessibility_reports where id = (select id from t_rep where k = 'oc2')), 1, 'open_case_partial_address_still_files: a restored city-only address does not block the filing');
select ok((select street is null and city = 'Cebu City' from public.employees where id = pg_temp.eid(1)), '... and the address is unchanged');

-- the same blank without a case is refused as before
update public.accessibility_address_cases set status = 'withdrawn' where employee_id = pg_temp.eid(1);
set local role authenticated;
select pg_temp.as_guard(1);
select throws_ok($$ select pg_temp.sub(1, 'nb', '', 'Brgy One', 'Cebu City', array['address_line_1']) $$, 'P0001', 'The form changed. Refresh the page and fill in Line 1.',
                 'no_open_case_blank_required_still_refused: the Required rule is unchanged without an open case');
reset role;

-- the function keeps its signature, attributes and ACL
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.proname = 'submit_accessibility_report' and p.pronamespace = 'public'::regnamespace),
          array['lock_timeout=5s', 'search_path=public'], 'submit keeps SET search_path = public and lock_timeout = 5s');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.proname = 'submit_accessibility_report' and p.pronamespace = 'public'::regnamespace) is not null, true, 'submit has an explicit ACL');
select ok(has_function_privilege('authenticated', 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[], text, text, text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[], text, text, text)', 'EXECUTE'),
          'submit stays executable by authenticated and closed to anon');
select ok(not has_function_privilege('authenticated', 'public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid)', 'EXECUTE'),
          '_aac_record_check is service_role only');
select ok(not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like '\_aac\_%'
                        and (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE'))),
          'no _aac_ helper is executable by anon or authenticated');

-- ===== the expected address (R4-B2): the filing refuses an address edit made on a stale read ====================================
-- Failure caught: an admin edit of the address committed between the action's read and the RPC's row lock is overwritten (or mixed with the guard's edit), and an
-- old caller (no expected values) or a guard under an open case is refused by the new rule.
insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(150, 151) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(150, 151) n);
select pg_temp.mk(150, '150 Old St', 'Brgy One', 'Cebu City');
select pg_temp.mk(151, '151 Old St', 'Brgy One', 'Cebu City');
create function pg_temp.sube(n int, k text, p_street text, p_brgy text, p_city text, p_cf text[], e1 text, e2 text, ec text) returns void language plpgsql as $f$
begin
  insert into t_rep select k, public.submit_accessibility_report(pg_temp.eid(n), '09000000001', 'single', p_street, p_brgy, p_city, 'walk', '10 mins', '10 mins',
                                                                 null, null, false, p_cf, e1, e2, ec);
end $f$;

-- allow: the locked address is the one the form showed -> the edit is written and listed
set local role authenticated;
select pg_temp.as_guard(150);
select pg_temp.sube(150, 'x1', '150 New St', 'Brgy One', 'Cebu City', array['address_line_1'], '150 Old St', 'Brgy One', 'Cebu City');
reset role;
select is((select street from public.employees where id = pg_temp.eid(150)), '150 New St', 'expected_matches_writes: the address the form showed is still the locked one, so the edit is written');
select is((select array_to_string(changed_fields, ',') from public.accessibility_reports where id = (select id from t_rep where k = 'x1')), 'address_line_1', '... and the report lists the street only');
set local role authenticated;
select pg_temp.as_guard(150);
select pg_temp.sube(150, 'x2', '150 Newer St', 'Brgy One', 'Cebu City', array['address_line_1'], '  150 New St ', ' Brgy One', 'Cebu City  ');
reset role;
select is((select street from public.employees where id = pg_temp.eid(150)), '150 Newer St', 'expected_is_trimmed: surrounding blanks in the expected values do not make a false mismatch');

-- deny: an admin corrected the city after the form was read -> refused with the sentence, nothing written
update public.employees set city = 'Mandaue City' where id = pg_temp.eid(150);
set local role authenticated;
select pg_temp.as_guard(150);
select throws_ok($$ select pg_temp.sube(150, 'x3', '150 Third St', 'Brgy One', 'Cebu City', array['address_line_1'], '150 Newer St', 'Brgy One', 'Cebu City') $$,
                 'P0001', 'The form changed. Refresh the page and try again.', 'expected_differs_refused: the locked city is not the one the form showed');
select throws_ok($$ select pg_temp.sube(150, 'x3', '150 Third St', 'Brgy One', 'Mandaue City', array['address_line_1'], '150 Wrong St', 'Brgy One', 'Mandaue City') $$,
                 'P0001', 'The form changed. Refresh the page and try again.', '... and so is a locked street that is not the one the form showed');
reset role;
select is((select street || '|' || city from public.employees where id = pg_temp.eid(150)), '150 Newer St|Mandaue City', '... the employee is unchanged (the admin''s city stands)');
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(150)), 2, '... and no report row was written by the refused calls');

-- compat: a caller that sends no expected values (the app live before this change) is not refused for the same stale form
set local role authenticated;
select pg_temp.as_guard(150);
select pg_temp.sube(150, 'x4', '150 Third St', 'Brgy One', 'Cebu City', array['address_line_1'], null, null, null);
reset role;
select is((select street from public.employees where id = pg_temp.eid(150)), '150 Third St', 'no_expected_behaves_as_before: without expected values the edit is written as it always was');
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(150)), 3, '... one more report row');

-- open case: the address is kept by the database, so a stale expected address must not block the filing
set local role authenticated;
select pg_temp.as_guard(151);
select pg_temp.sub(151, 'y1', '151 Old St', 'Brgy One', 'Cebu City', '{}'::text[]);
reset role;
insert into public.accessibility_address_cases (employee_id, check_id, restored_street, restored_city, flagged_street, flagged_city, restore_outcome, restored_never_checked, status)
  values (pg_temp.eid(151), (select id from t_rep where k = 'y1'), '151 Old St', 'Cebu City', '151 Old St', 'Cebu City', 'disputed', true, 'open');
set local role authenticated;
select pg_temp.as_guard(151);
select lives_ok($$ select pg_temp.sube(151, 'y2', 'Posted St', 'Brgy One', 'Mandaue City', array['address_line_1', 'city'], 'Not The Address', 'Brgy One', 'Cebu City') $$,
                'expected_ignored_under_open_case: a stale expected address does not block a filing whose address the database keeps');
reset role;
select is((select street || '|' || city from public.employees where id = pg_temp.eid(151)), '151 Old St|Cebu City', '... and the address is unchanged');

-- R5-B1 ownership with a NULL element in linked_user_ids: an unrelated login is refused (the old test was NULL there and skipped the refusal), the real linked login files
-- uid(154) holds employee 154, uid(153) is linked to it next to a NULL element, uid(152) is unrelated
insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(152, 154) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(152, 154) n);
select pg_temp.mk(154, '154 Old St', 'Brgy One', 'Cebu City');
update public.employees set linked_user_ids = array[pg_temp.uid(153), null]::uuid[] where id = pg_temp.eid(154);
set local role authenticated;
select pg_temp.as_guard(152);
select throws_ok($$ select pg_temp.sube(154, 'z0', '154 Hijack St', 'Brgy One', 'Cebu City', array['address_line_1'], '154 Old St', 'Brgy One', 'Cebu City') $$,
                 'P0001', 'Not authorized for this employee', 'null_linked_element_unrelated_login_refused: a NULL element in linked_user_ids does not let an unrelated login file for the employee');
reset role;
select is((select street from public.employees where id = pg_temp.eid(154)), '154 Old St', '... and the employee is unchanged');
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(154)), 0, '... and no report row was written');
set local role authenticated;
select pg_temp.as_guard(153);
select lives_ok($$ select pg_temp.sube(154, 'z1', '154 New St', 'Brgy One', 'Cebu City', array['address_line_1'], '154 Old St', 'Brgy One', 'Cebu City') $$,
                'null_linked_element_real_linked_login_files: the linked login still files for the employee');
reset role;
select is((select street from public.employees where id = pg_temp.eid(154)), '154 New St', '... and the edit is written');

-- ACL: one 16-argument function, closed to anon, open to authenticated; the 13-argument one is gone
select is((select count(*)::int from pg_proc p where p.proname = 'submit_accessibility_report' and p.pronamespace = 'public'::regnamespace), 1, 'submit has exactly one signature (a second overload would make the live app''s named calls ambiguous)');
select is(to_regprocedure('public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])')::text, null::text, '... and the 13-argument one no longer exists');

-- ===== Part 2 fixtures (Tasks 3-4): detachments, supervisors, HR actors, guards ===================================================
-- The one-holder trigger now refuses dead, shared and ambiguous aliases, but data that predates it can still hold them: the fixtures below build exactly
-- those rows, so the trigger is off for the rest of this (rolled-back) transaction.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
-- go-live is set for every test below (live_since NULL is switched on in the tests that need it)
-- (the service_role delete test above removed the seeded settings row inside this transaction: put it back)
insert into public.accessibility_address_check_settings (id, live_since) values (true, now() - interval '30 days') on conflict (id) do update set live_since = excluded.live_since;
insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(21, 130) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(21, 130) n);
update public.profiles set roles = array['supervisor'] where id in (pg_temp.uid(41), pg_temp.uid(42), pg_temp.uid(46), pg_temp.uid(47), pg_temp.uid(49), pg_temp.uid(50), pg_temp.uid(54));
update public.profiles set status = 'inactive', roles = array['supervisor'] where id = pg_temp.uid(43);          -- an inactive supervisor
update public.profiles set roles = array['admin', 'supervisor'] where id = pg_temp.uid(44);                      -- an admin who is also a supervisor (preview only)
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'] where id = pg_temp.uid(51);   -- HR: admin whose classification does NOT include Deployment
update public.profiles set status = 'inactive', roles = array['admin'] where id = pg_temp.uid(52);              -- an inactive admin
insert into public.detachments (id, name, area, city) values
  ('f6d00000-0000-4000-8000-000000000001', 'F6 Detachment One', 'Visayas', 'Cebu City'),
  ('f6d00000-0000-4000-8000-000000000002', 'F6 Detachment Two', 'Visayas', 'Cebu City'),
  ('f6d00000-0000-4000-8000-000000000003', 'F6 Detachment Three (no supervisor)', 'Visayas', 'Cebu City');

-- a guard n in detachment one (address '<n> Old St, Brgy One, Cebu City')
create function pg_temp.gd(n int) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, n::text || ' Old St', 'Brgy One', 'Cebu City');
  update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000001' where id = pg_temp.eid(n);
end $f$;
-- the guard files an update (street changes; barangay and city are re-sent as given)
create function pg_temp.file(n int, k text, p_street text, p_brgy text default 'Brgy One', p_city text default 'Cebu City') returns void language plpgsql as $f$
begin
  execute 'set local role authenticated';
  perform pg_temp.as_guard(n);
  perform pg_temp.sub(n, k, p_street, p_brgy, p_city, array['address_line_1', 'address_line_2', 'city']);
  execute 'reset role';
end $f$;
create function pg_temp.rid(k text) returns uuid language sql stable as $f$ select r.id from t_rep r where r.k = $1 $f$;
create function pg_temp.cfm(k text, ver int, s int, how text default 'knows_area') returns jsonb language sql as $f$
  select public.accessibility_address_confirm(pg_temp.rid(k), ver, pg_temp.uid(s), how) $f$;
create function pg_temp.flg(k text, ver int, s int, reason text default 'looks_fake', how text default 'knows_area', note text default null) returns jsonb language sql as $f$
  select public.accessibility_address_flag(pg_temp.rid(k), ver, pg_temp.uid(s), reason, how, note) $f$;
create function pg_temp.unf(p_case uuid, ver int, s int, how text default 'knows_area') returns jsonb language sql as $f$
  select public.accessibility_address_unflag(p_case, ver, pg_temp.uid(s), how) $f$;
create function pg_temp.ocase(n int) returns uuid language sql stable as $f$
  select k.id from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(n) and k.status = 'open' $f$;
create function pg_temp.addr(n int) returns text language sql stable as $f$
  select coalesce(e.street, '') || '|' || coalesce(e.barangay, '') || '|' || coalesce(e.city, '') from public.employees e where e.id = pg_temp.eid(n) $f$;

-- supervisors (employee rows with a login; S1 = 41 also holds login 50 as an alias), assigned to detachment one; 46 to detachment two
select pg_temp.gd(41); select pg_temp.gd(42); select pg_temp.gd(43); select pg_temp.gd(44); select pg_temp.gd(45); select pg_temp.gd(46); select pg_temp.gd(47); select pg_temp.gd(48);
select pg_temp.gd(54);
update public.employees set employee_type = 'supervisor' where id in (select pg_temp.eid(n) from generate_series(41, 48) n union select pg_temp.eid(54));
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000002' where id = pg_temp.eid(46);
update public.employees set linked_user_ids = array[pg_temp.uid(50)] where id = pg_temp.eid(41);
update public.employees set user_id = null, linked_user_ids = array[pg_temp.uid(47)] where id in (pg_temp.eid(47), pg_temp.eid(48));    -- 47: an alias of TWO rows, no primary
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(41)), ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(42)),
  ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(43)), ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(44)),
  ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(45)), ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(47)),
  ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(54)), ('f6d00000-0000-4000-8000-000000000002', pg_temp.eid(46));
-- statements an anon / authenticated session must be refused (42501): the Task 3 functions, counted
create function pg_temp.exec_denied3() returns int language plpgsql as $f$
declare n int := 0; stmt text; z constant text := '00000000-0000-4000-8000-000000000000';
begin
  foreach stmt in array array[
    format($q$select public.accessibility_address_confirm(%L, 0, %L, 'knows_area')$q$, z, z),
    format($q$select public.accessibility_address_flag(%L, 0, %L, 'looks_fake', 'knows_area', null)$q$, z, z),
    format($q$select public.accessibility_address_unflag(%L, 0, %L, 'knows_area')$q$, z, z),
    format($q$select public._aac_actor_employee(%L)$q$, z), format($q$select public._aac_employee_can_check(%L, %L)$q$, z, z),
    format($q$select public._aac_check_scope(%L, %L)$q$, z, z), format($q$select public._aac_has_checker(%L)$q$, z),
    format($q$select public._aac_lock_for_decision(%L, %L)$q$, z, z), format($q$select public._aac_guard_recipients(%L)$q$, z),
    format($q$select public._aac_set_address(%L, 'x', 'x', 'x')$q$, z)] loop
    begin execute stmt; exception when insufficient_privilege then n := n + 1; when others then null; end;
  end loop;
  return n;
end $f$;

-- ===== Task 3: confirm ===========================================================================================================
select pg_temp.gd(60);
select pg_temp.file(60, 'k60', '60 New St');
set local role service_role;
select is(pg_temp.cfm('k60', 0, 41) ->> 'code', 'ok', 'confirm_ok_sets_confirmed_address: a supervisor of the detachment confirms a waiting update');
reset role;
select is((select c.status || '|' || c.decided_by::text || '|' || c.decided_by_employee::text || '|' || c.how_checked || '|' || c.decision_version::text
             from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k60')),
          'confirmed|' || pg_temp.uid(41)::text || '|' || pg_temp.eid(41)::text || '|knows_area|1', '... the check records the decider, their employee, how and the new version');
select is((select f.street || '|' || f.source || '|' || f.confirmed_by::text from public.accessibility_address_confirmed f where f.employee_id = pg_temp.eid(60)),
          '60 New St|supervisor|' || pg_temp.uid(41)::text, '... the confirmed address is the one the guard sent');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(60) and event = 'confirmed')
          + (select count(*)::int from public.audit_log where action = 'accessibility.address_confirm' and resource_id = pg_temp.rid('k60')::text), 2, '... one event and one audit row');
set local role service_role;
select is(pg_temp.cfm('k60', 0, 41) ->> 'code', 'stale_decision', 'a replayed confirm with the old version is refused');
select is(pg_temp.cfm('k60', 1, 41) ->> 'code', 'wrong_status', 'a confirmed check cannot be confirmed again');
select is(pg_temp.cfm('k60', 1, 41, 'hr') ->> 'code', 'bad_input', 'a supervisor cannot record how = hr');
reset role;

-- ===== Task 3: flag ==============================================================================================================
select pg_temp.gd(61);
select pg_temp.file(61, 'k61', '61 New St');
set local role service_role;
select is(pg_temp.flg('k61', 0, 41, 'looks_fake', 'interviewed', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'flag_restores_chain_before: the flag is accepted');
reset role;
select is(pg_temp.addr(61), '61 Old St|Brgy One|Cebu City', '... the address before the update is back on the employee at once');
select is((select k.restore_outcome || '|' || k.restored_street || '|' || k.flagged_street || '|' || k.restored_never_checked::text || '|' || k.status || '|' || k.opened_by::text
             from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(61)),
          'restored|61 Old St|61 New St|true|open|' || pg_temp.uid(41)::text, '... an open case holds the restore target, the flagged address and the flagger');
select is((select c.status || '|' || c.decision_version::text || '|' || c.flag_reason || '|' || c.how_checked || '|' || c.flag_note
             from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k61')), 'flagged|1|looks_fake|interviewed|NOTE-MARKER-F6', '... the check is flagged with reason, how and the private note');

select pg_temp.gd(62);
select pg_temp.file(62, 'k62', '62 New St');
update public.employees set street = '62 HR St' where id = pg_temp.eid(62);                       -- HR (or F5) changed the address after the update
set local role service_role;
select is(pg_temp.flg('k62', 0, 41) ->> 'code', 'ok', 'flag_changed_since_leaves_address: the flag is accepted');
reset role;
select is(pg_temp.addr(62), '62 HR St|Brgy One|Cebu City', '... the newer address is NOT overwritten');
select is((select k.restore_outcome || '|' || k.restored_street from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(62)), 'changed_since|62 Old St', '... the case says changed_since and keeps the restore target');

select pg_temp.gd(63);
select pg_temp.file(63, 'k63', '63 Old St');                                                     -- a "no change" update: the same address
set local role service_role;
select is(pg_temp.flg('k63', 0, 41) ->> 'code', 'ok', 'flag_disputed_on_no_change_update: a no-change update can be flagged');
reset role;
select is((select k.restore_outcome from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(63)) || '|' || pg_temp.addr(63), 'disputed|63 Old St|Brgy One|Cebu City', '... disputed, and the address stays as it is');

-- reflag: confirmed A, A->B, B confirmed, then reflagged (by the same deciding EMPLOYEE, here through its second login 50)
select pg_temp.gd(64);
insert into public.accessibility_address_confirmed (employee_id, street, barangay, city, source, confirmed_at) values (pg_temp.eid(64), '64 Old St', 'Brgy One', 'Cebu City', 'supervisor', now());
select pg_temp.file(64, 'k64', '64 New St');
set local role service_role;
select is(pg_temp.cfm('k64', 0, 41) ->> 'code', 'ok', 'reflag_keeps_never_checked_label: the update is confirmed first');
select is(pg_temp.flg('k64', 1, 50) ->> 'code', 'ok', '... the same supervisor employee reflags it through a second login (decider = employee)');
reset role;
select is((select k.restore_outcome || '|' || k.restored_street || '|' || k.restored_never_checked::text from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(64)),
          'restored|64 Old St|false', '... restored to A, and A was a confirmed address so "never checked" is false');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(64) and event = 'reflagged')
          + (select count(*)::int from public.accessibility_address_confirmed where employee_id = pg_temp.eid(64)), 1, '... a reflagged event, and the flagged address is no longer a confirmed one');
select pg_temp.gd(65);
select pg_temp.file(65, 'k65', '65 New St');
set local role service_role;
select is(pg_temp.cfm('k65', 0, 41) ->> 'code', 'ok', 'pre-launch variant: confirmed');
select is(pg_temp.flg('k65', 1, 42) ->> 'code', 'not_decider', '... a different supervisor employee cannot reflag it');
select is(pg_temp.flg('k65', 1, 41) ->> 'code', 'ok', '... the deciding supervisor can');
reset role;
select is((select k.restored_never_checked::text from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(65)), 'true', '... and the restored address was never checked by anyone (true)');

-- not live
select pg_temp.gd(89);
select pg_temp.file(89, 'k89', '89 New St');
update public.accessibility_address_check_settings set live_since = null;
set local role service_role;
select is(pg_temp.flg('k89', 0, 41) ->> 'code', 'not_live', 'flag_refused_when_not_live: flag refused while live_since is NULL');
select is(pg_temp.cfm('k89', 0, 41) ->> 'code', 'not_live', '... confirm too');
select is(pg_temp.unf(pg_temp.ocase(61), 1, 41) ->> 'code', 'not_live', '... and unflag');
reset role;
update public.accessibility_address_check_settings set live_since = now() - interval '30 days';
select is((select c.status || '|' || c.decision_version::text from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k89')) || '|' || pg_temp.addr(89), 'waiting|0|89 New St|Brgy One|Cebu City', '... nothing was written');

-- scope
select pg_temp.gd(66);
select pg_temp.file(66, 'k66', '66 New St');
delete from public.detachment_supervisors where employee_id = pg_temp.eid(41);
set local role service_role;
select is(pg_temp.flg('k66', 0, 41) ->> 'code', 'not_in_scope', 'flag_refused_after_scope_removed: the supervisor was unassigned after the list loaded');
reset role;
insert into public.detachment_supervisors (detachment_id, employee_id) values ('f6d00000-0000-4000-8000-000000000001', pg_temp.eid(41));
select is((select c.status from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k66')) || '|' || pg_temp.addr(66), 'waiting|66 New St|Brgy One|Cebu City', '... nothing was written');

select pg_temp.gd(67);
select pg_temp.file(67, 'k67', '67 New St');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000002' where id = pg_temp.eid(67);       -- the guard was transferred
set local role service_role;
select is(pg_temp.flg('k67', 0, 41) ->> 'code', 'not_in_scope', 'flag_refused_after_transfer: the old detachment''s supervisor can no longer flag');
select is(pg_temp.flg('k67', 0, 46) ->> 'code', 'ok', '... the new detachment''s supervisor can');
reset role;

select pg_temp.file(41, 'k41', '41 New St');
select pg_temp.gd(68);
select pg_temp.file(68, 'k68', '68 New St');
update public.employees set linked_user_ids = array[pg_temp.uid(49)] where id = pg_temp.eid(68);
set local role service_role;
select is(pg_temp.flg('k41', 0, 41) ->> 'code', 'own_update', 'supervisor_cannot_act_on_own_linked_row: a supervisor cannot check their own update');
select is(pg_temp.flg('k68', 0, 49) ->> 'code', 'own_update', '... nor an update on the row their login is an alias of');
select is(pg_temp.flg('k41', 0, 42) ->> 'code', 'ok', 'peer_supervisor_can_check_supervisor_update: another supervisor of the detachment checks it');
reset role;

select pg_temp.gd(69);
select pg_temp.file(69, 'k69', '69 New St');
set local role service_role;
select is(pg_temp.flg('k69', 0, 43) ->> 'code', 'not_allowed', 'inactive_supervisor_refused: an inactive supervisor is refused');
select is(pg_temp.flg('k69', 0, 44) ->> 'code', 'preview_only', 'admin_supervisor_is_preview_only: an admin who is also a supervisor can only preview');
select is(pg_temp.flg('k69', 0, 47) ->> 'code', 'not_in_scope', 'ambiguous_alias_refused: a login that is an alias of two employees and primary of none');
select is(pg_temp.flg('k69', 0, 45) ->> 'code', 'not_allowed', 'role_less_listed_employee_refused: an employee listed as a supervisor whose login has no supervisor role');
select is(pg_temp.flg('k69', 0, 53) ->> 'code', 'not_allowed', '... and a login with no employee and no role');
select is(public.accessibility_address_flag(pg_temp.rid('k69'), 0, null, 'looks_fake', 'knows_area', null) ->> 'code', 'not_allowed', '... and no actor at all');
reset role;
select is((select c.status from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k69')) || '|' || pg_temp.addr(69), 'waiting|69 New St|Brgy One|Cebu City', '... none of the refusals wrote anything');
select ok(public._aac_check_scope(pg_temp.uid(41), pg_temp.eid(69)) = 'ok' and public._aac_has_checker(pg_temp.eid(69)) and public._aac_employee_can_check(pg_temp.eid(42), pg_temp.eid(69))
          and not public._aac_employee_can_check(pg_temp.eid(41), pg_temp.eid(41)), 'the scope verdict ok, has_checker and the employee-side half agree for an assigned peer (and never for the guard themself)');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000003' where id = pg_temp.eid(69);
select ok(not public._aac_has_checker(pg_temp.eid(69)) and public._aac_check_scope(pg_temp.uid(41), pg_temp.eid(69)) = 'not_in_scope', 'a detachment with no assigned supervisor has no checker');
update public.employees set detachment_id = null where id = pg_temp.eid(69);
select ok(not public._aac_has_checker(pg_temp.eid(69)), 'a guard without a detachment has no checker');

select pg_temp.gd(70);
select pg_temp.file(70, 'k70a', '70 First St');
set local role service_role;
select is(pg_temp.cfm('k70a', 0, 41) ->> 'code', 'ok', 'not_newest_refused: the first update is confirmed');
reset role;
select pg_temp.file(70, 'k70b', '70 Newer St');
set local role service_role;
select is(pg_temp.flg('k70a', 1, 41) ->> 'code', 'not_newest', '... but once the guard sent a newer one the older one cannot be reflagged');
select is(pg_temp.cfm('k70a', 1, 41) ->> 'code', 'wrong_status', '... and a superseded-or-decided check is not confirmable');
reset role;

-- unflag
select pg_temp.gd(71);
select pg_temp.file(71, 'k71', '71 New St');
set local role service_role;
select is(pg_temp.flg('k71', 0, 41) ->> 'code', 'ok', 'unflag_only_by_decider: flagged by one supervisor');
select is(pg_temp.unf(pg_temp.ocase(71), 1, 42) ->> 'code', 'not_decider', '... a peer cannot withdraw it');
select is(pg_temp.unf(pg_temp.ocase(71), 1, 41) ->> 'code', 'ok', '... the flagger can');
reset role;

select pg_temp.gd(72);
select pg_temp.file(72, 'k72', '72 New St');
set local role service_role;
select is(pg_temp.flg('k72', 0, 41) ->> 'code', 'ok', 'unflag_puts_sent_back: flagged (address restored)');
select is(pg_temp.unf(pg_temp.ocase(72), 1, 41, 'interviewed') ->> 'code', 'ok', '... withdrawn');
reset role;
select is(pg_temp.addr(72), '72 New St|Brgy One|Cebu City', '... the guard''s sent address is back');
select is((select k.status from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(72)) || '|'
          || (select c.status || '|' || c.how_checked || '|' || c.decision_version::text from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k72'))
          || '|' || (select f.street from public.accessibility_address_confirmed f where f.employee_id = pg_temp.eid(72)), 'withdrawn|confirmed|interviewed|2|72 New St', '... the case is withdrawn, the check confirmed with the new how, and that address is the confirmed one');
select is((select n.payload ->> 'outcome' from public.notifications n where n.recipient_id = pg_temp.uid(72) and n.kind = 'accessibility_address_flag_withdrawn'), 'withdrawn', '... and the guard got the withdrawn notice');

select pg_temp.gd(73);
select pg_temp.file(73, 'k73', '73 New St');
set local role service_role;
select is(pg_temp.flg('k73', 0, 41) ->> 'code', 'ok', 'unflag_leaves_changed_address: flagged (address restored)');
reset role;
update public.employees set street = '73 HR St' where id = pg_temp.eid(73);                       -- HR changed it meanwhile
set local role service_role;
select is(pg_temp.unf(pg_temp.ocase(73), 1, 41) ->> 'code', 'ok', '... withdrawn');
reset role;
select is(pg_temp.addr(73), '73 HR St|Brgy One|Cebu City', '... HR''s newer address is not overwritten');
select is((select count(*)::int from public.accessibility_address_confirmed where employee_id = pg_temp.eid(73)), 0, '... and nothing is confirmed (the address on file is not the one the guard sent)');

select pg_temp.gd(74);
select pg_temp.file(74, 'k74', '74 New St');
set local role service_role;
select is(pg_temp.flg('k74', 0, 41) ->> 'code', 'ok', 'stale_unflag_cannot_close_new_case: flag');
select is(pg_temp.unf(pg_temp.ocase(74), 1, 41) ->> 'code', 'ok', '... unflag');
select is(pg_temp.flg('k74', 2, 41) ->> 'code', 'ok', '... reflag (a second case)');
select is(pg_temp.unf((select k.id from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(74) and k.status = 'withdrawn'), 3, 41) ->> 'code', 'stale_case',
          '... an unflag with the FIRST case id is refused');
reset role;
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(74) and status = 'open'), 1, '... and the new case is still open');

-- geocode
select pg_temp.gd(75);
select pg_temp.file(75, 'k75', '75 New St');
update public.employees set latitude = 10.3, longitude = 123.9, geocode_precision = 'street', geocoded_at = now() where id = pg_temp.eid(75);
set local role service_role;
select is(pg_temp.flg('k75', 0, 41) ->> 'code', 'ok', 'geocode_cleared_on_restore_kept_on_noop: a real restore');
reset role;
select is((select e.latitude is null and e.longitude is null and e.geocode_precision is null and e.geocoded_at is null from public.employees e where e.id = pg_temp.eid(75)), true, '... clears the home pin');
select pg_temp.gd(76);
select pg_temp.file(76, 'k76', '76 Old St');
update public.employees set latitude = 10.3, longitude = 123.9, geocode_precision = 'street', geocoded_at = now() where id = pg_temp.eid(76);
set local role service_role;
select is(pg_temp.flg('k76', 0, 41) ->> 'code', 'ok', 'a no-change flag');
reset role;
select is((select e.latitude is not null and e.geocode_precision = 'street' from public.employees e where e.id = pg_temp.eid(76)), true, '... keeps the home pin');

-- audit, events, notices
select pg_temp.gd(77);
select pg_temp.file(77, 'k77', '77 New St');
set local role service_role;
select is(pg_temp.flg('k77', 0, 41, 'wrong_address', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'flag_writes_audit_row: flag');
reset role;
select is((select a.actor_id::text || '|' || a.actor_role || '|' || a.resource_type || '|' || (a.metadata ->> 'reason') || '|' || (a.metadata::text like '%NOTE-MARKER%')::text
             from public.audit_log a where a.action = 'accessibility.address_flag' and a.resource_id = pg_temp.rid('k77')::text),
          pg_temp.uid(41)::text || '|supervisor|accessibility_reports|wrong_address|false', '... one audit row naming the actor and the report, never the private note');

select pg_temp.gd(78);
update public.employees set linked_user_ids = array[pg_temp.uid(86), pg_temp.uid(87)] where id = pg_temp.eid(78);
select pg_temp.file(78, 'k78', '78 New St');
set local role service_role;
select is(pg_temp.flg('k78', 0, 41, 'looks_fake', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'flag_inserts_notice_per_account: flag a guard with a login and two linked logins');
reset role;
select is((select count(*)::int from public.notifications n where n.kind = 'accessibility_address_flagged' and n.recipient_id in (pg_temp.uid(78), pg_temp.uid(86), pg_temp.uid(87))), 3, '... one notice row per account');
select is((select n.payload ->> 'outcome' || '|' || (n.payload ->> 'reason') || '|' || (n.payload ->> 'submitted_on') || '|' || (select count(*) from jsonb_object_keys(n.payload))::text
             from public.notifications n where n.kind = 'accessibility_address_flagged' and n.recipient_id = pg_temp.uid(78)),
          'restored|looks_fake|' || to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD') || '|4', '... the payload is event_id, outcome, reason and the PHT submission date only');
select is((select count(*)::int from public.notifications n where n.recipient_id in (pg_temp.uid(78), pg_temp.uid(86), pg_temp.uid(87)) and (n.payload::text like '%NOTE-MARKER%' or n.payload::text like '%New St%' or n.payload::text like '%Cebu%')), 0,
          '... no address and no private note in any payload');

select pg_temp.gd(81);
select pg_temp.gd(88);                                                                                 -- another employee that holds login 88
update public.employees set linked_user_ids = array['f6a00000-0000-4000-8000-0000000000de'::uuid, pg_temp.uid(88)] where id = pg_temp.eid(81);
select pg_temp.file(81, 'k81', '81 New St');
set local role service_role;
select is(pg_temp.flg('k81', 0, 41) ->> 'code', 'ok', 'dead_or_shared_alias_skipped: a dead alias and an alias held by another employee do not block the flag');
reset role;
select is((select count(*)::int from public.notifications n where n.kind = 'accessibility_address_flagged' and n.recipient_id in (pg_temp.uid(81), pg_temp.uid(88))
             and (n.payload ->> 'event_id')::bigint = (select max(id) from public.accessibility_address_check_events where employee_id = pg_temp.eid(81))), 1, '... exactly one notice');
select is((select n.recipient_id from public.notifications n where n.kind = 'accessibility_address_flagged' and (n.payload ->> 'event_id')::bigint = (select max(id) from public.accessibility_address_check_events where employee_id = pg_temp.eid(81))),
          pg_temp.uid(81), '... to the primary login only');

select pg_temp.gd(82);
select pg_temp.file(82, 'k82', '82 New St');
update public.employees set user_id = null, linked_user_ids = '{}' where id = pg_temp.eid(82);
set local role service_role;
select is(pg_temp.flg('k82', 0, 41) ->> 'code', 'ok', 'zero_recipients_still_commits: a guard with no login still gets flagged');
reset role;
select is((select e.detail ->> 'notice_recipients' from public.accessibility_address_check_events e where e.employee_id = pg_temp.eid(82) and e.event = 'flagged') || '|'
          || (select count(*)::int from public.notifications n where (n.payload ->> 'event_id')::bigint = (select e.id from public.accessibility_address_check_events e where e.employee_id = pg_temp.eid(82) and e.event = 'flagged'))::text,
          '0|0', '... the event records notice_recipients 0 and no notice row exists');

select pg_temp.gd(83);
select pg_temp.file(83, 'k83', '83 New St');
set local role service_role;
select is(pg_temp.flg('k83', 0, 41) ->> 'code', 'ok', 'stale_flag_replay_refused: flag at version 0');
select is(pg_temp.unf(pg_temp.ocase(83), 1, 41) ->> 'code', 'ok', '... withdrawn');
select is(pg_temp.flg('k83', 0, 41) ->> 'code', 'stale_decision', '... a lost-and-replayed flag at version 0 is refused');
reset role;
select is(pg_temp.addr(83) || '|' || (select count(*) from public.accessibility_address_cases where employee_id = pg_temp.eid(83))::text || '|'
          || (select count(*) from public.accessibility_address_cases where employee_id = pg_temp.eid(83) and status = 'open')::text, '83 New St|Brgy One|Cebu City|1|0', '... the address and the cases are unchanged');
set local role service_role;
select is(pg_temp.flg('k83', 2, 41) ->> 'code', 'ok', 'deliberate_reflag_ok: a reflag with the current version works');
reset role;
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(83) and status = 'open'), 1, '... and opens a new case');

select pg_temp.gd(84);
select pg_temp.file(84, 'k84', '84 New St');
set local role service_role;
select is(pg_temp.flg('k84', 0, 41) ->> 'code', 'ok', 'service_role_decision_writes_all_rows: flag as service_role');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(84) and event = 'flagged')
          + (select count(*)::int from public.audit_log where action = 'accessibility.address_flag' and resource_id = pg_temp.rid('k84')::text)
          + (select count(*)::int from public.notifications where recipient_id = pg_temp.uid(84) and kind = 'accessibility_address_flagged'), 3, '... the event, the audit row and the guard notice were all written');
reset role;

select pg_temp.gd(85);
select pg_temp.file(85, 'k85', '85 New St');
insert into public.accessibility_address_cases (employee_id, check_id, restored_street, restored_city, flagged_street, flagged_city, restore_outcome, restored_never_checked, status)
  values (pg_temp.eid(85), pg_temp.rid('k85'), '85 Old St', 'Cebu City', '85 New St', 'Cebu City', 'disputed', true, 'open');
set local role service_role;
select is(pg_temp.cfm('k85', 0, 41) ->> 'code', 'case_open', 'an open case for the guard blocks a confirm (case_open)');
reset role;

-- who can execute
set local role anon;
select is(pg_temp.exec_denied3(), 10, 'anon_cannot_execute: anon is refused every Task 3 function (42501)');
reset role;
set local role authenticated;
select is(pg_temp.exec_denied3(), 10, 'authenticated_cannot_execute: a signed-in session is refused every Task 3 function (42501)');
reset role;
select is((select count(*)::int from pg_proc p where p.proname in ('accessibility_address_confirm', 'accessibility_address_flag', 'accessibility_address_unflag', '_aac_lock_for_decision')
             and p.proconfig @> array['lock_timeout=5s', 'search_path=""'] and not p.prosecdef), 4, 'proconfig: the three writers and the lock helper are INVOKER with lock_timeout 5s and search_path ""');
select ok(not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'accessibility\_address\_%'
                        and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')))
          and (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'accessibility\_address\_%' and has_function_privilege('service_role', p.oid, 'EXECUTE')) >= 3,
          'the accessibility_address_ functions are executable by service_role and by neither anon nor authenticated');

-- ===== Task 4: HR functions (any active admin) ===================================================================================
create function pg_temp.rul(p_case uuid, s int, p_ruling text, e_street text, e_brgy text, e_city text, t_street text default null, t_brgy text default null, t_city text default null) returns jsonb language sql as $f$
  select public.accessibility_address_rule(p_case, pg_temp.uid(s), p_ruling, e_street, e_brgy, e_city, t_street, t_brgy, t_city) $f$;
create function pg_temp.hrd(k text, ver int, s int, p_ruling text, e_street text, e_brgy text, e_city text, t_street text default null, t_brgy text default null, t_city text default null) returns jsonb language sql as $f$
  select public.accessibility_address_hr_decide(pg_temp.rid(k), ver, pg_temp.uid(s), p_ruling, e_street, e_brgy, e_city, t_street, t_brgy, t_city) $f$;
create function pg_temp.exec_denied4() returns int language plpgsql as $f$
declare n int := 0; stmt text; z constant text := '00000000-0000-4000-8000-000000000000';
begin
  foreach stmt in array array[
    format($q$select public.accessibility_address_rule(%L, %L, 'keep_old', 'a', 'b', 'c', null, null, null)$q$, z, z),
    format($q$select public.accessibility_address_hr_decide(%L, 0, %L, 'confirm', 'a', 'b', 'c', null, null, null)$q$, z, z),
    format($q$select public._aac_actor_is_admin(%L)$q$, z), format($q$select public._aac_typed_address('a', 'b', 'c')$q$),
    format($q$select public._aac_city_canon('c')$q$), format($q$select public._aac_audit(%L, 'admin', 'x', %L, '{}'::jsonb)$q$, z, z),
    format($q$select public._aac_notify_guard(array[%L]::uuid[], 'x', 1, 'x', 'x', now())$q$, z)] loop
    begin execute stmt; exception when insufficient_privilege then n := n + 1; when others then null; end;
  end loop;
  return n;
end $f$;

-- rule keep_old (also: an admin whose classification does not include Deployment is allowed; the guard AND the flagger are told)
select pg_temp.gd(90);
select pg_temp.file(90, 'k90', '90 New St');
set local role service_role;
select is(pg_temp.flg('k90', 0, 41, 'looks_fake', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'setup: guard 90 flagged by supervisor 41');
select is(pg_temp.rul(pg_temp.ocase(90), 51, 'keep_old', '90 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok',
          'rule_keep_old / rule_by_restricted_classification_admin_ok: an admin whose classification is not Deployment rules keep_old');
reset role;
select is(pg_temp.addr(90), '90 Old St|Brgy One|Cebu City', '... the old address stays');
select is((select k.status || '|' || k.ruling || '|' || k.ruled_by::text || '|' || k.ruled_street from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(90)),
          'ruled|keep_old|' || pg_temp.uid(51)::text || '|90 Old St', '... the case is ruled with the saved address');
select is((select c.status || '|' || c.decision_version::text from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k90')), 'hr_ruled|2', '... the check is hr_ruled with a new version');
select is((select f.source || '|' || f.street || '|' || f.confirmed_by::text from public.accessibility_address_confirmed f where f.employee_id = pg_temp.eid(90)), 'hr|90 Old St|' || pg_temp.uid(51)::text, '... HR''s address is the confirmed one');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(90) and event = 'ruled')
          + (select count(*)::int from public.audit_log a where a.action = 'accessibility.address_rule' and a.resource_id = pg_temp.rid('k90')::text and a.actor_role = 'admin'), 2, '... one ruled event and one audit row');
select is((select n.payload ->> 'outcome' || '|' || (n.payload ->> 'reason') from public.notifications n where n.recipient_id = pg_temp.uid(90) and n.kind = 'accessibility_address_ruled'),
          'keep_old|looks_fake', 'ruling_notifies_guard_and_flagger: the guard has the ruled notice');
select is((select s.title <> '' and s.body <> '' and s.detachment_id = 'f6d00000-0000-4000-8000-000000000001' from public.supervisor_notifications s
            where s.recipient_user_id = pg_temp.uid(41) and s.kind = 'accessibility_address_ruled_supervisor'), true, '... and the flagging supervisor has a written notice');
select is((select count(*)::int from public.notifications where payload::text like '%NOTE-MARKER%')
          + (select count(*)::int from public.supervisor_notifications where payload::text like '%NOTE-MARKER%' or body like '%NOTE-MARKER%')
          + (select count(*)::int from public.accessibility_address_check_events where detail::text like '%NOTE-MARKER%')
          + (select count(*)::int from public.audit_log where metadata::text like '%NOTE-MARKER%'), 0, '... and the private note is in no notice, event or audit row');
set local role service_role;
select is(pg_temp.rul((select k.id from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(90)), 51, 'keep_old', '90 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'wrong_status',
          'rule_refused_when_not_open: a ruled case cannot be ruled again');
select is(pg_temp.unf((select k.id from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(90)), 2, 41) ->> 'code', 'wrong_status',
          'unflag_refused_after_ruling: the flagger cannot withdraw a case HR already ruled');
reset role;

-- rule accept_flagged (a real change clears the home pin)
select pg_temp.gd(91);
select pg_temp.file(91, 'k91', '91 New St');
set local role service_role;
select is(pg_temp.flg('k91', 0, 41) ->> 'code', 'ok', 'setup: guard 91 flagged');
reset role;
update public.employees set latitude = 10.3, longitude = 123.9, geocode_precision = 'street', geocoded_at = now() where id = pg_temp.eid(91);
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(91), 51, 'accept_flagged', '91 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', 'rule_accept_flagged: HR accepts the guard''s address');
reset role;
select is(pg_temp.addr(91), '91 New St|Brgy One|Cebu City', '... the flagged address is on file');
select is((select e.latitude is null and e.geocoded_at is null from public.employees e where e.id = pg_temp.eid(91)), true, '... and the home pin was cleared');

-- rule typed
select pg_temp.gd(92);
select pg_temp.file(92, 'k92', '92 New St');
set local role service_role;
select is(pg_temp.flg('k92', 0, 41) ->> 'code', 'ok', 'setup: guard 92 flagged');
select is(pg_temp.rul(pg_temp.ocase(92), 51, 'typed', '92 Old St', 'Brgy One', 'Cebu City', '  92   Typed St ', 'Brgy Two', 'cebu') ->> 'code', 'ok',
          'rule_typed_canonical_city: HR types an address with the city spelled as an alias');
reset role;
select is(pg_temp.addr(92), '92 Typed St|Brgy Two|Cebu City', '... saved cleaned, with the canonical city label');
select is((select k.ruled_street || '|' || k.ruled_city || '|' || k.ruling from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(92)), '92 Typed St|Cebu City|typed', '... and the case holds what was saved');

-- refusals on one open case (guard 93)
select pg_temp.gd(93);
select pg_temp.file(93, 'k93', '93 New St');
set local role service_role;
select is(pg_temp.flg('k93', 0, 41) ->> 'code', 'ok', 'setup: guard 93 flagged');
select is(pg_temp.rul(pg_temp.ocase(93), 51, 'typed', '93 Old St', 'Brgy One', 'Cebu City', '93 Typed St', 'Brgy Two', 'Nowhere City') ->> 'code', 'bad_city',
          'rule_typed_bad_city_refused: a city that is not on the list is refused');
select is(pg_temp.rul(pg_temp.ocase(93), 51, 'typed', '93 Old St', 'Brgy One', 'Cebu City', '   ', 'Brgy Two', 'Cebu City') ->> 'code', 'bad_input', '... a typed address without a street is refused');
select is(pg_temp.rul(pg_temp.ocase(93), 51, 'address_correct', '93 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'bad_ruling', 'rule_disputed_matrix: address_correct is refused on a case that is not disputed');
select is(pg_temp.rul(pg_temp.ocase(93), 51, 'confirm', '93 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'bad_ruling', '... and so is a ruling that is not in the matrix at all');
select is(pg_temp.rul(pg_temp.ocase(93), 53, 'keep_old', '93 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'not_allowed', 'rule_refused_for_non_admin: a guard login is refused');
select is(pg_temp.rul(pg_temp.ocase(93), 41, 'keep_old', '93 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'not_allowed', '... a supervisor is refused (supervisors check, HR rules)');
select is(pg_temp.rul(pg_temp.ocase(93), 52, 'keep_old', '93 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'not_allowed', 'rule_refused_for_inactive_admin: an inactive admin is refused');
reset role;
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(93) and status = 'open') || '|' || pg_temp.addr(93), '1|93 Old St|Brgy One|Cebu City',
          '... none of the refusals changed the case or the address');

-- disputed matrix: keep_old / accept_flagged refused, address_correct allowed
select pg_temp.gd(94);
select pg_temp.file(94, 'k94', '94 Old St');
set local role service_role;
select is(pg_temp.flg('k94', 0, 41) ->> 'code', 'ok', 'setup: a no-change update flagged (disputed)');
select is(pg_temp.rul(pg_temp.ocase(94), 51, 'keep_old', '94 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'bad_ruling', 'rule_disputed_matrix: keep_old is refused on a disputed case');
select is(pg_temp.rul(pg_temp.ocase(94), 51, 'accept_flagged', '94 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'bad_ruling', '... and so is accept_flagged');
select is(pg_temp.rul(pg_temp.ocase(94), 51, 'address_correct', '94 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', '... address_correct is allowed');
reset role;
select is((select f.source || '|' || f.street from public.accessibility_address_confirmed f where f.employee_id = pg_temp.eid(94)) || '|' || pg_temp.addr(94), 'hr|94 Old St|94 Old St|Brgy One|Cebu City', '... the address on file is confirmed, unchanged');

-- stale expected address, field by field
select pg_temp.gd(96);
select pg_temp.file(96, 'k96', '96 New St');
set local role service_role;
select is(pg_temp.flg('k96', 0, 41) ->> 'code', 'ok', 'setup: guard 96 flagged');
select is(pg_temp.rul(pg_temp.ocase(96), 51, 'keep_old', '96 Other St', 'Brgy One', 'Cebu City') ->> 'code', 'stale', 'rule_refused_on_stale_address: a different street');
select is(pg_temp.rul(pg_temp.ocase(96), 51, 'keep_old', '96 Old St', 'Brgy Other', 'Cebu City') ->> 'code', 'stale', '... a different barangay');
select is(pg_temp.rul(pg_temp.ocase(96), 51, 'keep_old', '96 Old St', 'Brgy One', 'Mandaue City') ->> 'code', 'stale', '... a different city');
reset role;
update public.employees set street = 'a b', barangay = 'c' where id = pg_temp.eid(96);
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(96), 51, 'keep_old', 'a', 'b c', 'Cebu City') ->> 'code', 'stale', '... and the join ambiguity: expected (a, b c) against the saved (a b, c)');
reset role;
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(96) and status = 'open') || '|' || pg_temp.addr(96), '1|a b|c|Cebu City', '... nothing was written by the refusals');
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(96), 51, 'keep_old', 'a b', 'c', 'Cebu City') ->> 'code', 'ok', '... the exact current address is accepted');
reset role;
select is(pg_temp.addr(96), '96 Old St|Brgy One|Cebu City', '... keep_old then puts the restore target on file even though the address had changed since');

-- HR decides a check no supervisor handled; works while live_since is NULL
select pg_temp.gd(97);
select pg_temp.file(97, 'k97', '97 New St');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000003' where id = pg_temp.eid(97);        -- HR decides only what its list offers: detachment three has no supervisor
update public.accessibility_address_check_settings set live_since = null;
set local role service_role;
select is(pg_temp.hrd('k97', 7, 51, 'confirm', '97 New St', 'Brgy One', 'Cebu City') ->> 'code', 'stale_decision', 'hr_decide_confirm_on_waiting: a wrong version is refused');
select is(pg_temp.hrd('k97', 0, 53, 'confirm', '97 New St', 'Brgy One', 'Cebu City') ->> 'code', 'not_allowed', '... a non-admin is refused');
select is(pg_temp.hrd('k97', 0, 51, 'confirm', '97 Other St', 'Brgy One', 'Cebu City') ->> 'code', 'stale', '... a stale expected address is refused');
select is(pg_temp.hrd('k97', 0, 51, 'confirm', '97 New St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', '... HR confirms while live_since is NULL');
reset role;
update public.accessibility_address_check_settings set live_since = now() - interval '30 days';
select is((select c.status || '|' || c.how_checked || '|' || c.decided_by::text || '|' || c.decision_version::text from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k97')),
          'confirmed|hr|' || pg_temp.uid(51)::text || '|1', '... the check is confirmed with how = hr');
select is((select f.source || '|' || f.street from public.accessibility_address_confirmed f where f.employee_id = pg_temp.eid(97)), 'hr|97 New St', '... and the confirmed address has source hr');
select is((select count(*)::int from public.accessibility_address_check_events where employee_id = pg_temp.eid(97) and event = 'hr_confirmed'), 1, '... with an hr_confirmed event');

select pg_temp.gd(98);
select pg_temp.file(98, 'k98', '98 New St');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000003' where id = pg_temp.eid(98);
set local role service_role;
select is(pg_temp.hrd('k98', 0, 51, 'keep_old', '98 New St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', 'hr_decide_keep_old_creates_ruled_case: HR puts the previous address back');
reset role;
select is(pg_temp.addr(98), '98 Old St|Brgy One|Cebu City', '... the previous address is on file');
select is((select k.status || '|' || k.ruling || '|' || k.restore_outcome || '|' || k.ruled_street from public.accessibility_address_cases k where k.employee_id = pg_temp.eid(98)), 'ruled|keep_old|restored|98 Old St', '... an already-ruled case records it');
select is((select c.status from public.accessibility_address_checks c where c.report_id = pg_temp.rid('k98')) || '|'
          || (select count(*)::int from public.notifications n where n.recipient_id = pg_temp.uid(98) and n.kind = 'accessibility_address_ruled')::text, 'hr_ruled|1', '... the check is hr_ruled and the guard has the ruled notice');
select pg_temp.gd(99);
select pg_temp.file(99, 'k99', '99 New St');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000003' where id = pg_temp.eid(99);
set local role service_role;
select is(pg_temp.hrd('k99', 0, 51, 'typed', '99 New St', 'Brgy One', 'Cebu City', '99 Typed St', null, 'mandaue city') ->> 'code', 'ok', 'hr_decide typed: HR types an address');
reset role;
select is(pg_temp.addr(99), '99 Typed St||Mandaue City', '... saved with the canonical city');

-- a blank restore target cannot be kept
insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, contact_number, civil_status, user_id, mode_of_transportation, travel_time_to_detachment, travel_time_home, detachment_id)
  values (pg_temp.eid(100), 'guard', 'reserve', 'Test', 'Guard100', 'F6A-100', date '2024-01-01', '09000000001', 'single', pg_temp.uid(100), 'walk', '10 mins', '10 mins', 'f6d00000-0000-4000-8000-000000000003');
select pg_temp.file(100, 'k100', '100 New St');
set local role service_role;
select is(pg_temp.hrd('k100', 0, 51, 'keep_old', '100 New St', 'Brgy One', 'Cebu City') ->> 'code', 'bad_ruling', 'rule_keep_old_refused_when_target_blank: HR cannot "keep" a blank previous address');
select is(pg_temp.hrd('k100', 0, 51, 'typed', '100 New St', 'Brgy One', 'Cebu City', '100 Typed St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', '... but can type one');
reset role;

-- the flagger's account is gone: the ruling still commits
select pg_temp.gd(101);
select pg_temp.file(101, 'k101', '101 New St');
set local role service_role;
select is(pg_temp.flg('k101', 0, 54) ->> 'code', 'ok', 'setup: guard 101 flagged by supervisor 54');
reset role;
delete from auth.users where id = pg_temp.uid(54);
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(101), 51, 'keep_old', '101 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', 'rule_ok_when_flagger_account_gone: the ruling commits');
reset role;
select is((select e.detail ->> 'flagger_notified' from public.accessibility_address_check_events e where e.employee_id = pg_temp.eid(101) and e.event = 'ruled') || '|'
          || (select count(*)::int from public.supervisor_notifications where recipient_user_id = pg_temp.uid(54))::text, 'false|0', '... the event records that no supervisor notice was written, and none exists');

-- R1-B5: the report records the address the check carries. The guard's form read street A, another filing saved B before this one locked the row, and the form lists
-- no street change: the report must say B (the locked row), as the check does, not the stale A it posted
select pg_temp.mk(58, 'B St', 'Brgy One', 'Cebu City');
set local role authenticated;
select pg_temp.as_guard(58);
select pg_temp.sub(58, 'k58', 'A St', 'Brgy One', 'Cebu City', '{}'::text[]);
reset role;
select is((select r.address_line_1 || '|' || c.sent_street from public.accessibility_reports r join public.accessibility_address_checks c on c.report_id = r.id where r.id = pg_temp.rid('k58')),
          'B St|B St', 'report_records_locked_address: an unlisted address key records the locked row''s value, the same address the check carries');

-- R1-B4: the flagger's ruled notice names the guard's detachment only while the flagger can still check the guard (the guard may have been transferred since the flag)
select pg_temp.gd(57);
select pg_temp.file(57, 'k57', '57 New St');
set local role service_role;
select is(pg_temp.flg('k57', 0, 41) ->> 'code', 'ok', 'setup: guard 57 flagged by supervisor 41');
reset role;
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000002' where id = pg_temp.eid(57);       -- transferred to detachment two, which 41 does not supervise
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(57), 51, 'keep_old', '57 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', 'setup: HR rules after the transfer');
reset role;
select is((select s.detachment_id is null from public.supervisor_notifications s where s.recipient_user_id = pg_temp.uid(41) and s.kind = 'accessibility_address_ruled_supervisor'
            and (s.payload ->> 'event_id')::bigint = (select e.id from public.accessibility_address_check_events e where e.employee_id = pg_temp.eid(57) and e.event = 'ruled')), true,
          'ruled_notice_omits_detachment_after_transfer: the flagger no longer sees the guard''s new detachment (the original flag above still carries its detachment)');

-- R1-F3: an admin never rules on a guard whose login the admin holds (the supervisor path refuses own_update too); any other admin still can
select pg_temp.file(44, 'k44', '44 New St');
set local role service_role;
select is(pg_temp.flg('k44', 0, 42) ->> 'code', 'ok', 'setup: guard 44 (an admin account that is also a guard) flagged by supervisor 42');
select is(pg_temp.rul(pg_temp.ocase(44), 44, 'accept_flagged', '44 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'own_update', 'rule_refused_on_own_address: an admin cannot rule on their own flagged address');
reset role;
select is((select count(*)::int from public.accessibility_address_cases where employee_id = pg_temp.eid(44) and status = 'open') || '|' || pg_temp.addr(44), '1|44 Old St|Brgy One|Cebu City', '... nothing was written');
set local role service_role;
select is(pg_temp.rul(pg_temp.ocase(44), 51, 'keep_old', '44 Old St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', '... another admin rules it');
reset role;
select pg_temp.file(44, 'k44b', '44 Newer St');
set local role service_role;
select is(pg_temp.hrd('k44b', 0, 44, 'confirm', '44 Newer St', 'Brgy One', 'Cebu City') ->> 'code', 'own_update', 'hr_decide_refused_on_own_address: the same refusal on the direct decision');
reset role;

-- who can execute
set local role anon;
select is(pg_temp.exec_denied4(), 7, 'anon_cannot_execute (Task 4): anon is refused rule, hr_decide and the helpers (42501)');
reset role;
set local role authenticated;
select is(pg_temp.exec_denied4(), 7, 'authenticated_cannot_execute (Task 4): a signed-in session is refused them too (42501)');
reset role;
select is((select count(*)::int from pg_proc p where p.proname in ('accessibility_address_rule', 'accessibility_address_hr_decide')
             and p.proconfig @> array['lock_timeout=5s', 'search_path=""'] and not p.prosecdef), 2, 'proconfig: rule and hr_decide are INVOKER with lock_timeout 5s and search_path ""');

-- ===== Task 5: list functions (address + scope in one statement) =================================================================
-- Detachment four has its own supervisors (110, 111), so the row sets below are exact whatever Part 2 left behind.
insert into public.detachments (id, name, area, city, address_1, address_2) values
  ('f6d00000-0000-4000-8000-000000000004', 'F6 Detachment Four', 'Visayas', 'Cebu City', '7 Detachment Rd', 'Brgy Det');
update public.profiles set roles = array['supervisor'] where id in (pg_temp.uid(110), pg_temp.uid(111));
create function pg_temp.gd4(n int) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, n::text || ' Old St', 'Brgy One', 'Cebu City');
  update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000004' where id = pg_temp.eid(n);
end $f$;
select pg_temp.gd4(110); select pg_temp.gd4(111);
update public.employees set employee_type = 'supervisor' where id in (pg_temp.eid(110), pg_temp.eid(111));
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('f6d00000-0000-4000-8000-000000000004', pg_temp.eid(110)), ('f6d00000-0000-4000-8000-000000000004', pg_temp.eid(111));
-- shared-address neighbours of guard 118: two active, one dismissed, one with another barangay (only the first two count)
select pg_temp.mk(127, '118 new st ', 'brgy one', 'CEBU CITY');
select pg_temp.mk(128, '118 New St', 'Brgy One', 'Cebu');
select pg_temp.mk(129, '118 New St', 'Brgy One', 'Cebu City');
update public.employees set status = 'dismissed' where id = pg_temp.eid(129);
select pg_temp.mk(130, '118 New St', 'Brgy Two', 'Cebu City');
-- who denies: a statement a session role must be refused (42501), counted
create function pg_temp.exec_denied5() returns int language plpgsql as $f$
declare n int := 0; stmt text; z constant text := '00000000-0000-4000-8000-000000000000';
begin
  foreach stmt in array array[
    format($q$select * from public.accessibility_address_supervisor_list(%L, 'waiting', null, null, null, 0)$q$, z),
    format($q$select * from public.accessibility_address_hr_list(%L, 'cases')$q$, z),
    $q$select * from public.accessibility_address_check_labels(array[]::uuid[])$q$,
    format($q$select * from public._aac_waiting_ids(%L, %L, false)$q$, z, z), format($q$select public._aac_name(%L, %L)$q$, z, z),
    format($q$select public._aac_shared_count(%L, 'a', 'b', 'c')$q$, z), format($q$select * from public._aac_clearance(%L, 'a', 'b', 'c')$q$, z)] loop
    begin execute stmt; exception when insufficient_privilege then n := n + 1; when others then null; end;
  end loop;
  return n;
end $f$;

-- the six-argument list function has no defaults (the live three-argument call must never become ambiguous), so the older assertions below call it through this
-- wrapper: no narrowing, no paging. The new ones further down call public.accessibility_address_supervisor_list directly.
create temp table t_slshape as select * from public.accessibility_address_supervisor_list(null::uuid, 'count', null::uuid, null::uuid[], null::integer, 0) with no data;
create function pg_temp.sup_list(p_actor uuid, p_view text, p_preview uuid default null, p_dets uuid[] default null, p_limit integer default null, p_offset integer default 0)
returns setof t_slshape language sql stable as $f$
  select * from public.accessibility_address_supervisor_list(p_actor, p_view, p_preview, p_dets, p_limit, p_offset) $f$;

-- the waiting list: four guards of detachment four are waiting (one is the supervisor 111's own update)
select pg_temp.gd4(112); select pg_temp.gd4(113); select pg_temp.gd4(118);
select pg_temp.file(112, 'k112', '112 New St');
select pg_temp.file(113, 'k113', '113 New St');
select pg_temp.file(118, 'k118', '118 New St');
select pg_temp.file(111, 'k111', '111 New St');
set local role service_role;
select is((select concat_ws('|', l.code, l.guard_code, l.sent_street, l.before_street, l.current_street, l.restore_street, l.check_status, l.decision_version, l.in_scope,
                            l.can_act, l.case_open, l.is_overdue, l.restore_never_checked, l.detachment_name, l.detachment_address_1, l.detachment_city, l.shared_count)
             from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k112')),
          'ok|F6A-112|112 New St|112 Old St|112 New St|112 Old St|waiting|0|t|t|f|f|t|F6 Detachment Four|7 Detachment Rd|Cebu City|0',
          'list_waiting_rows_carry_address_and_scope: a waiting row has the sent, previous and current address, the restore target, scope, version and the warnings inputs');
select is((select l.shared_count from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k118')), 2,
          'shared_count_counts_other_active_employees: two neighbours with the same cleaned street, barangay and city (case, spaces, alias); the dismissed one and the other barangay do not count');
select is((select concat_ws('|', (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k111')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(111), 'waiting') l where l.report_id = pg_temp.rid('k111')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(111), 'waiting') l where l.report_id = pg_temp.rid('k112')))),
          '1|0|1', 'list_excludes_own_update_includes_peer_supervisor: 111 does not see their own update, their peer 110 does, and 111 sees the guards');
select is((select concat_ws('/', c.waiting_count, (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.code = 'ok'))
             from pg_temp.sup_list(pg_temp.uid(110), 'count') c), '4/4', 'count_equals_waiting_rows: the Home count is the number of waiting rows');
select is((select c.code || '|' || c.live_since::date::text from pg_temp.sup_list(pg_temp.uid(110), 'count') c), 'ok|' || (now() - interval '30 days')::date::text,
          '... and its one row carries live_since');
reset role;

-- a transfer after the list loaded: the old detachment's supervisor no longer gets the row (or the count), the new one does
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000002' where id = pg_temp.eid(113);
set local role service_role;
select is((select concat_ws('|', (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k113')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(46), 'waiting') l where l.report_id = pg_temp.rid('k113')),
                                 (select c.waiting_count from pg_temp.sup_list(pg_temp.uid(110), 'count') c))),
          '0|1|3', 'list_omits_transferred_guard: after the transfer 110 neither lists the guard nor counts it, the new detachment''s supervisor 46 lists it');
reset role;
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000004' where id = pg_temp.eid(113);

-- the recent view: decided by this checker, an open case at any age or decided within 15 days; address only while still in scope
select pg_temp.gd4(114); select pg_temp.gd4(115); select pg_temp.gd4(116); select pg_temp.gd4(117); select pg_temp.gd4(119);
select pg_temp.file(114, 'k114', '114 New St');
select pg_temp.file(115, 'k115', '115 New St');
select pg_temp.file(116, 'k116', '116 New St');
select pg_temp.file(117, 'k117', '117 New St');
select pg_temp.file(119, 'k119', '119 New St');
set local role service_role;
select is(pg_temp.cfm('k114', 0, 110) ->> 'code', 'ok', 'setup: 110 confirmed k114');
select is(pg_temp.flg('k115', 0, 110, 'looks_fake', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'setup: 110 flagged k115 with a private note');
select is(pg_temp.cfm('k116', 0, 110) ->> 'code', 'ok', 'setup: 110 confirmed k116');
select is(pg_temp.cfm('k117', 0, 110) ->> 'code', 'ok', 'setup: 110 confirmed k117');
select is(pg_temp.cfm('k119', 0, 111) ->> 'code', 'ok', 'setup: 111 confirmed k119');
select is((select concat_ws('|', l.check_status, l.in_scope, l.can_act, l.sent_street, l.current_street, l.detachment_name)
             from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k114')),
          'confirmed|t|t|114 New St|114 New St|F6 Detachment Four', 'recent_lists_own_decision_with_address: the decision shows the address while the guard is in scope');
reset role;
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000002' where id = pg_temp.eid(114);       -- k114's guard is transferred
update public.accessibility_address_checks set decided_at = now() - interval '40 days' where report_id = pg_temp.rid('k115');   -- open case, decided long ago
update public.accessibility_address_checks set decided_at = now() - interval '16 days' where report_id = pg_temp.rid('k116');   -- just outside the window
update public.accessibility_address_checks set decided_at = now() - interval '14 days' where report_id = pg_temp.rid('k117');   -- just inside it
set local role service_role;
select is((select concat_ws('|', l.in_scope, l.can_act, coalesce(l.sent_street, '~'), coalesce(l.before_street, '~'), coalesce(l.current_street, '~'), coalesce(l.restore_street, '~'),
                            coalesce(l.detachment_name, '~'), coalesce(l.shared_count::text, '~'), l.check_status, l.guard_code)
             from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k114')),
          'f|f|~|~|~|~|~|~|confirmed|F6A-114',
          'recent_view_hides_address_after_transfer: once the guard moved to another detachment the row stays (the decision is history) but no address, detachment or action is returned');
select is((select concat_ws('|', l.case_status, l.check_status, l.can_act, l.sent_street, l.case_open) from pg_temp.sup_list(pg_temp.uid(110), 'recent') l
            where l.report_id = pg_temp.rid('k115')), 'open|flagged|t|115 New St|t',
          'recent_keeps_open_case_older_than_15_days: a flag decided 40 days ago is still listed (with the case and the action to withdraw it) while HR has not ruled');
select is((select concat_ws('|', l.check_status, l.in_scope, l.can_act) from pg_temp.sup_list(pg_temp.uid(41), 'recent') l where l.report_id = pg_temp.rid('k90')),
          'hr_ruled|t|f', 'recent_can_act_false_after_hr_ruling: a flag HR already ruled on is still listed, but neither flag nor withdraw accepts it, so can_act is false');
select is((select concat_ws('|', (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k116')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k117')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k119')),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(111), 'recent') l where l.report_id = pg_temp.rid('k119')))),
          '0|1|0|1', 'recent_window_and_decider: 16 days old and closed = gone, 14 days = listed; a peer''s decision is only in the peer''s list');
reset role;

-- the admin preview: the previewed supervisor's EMPLOYEE id, read-only
set local role service_role;
select is((select array_agg(p.report_id order by p.report_id) from pg_temp.sup_list(pg_temp.uid(51), 'waiting', pg_temp.eid(110)) p),
          (select array_agg(s.report_id order by s.report_id) from pg_temp.sup_list(pg_temp.uid(110), 'waiting') s),
          'admin_preview_uses_employee_id: the admin previewing supervisor 110 by their EMPLOYEE id sees exactly the rows 110 sees');
select is((select count(*)::int from pg_temp.sup_list(pg_temp.uid(51), 'waiting', pg_temp.uid(110))), 0,
          '... a LOGIN id (not an employee id) matches nobody: no rows');
select is((select concat_ws('|', count(*), bool_and(not p.can_act), bool_and(p.in_scope)) from pg_temp.sup_list(pg_temp.uid(51), 'waiting', pg_temp.eid(110)) p),
          '4|t|t', 'admin_preview_rows_cannot_act: previewed rows carry the address but can_act is false on every one');
select is((select concat_ws('|', (select p.waiting_count from pg_temp.sup_list(pg_temp.uid(51), 'count', pg_temp.eid(110)) p),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(51), 'recent', pg_temp.eid(110)) p where p.code = 'ok'),
                                 (select count(*) from pg_temp.sup_list(pg_temp.uid(110), 'recent') p where p.code = 'ok'))), '4|3|3',
          '... the previewed count and recent view match the supervisor''s own');
select is((select p.code from pg_temp.sup_list(pg_temp.uid(51), 'waiting') p), 'not_allowed', 'an admin without a previewed employee gets nothing (not_allowed)');
select is((select p.code from pg_temp.sup_list(pg_temp.uid(44), 'waiting') p), 'not_allowed', '... also an admin who is a supervisor too (a previewer, never a checker)');
select is((select concat_ws('|', (select p.code from pg_temp.sup_list(pg_temp.uid(21), 'waiting') p),
                                 (select p.code from pg_temp.sup_list(pg_temp.uid(43), 'waiting') p),
                                 (select p.code from pg_temp.sup_list(pg_temp.uid(110), 'nonsense') p),
                                 (select p.sent_street is null from pg_temp.sup_list(pg_temp.uid(21), 'waiting') p))),
          'not_allowed|not_allowed|bad_view|t', 'supervisor_list_refused_for_non_supervisor: a guard and an inactive supervisor get one not_allowed row with no address; a bad view is refused');
select is((select count(*)::int from pg_temp.sup_list(pg_temp.uid(42), 'waiting') p where p.report_id = pg_temp.rid('k112')), 0,
          'list_excludes_other_detachment: a supervisor of detachment one (42) is not a checker of detachment four''s guard and gets no row');
reset role;
-- live_since NULL: nothing leaves, whatever the view
update public.accessibility_address_check_settings set live_since = null;
set local role service_role;
select is((select concat_ws('|', count(*), min(p.code), bool_and(p.sent_street is null and p.report_id is null)) from pg_temp.sup_list(pg_temp.uid(110), 'waiting') p),
          '1|not_live|t', 'list_not_live_returns_no_address: before go-live every view is one not_live row');
select is((select c.code || '|' || coalesce(c.waiting_count::text, 'null') from pg_temp.sup_list(pg_temp.uid(110), 'count') c), 'not_live|null', '... also the Home count');
reset role;
update public.accessibility_address_check_settings set live_since = now() - interval '30 days';

-- ---- the clearance result (the F5 approver check, display only) -------------------------------------------------------------
-- one approver check for guard n: kind 'matches' (fingerprint of the guard's current address, or of another street when p_fp_street is given) or 'corrected'
-- (the approver's transcription p_new_street; p_to_street = what HR saved when it applied the correction); p_published / p_owned switch the two ownership legs off
create function pg_temp.appr(n int, kind text, p_new_street text default null, p_fp_street text default null, p_published boolean default true,
                             p_owned boolean default true, p_to_street text default null) returns void language plpgsql as $f$
declare
  sid uuid := ('f6b00000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
  aid uuid := ('f6b90000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by, decided_by, decided_at)
    select sid, pg_temp.eid(n), d.id, 'approved', date '2031-01-01', 'renewals/pgtap-f6-' || n, pg_temp.uid(21),
           case when p_owned then pg_temp.uid(21) else pg_temp.uid(22) end, now()
      from public.document_types d where d.key = 'nbi_clearance';
  if kind = 'matches' then
    insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id, address_fingerprint)
      select sid, 'matches', 'claim', pg_temp.uid(21), now(), case when p_published then now() end, false, aid,
             encode(sha256(convert_to(jsonb_build_array(sid, aid, public._aac_clean(coalesce(p_fp_street, e.street)), public._aac_clean(e.barangay),
                                                        public._aac_clean(e.city), public._aac_clean(e.province))::text, 'UTF8')), 'hex')
        from public.employees e where e.id = pg_temp.eid(n);
  else
    insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id,
                                                        new_street, new_barangay, new_city, address_decision, address_decided_by, address_decided_at, address_decision_op, to_street)
      select sid, 'corrected', 'claim', pg_temp.uid(21), now(), case when p_published then now() end, false, aid, p_new_street, 'Brgy One', 'Cebu City',
             case when p_to_street is not null then 'applied' end, case when p_to_street is not null then pg_temp.uid(21) end,
             case when p_to_street is not null then now() end, case when p_to_street is not null then gen_random_uuid() end, p_to_street
        from public.employees e where e.id = pg_temp.eid(n);
  end if;
end $f$;
select pg_temp.gd4(120); select pg_temp.gd4(121); select pg_temp.gd4(122); select pg_temp.gd4(123); select pg_temp.gd4(124); select pg_temp.gd4(125); select pg_temp.gd4(126);
select pg_temp.file(120, 'k120', '120 New St');
select pg_temp.file(121, 'k121', '121 New St');
select pg_temp.file(122, 'k122', '122 New St');
select pg_temp.file(123, 'k123', '123 New St');
select pg_temp.file(124, 'k124', '124 New St');
select pg_temp.file(125, 'k125', '125 New St');
select pg_temp.file(126, 'k126', '126 New St');
select pg_temp.appr(120, 'matches');
select pg_temp.appr(121, 'matches', p_fp_street => '121 Old St');
select pg_temp.appr(122, 'corrected', p_new_street => 'Somewhere Else St');
select pg_temp.appr(123, 'corrected', p_new_street => '123 new st');
select pg_temp.appr(124, 'corrected', p_new_street => 'Scan St', p_to_street => '124 New St');
select pg_temp.appr(125, 'corrected', p_new_street => '125 New St', p_published => false);
select pg_temp.appr(126, 'corrected', p_new_street => '126 New St', p_owned => false);
set local role service_role;
select is((select l.clearance_kind || '|' || l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k120')), 'matches|match',
          'clearance_published_match: an owned "matches" check whose fingerprint equals the sent address reads match');
select is((select l.clearance_kind || '|' || l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k121')), 'matches|unknown',
          '... a "matches" check made for another address reads unknown (never match, never differs: no address was stored)');
select is((select l.clearance_kind || '|' || l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k122')), 'corrected|differs',
          'clearance_correction_differs: the approver typed another street than the guard sent');
select is((select l.clearance_kind || '|' || l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k123')), 'corrected|match',
          '... and the same street (case ignored) reads match');
select is((select l.clearance_kind || '|' || l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k124')), 'corrected|differs',
          'clearance_uses_scan_not_hr_saved: HR saved the guard''s sent street (to_*) but the approver''s scan said another street (new_*): differs');
select is((select concat_ws('|', coalesce((select l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k125')), 'none'),
                                 coalesce((select l.clearance from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l where l.report_id = pg_temp.rid('k126')), 'none'))),
          'none|none', 'clearance_unpublished_ignored / clearance_lost_ownership_ignored: a private (unpublished) check and a check that is no longer its submission''s approval give no clearance line');
reset role;

-- ---- HR's lists ------------------------------------------------------------------------------------------------------------
select pg_temp.gd4(107);
select pg_temp.file(107, 'k107', '107 New St');
select pg_temp.appr(107, 'corrected', p_new_street => 'Scan St');
set local role service_role;
select is(pg_temp.flg('k107', 0, 110, 'looks_fake', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'setup: 110 flagged guard 107 with a private note');
select is((select concat_ws('|', h.code, h.guard_code, h.flag_note, h.flag_reason, h.how_checked, h.restore_outcome, h.restore_never_checked, h.sent_street, h.current_street,
                            h.restore_street, h.before_street, h.check_status, h.decision_version, h.flagged_by_name, h.clearance_kind, h.clearance, h.shared_count, h.why is null)
             from public.accessibility_address_hr_list(pg_temp.uid(51), 'cases') h where h.report_id = pg_temp.rid('k107')),
          'ok|F6A-107|NOTE-MARKER-F6|looks_fake|knows_area|restored|t|107 New St|107 Old St|107 Old St|107 Old St|flagged|1|Guard110, Test|corrected|differs|0|t',
          'hr_cases_list_projects_case_note_and_clearance: HR (an admin whose classification is not Deployment) sees the case with the private note, the flagged / restore / current address and the clearance line');
select is((select concat_ws('|', (select h.code from public.accessibility_address_hr_list(pg_temp.uid(21), 'cases') h), (select h.code from public.accessibility_address_hr_list(pg_temp.uid(41), 'needs_hr') h),
                                 (select h.code from public.accessibility_address_hr_list(pg_temp.uid(52), 'cases') h), (select h.code from public.accessibility_address_hr_list(pg_temp.uid(51), 'x') h),
                                 (select h.flag_note is null and h.sent_street is null from public.accessibility_address_hr_list(pg_temp.uid(21), 'cases') h))),
          'not_allowed|not_allowed|not_allowed|bad_view|t', 'hr_list_refused_for_non_admin: a guard, a supervisor and an inactive admin get one not_allowed row without data; a bad view is refused');
reset role;

-- needs_hr: no checker / no detachment / overdue are routed to HR; a fresh update with a checker and an open case are not
select pg_temp.mk(102, '102 Old St', 'Brgy One', 'Cebu City');
update public.employees set detachment_id = 'f6d00000-0000-4000-8000-000000000003' where id = pg_temp.eid(102);        -- detachment three has no supervisor
select pg_temp.mk(103, '103 Old St', 'Brgy One', 'Cebu City');                                                      -- no detachment at all
select pg_temp.gd4(104); select pg_temp.gd4(105);
select pg_temp.file(102, 'k102', '102 New St');
select pg_temp.file(103, 'k103', '103 New St');
select pg_temp.file(104, 'k104', '104 New St');
select pg_temp.file(105, 'k105', '105 New St');
update public.accessibility_address_checks set submitted_at = now() - interval '8 days' where report_id = pg_temp.rid('k104');
update public.accessibility_address_checks set submitted_at = now() - interval '6 days' where report_id = pg_temp.rid('k105');
set local role service_role;
select is((select string_agg(coalesce((select h.why from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr') h where h.report_id = pg_temp.rid(k)), 'absent'), '|' order by o)
             from unnest(array['k102', 'k103', 'k104', 'k105', 'k112', 'k115']) with ordinality as t(k, o)),
          'no_checker|no_detachment|overdue|absent|absent|absent',
          'needs_hr_routes_no_checker_and_overdue: no supervisor / no detachment / older than 7 days go to HR; 6 days with a checker, a fresh update and a flagged one (open case) do not');
select is((select concat_ws('|', l104.is_overdue, l105.is_overdue)
             from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l104, pg_temp.sup_list(pg_temp.uid(110), 'waiting') l105
            where l104.report_id = pg_temp.rid('k104') and l105.report_id = pg_temp.rid('k105')), 't|f',
          'the supervisor list flags the same 7-day rule (8 days old = overdue, 6 days = not)');
reset role;
update public.accessibility_address_check_settings set live_since = null;
set local role service_role;
select is((select string_agg(coalesce((select h.why from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr') h where h.report_id = pg_temp.rid(k)), 'absent'), '|' order by o)
             from unnest(array['k102', 'k104']) with ordinality as t(k, o)), 'no_checker|absent',
          'needs_hr_works_while_not_live: HR''s side is live before go-live: no_checker still routes, nothing is overdue without a go-live date');
reset role;
update public.accessibility_address_check_settings set live_since = now() - interval '30 days';

-- ---- labels for the Submissions column ----------------------------------------------------------------------------------------
insert into public.accessibility_reports (id, employee_id, submitted_by, had_changes) values ('f6c00000-0000-4000-8000-0000000000a0', pg_temp.eid(112), pg_temp.uid(112), false);   -- no check row
set local role service_role;
select is((select concat_ws('|', b.status, b.decided_by_name, b.how_checked, coalesce(b.case_status, '-'), b.is_overdue) from public.accessibility_address_check_labels(array[pg_temp.rid('k114')]) b),
          'confirmed|Guard110, Test|knows_area|-|f', 'check_labels_status_decider_and_how: a confirmed check shows who confirmed it and how');
select is((select concat_ws('|', b.status, b.decided_by_name, b.how_checked, coalesce(b.case_status, '-'), b.is_overdue) from public.accessibility_address_check_labels(array[pg_temp.rid('k115')]) b),
          'flagged|Guard110, Test|knows_area|open|f', '... a flagged one shows its open case');
select is((select concat_ws('|', b.status, coalesce(b.decided_by_name, '-'), coalesce(b.how_checked, '-'), coalesce(b.case_status, '-'), b.is_overdue) from public.accessibility_address_check_labels(array[pg_temp.rid('k104')]) b),
          'waiting|-|-|-|t', '... a waiting one past 7 days is overdue');
select is((select count(*)::int from public.accessibility_address_check_labels(array[pg_temp.rid('k114'), pg_temp.rid('k115'), 'f6c00000-0000-4000-8000-0000000000a0'::uuid]))
          + (select count(*)::int from public.accessibility_address_check_labels(null)) + (select count(*)::int from public.accessibility_address_check_labels(array[]::uuid[])), 2,
          'check_labels_skip_unchecked_and_empty: a report without a check row gets no label (shown as "-"); a NULL or empty list returns nothing');
select is((select count(*)::int from public.accessibility_address_check_labels(array[pg_temp.rid('k114'), pg_temp.rid('k115'), pg_temp.rid('k107')]) b
            where to_jsonb(b)::text ~* '(New|Old) St|NOTE-MARKER'), 0, 'check_labels_have_no_address_or_note: no row carries an address or the private note');
reset role;

-- ---- what a supervisor or a guard can read never holds the private note ----------------------------------------------------------
set local role service_role;
select is((select count(*)::int from (
             select to_jsonb(l)::text t from pg_temp.sup_list(pg_temp.uid(110), 'recent') l
             union all select to_jsonb(l)::text from pg_temp.sup_list(pg_temp.uid(110), 'waiting') l
             union all select to_jsonb(l)::text from pg_temp.sup_list(pg_temp.uid(110), 'count') l
             union all select to_jsonb(l)::text from pg_temp.sup_list(pg_temp.uid(111), 'recent') l
             union all select to_jsonb(l)::text from pg_temp.sup_list(pg_temp.uid(51), 'recent', pg_temp.eid(110)) l
             union all select to_jsonb(b)::text from public.accessibility_address_check_labels(array(select c.report_id from public.accessibility_address_checks c)) b
             union all select n.payload::text from public.notifications n
             union all select to_jsonb(s)::text from public.supervisor_notifications s) x
            where x.t like '%NOTE-MARKER-F6%'), 0,
          'guard_facing_outputs_have_no_note: the supervisor lists (the flagger''s own flagged row included), the labels and every notice row never contain the private note');
select is((select count(*)::int from pg_temp.sup_list(pg_temp.uid(110), 'recent') l where l.report_id = pg_temp.rid('k107')), 1,
          '... (the flagged row is really in the flagger''s list, so the check above looked at it)');
reset role;

-- ---- HR decides only what its list offers (R1-B1) and the HR list pages in SQL (R1-B7) --------------------------------------------
set local role service_role;
select is(pg_temp.hrd('k105', 0, 51, 'confirm', '105 New St', 'Brgy One', 'Cebu City') ->> 'code', 'not_needs_hr',
          'hr_decide_refused_when_a_checker_exists: a 6-day-old update whose guard has an eligible supervisor is not on HR''s list, so HR cannot decide it by id');
select is(pg_temp.hrd('k104', 0, 51, 'confirm', '104 New St', 'Brgy One', 'Cebu City') ->> 'code', 'ok', '... while an overdue one (8 days) is decided');
select is((select concat_ws('|', (select count(*) from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr', 1, 0)),
                                 (select min(h.total_count) = (select count(*) from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr')) from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr', 1, 0) h),
                                 (select array_agg(h.report_id order by h.submitted_at, h.seq) from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr', 2, 1) h)
                                   is not distinct from (select array_agg(x.report_id order by x.submitted_at, x.seq)
                                                           from (select * from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr') o order by o.submitted_at, o.seq offset 1 limit 2) x),
                                 (select count(*) from public.accessibility_address_hr_list(pg_temp.uid(51), 'needs_hr', 5, 1000)))),
          '1|t|t|0', 'hr_list_pages_in_sql: limit 1 returns one row carrying the whole view''s size, a page equals that slice of the full list, and an offset past the end returns nothing');
reset role;

-- ---- who can execute ----------------------------------------------------------------------------------------------------------
set local role anon;
select is(pg_temp.exec_denied5(), 7, 'anon_cannot_execute (Task 5): anon is refused the three list functions and the four helpers (42501)');
reset role;
set local role authenticated;
select is(pg_temp.exec_denied5(), 7, 'authenticated_cannot_execute (Task 5): a signed-in session is refused them too (42501)');
reset role;
select is((select count(*)::int from pg_proc p where p.proname in ('accessibility_address_supervisor_list', 'accessibility_address_hr_list', 'accessibility_address_check_labels',
             '_aac_waiting_ids', '_aac_name', '_aac_shared_count', '_aac_clearance') and p.proconfig @> array['search_path=""'] and not p.prosecdef
             and has_function_privilege('service_role', p.oid, 'EXECUTE')), 7, 'proconfig: every Task 5 function is INVOKER with search_path "" and service_role can execute it');

-- ===== #3204 / #3205: the list honours the picked detachment and pages in SQL (20270124120200) ====================================
-- Supervisor 110 supervises detachment four (above) and, from here, detachment five. Detachment six is nobody's of 110.
insert into public.detachments (id, name, area, city, address_1, address_2) values
  ('f6d00000-0000-4000-8000-000000000005', 'F6 Detachment Five', 'Visayas', 'Cebu City', '8 Detachment Rd', 'Brgy Det'),
  ('f6d00000-0000-4000-8000-000000000006', 'F6 Detachment Six', 'Visayas', 'Cebu City', '9 Detachment Rd', 'Brgy Det');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('f6d00000-0000-4000-8000-000000000005', pg_temp.eid(110));
insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(160, 164) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(160, 164) n);
create function pg_temp.gdx(n int, det text) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, n::text || ' Old St', 'Brgy One', 'Cebu City');
  update public.employees set detachment_id = ('f6d00000-0000-4000-8000-00000000000' || det)::uuid where id = pg_temp.eid(n);
end $f$;
select pg_temp.gdx(160, '4'); select pg_temp.gdx(161, '5'); select pg_temp.gdx(162, '6'); select pg_temp.gdx(163, '4'); select pg_temp.gdx(164, '5');
select pg_temp.file(160, 'k160', '160 New St');   -- waiting, detachment four
select pg_temp.file(161, 'k161', '161 New St');   -- waiting, detachment five
select pg_temp.file(162, 'k162', '162 New St');   -- waiting, detachment six (not 110's)
select pg_temp.file(163, 'k163', '163 New St');   -- decided by 110, detachment four
select pg_temp.file(164, 'k164', '164 New St');   -- decided by 110, detachment five
create function pg_temp.dets(v text[]) returns uuid[] language sql immutable as $f$
  select array(select ('f6d00000-0000-4000-8000-00000000000' || d)::uuid from unnest(v) d) $f$;
set local role service_role;
select is(pg_temp.cfm('k163', 0, 110) ->> 'code', 'ok', 'setup: 110 confirmed k163 (detachment four)');
select is(pg_temp.cfm('k164', 0, 110) ->> 'code', 'ok', 'setup: 110 confirmed k164 (detachment five)');
-- Failure caught: a supervisor of A and B who picks A still sees B's guard (list) and counts it (Home card)
select is((select concat_ws('|',
             (select count(*) filter (where l.report_id = pg_temp.rid('k160')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k161'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['4']), null, 0) l),
             (select count(*) filter (where l.report_id = pg_temp.rid('k160')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k161'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['5']), null, 0) l),
             (select count(*) filter (where l.report_id = pg_temp.rid('k160')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k161'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0) l))),
          '1/0|0/1|1/1', 'list_narrows_waiting: picking four hides five''s waiting guard and vice versa; NULL (no pick) shows both');
select is((select concat_ws('|',
             (select count(*) filter (where l.report_id = pg_temp.rid('k163')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k164'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['4']), null, 0) l),
             (select count(*) filter (where l.report_id = pg_temp.rid('k163')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k164'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['5']), null, 0) l),
             (select count(*) filter (where l.report_id = pg_temp.rid('k163')) || '/' || count(*) filter (where l.report_id = pg_temp.rid('k164'))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, null, 0) l))),
          '1/0|0/1|1/1', 'list_narrows_recent: the recent tab honours the pick the same way');
select is((select concat_ws('|',
             (select c.waiting_count from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, pg_temp.dets(array['5']), null, 0) c),
             (select c.waiting_count = (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['4']), null, 0))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, pg_temp.dets(array['4']), null, 0) c),
             (select c.waiting_count = (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0))
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, null, null, 0) c),
             (select (c.waiting_count - (select c5.waiting_count from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, pg_temp.dets(array['5']), null, 0) c5)
                      - (select c4.waiting_count from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, pg_temp.dets(array['4']), null, 0) c4)) = 0
                from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, null, null, 0) c))),
          '1|t|t|t', 'count_narrows_with_the_list: the Home count for a pick is that pick''s waiting rows (five has just k161), and the picks add up to the whole');
-- the pick only NARROWS: a detachment 110 does not supervise (six has a waiting guard) adds nothing, and an empty pick is no rows
select is((select concat_ws('|',
             (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['6']), null, 0) l where l.code = 'ok'),
             (select c.waiting_count from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, pg_temp.dets(array['6']), null, 0) c),
             (select array_agg(l.report_id order by l.report_id) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['4', '6']), null, 0) l)
               is not distinct from (select array_agg(l.report_id order by l.report_id) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['4']), null, 0) l),
             (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, array[]::uuid[], null, 0) l where l.code = 'ok'),
             (select c.waiting_count from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, array[]::uuid[], null, 0) c),
             (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['6']), null, 0) l where l.code = 'ok'))),
          '0|0|t|0|0|0', 'narrowing_never_widens: an out-of-scope detachment in the array returns nothing extra (rows, count, recent); an empty array is no rows and count 0');
select is((select concat_ws('|', count(*), bool_and(not p.can_act), min(p.report_id::text) = pg_temp.rid('k161')::text)
             from public.accessibility_address_supervisor_list(pg_temp.uid(51), 'waiting', pg_temp.eid(110), pg_temp.dets(array['5']), null, 0) p),
          '1|t|t', 'preview_narrows: an admin previewing 110 with detachment five picked sees only five''s guard, read-only');
-- paging, the HR list's way: the page is a slice of the full order, every row carries the (narrowed) view's size, an offset past the end is empty
select is((select concat_ws('|', (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 1, 0)),
                                 (select min(h.total_count) = (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0))
                                    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 1, 0) h),
                                 (select array_agg(h.report_id order by h.submitted_at, h.seq) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 2, 1) h)
                                   is not distinct from (select array_agg(x.report_id order by x.submitted_at, x.seq)
                                                           from (select * from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0) o order by o.submitted_at, o.seq offset 1 limit 2) x),
                                 (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 5, 1000)),
                                 (select c.waiting_count = (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0))
                                    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'count', null, null, 1, 1) c))),
          '1|t|t|0|t', 'paging_waiting: limit 1 returns one row carrying the whole view''s size, a page is that slice of the full list, past the end is empty, and the count view ignores paging');
select is((select concat_ws('|', (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, 1, 0)),
                                 (select min(h.total_count) = (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, null, 0))
                                    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, 1, 0) h),
                                 (select min(h.total_count) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['5']), 1, 0) h))),
          '1|t|1', 'paging_recent_and_narrowed: the recent tab pages the same way, and total_count is the NARROWED view''s size (five has one waiting guard)');
-- R3-B1: every row of every page carries the same scope_fingerprint (the hash of WHICH reports the narrowed list holds), so a reader can tell a pass is steady
-- Failure caught: a fingerprint computed per page (not over the whole list) would differ between pages and make every long list look unsteady
select is((select concat_ws('|', (select count(distinct h.scope_fingerprint) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 1, 0) h),
                                 (select min(h.scope_fingerprint) = min(a.scope_fingerprint) and min(h.scope_fingerprint) = min(b.scope_fingerprint) and min(h.scope_fingerprint) is not null
                                    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 1, 0) h,
                                         public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, 1, 1) a,
                                         public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, null, null, 0) b))),
          '1|t', 'fingerprint_same_across_pages: two pages and the whole list report one fingerprint for the same list');
-- Failure caught: one report leaves and another joins (equal total_count) and the reader cannot tell, so it returns a list holding a decided report and missing a waiting one
select is((select concat_ws('|', (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['5']), null, 0)),
                                 (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['5']), null, 0)),
                                 (select min(w.scope_fingerprint) <> min(r.scope_fingerprint)
                                    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'waiting', null, pg_temp.dets(array['5']), null, 0) w,
                                         public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['5']), null, 0) r))),
          '1|1|t', 'fingerprint_differs_on_swap: two lists of equal size holding different reports (k161 waiting vs k164 decided, detachment five) carry different fingerprints');
-- R1-B2: a detachment filter must not reveal where a transferred guard went. k114 (decided by 110) was transferred to detachment two, outside 110's scope.
select is((select concat_ws('|', (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(51), 'recent', pg_temp.eid(110), pg_temp.dets(array['2']), null, 0) l
                                   where l.report_id = pg_temp.rid('k114')),
                                 (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['2']), null, 0) l
                                   where l.report_id = pg_temp.rid('k114')),
                                 (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(51), 'recent', pg_temp.eid(110), pg_temp.dets(array['2']), null, 0) l))),
          '0|0|0', 'recent_filter_hides_transferred_guard: previewing 110 with the guard''s NEW detachment picked (and 110 itself) lists nothing, so the filter cannot reveal where a guard went');
select is((select concat_ws('|', l.in_scope, coalesce(l.detachment_name, '~'), coalesce(l.current_street, '~'), coalesce(l.sent_street, '~'))
             from public.accessibility_address_supervisor_list(pg_temp.uid(51), 'recent', pg_temp.eid(110), null, null, 0) l where l.report_id = pg_temp.rid('k114')),
          'f|~|~|~', 'recent_unfiltered_keeps_redacted_history: with no detachment filter the previewed list still shows the transferred guard''s decision, detachment and address masked');
select is((select concat_ws('|', (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(51), 'recent', pg_temp.eid(110), pg_temp.dets(array['5']), null, 0) l
                                   where l.report_id = pg_temp.rid('k164') and l.in_scope),
                                 (select count(*) from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, pg_temp.dets(array['4']), null, 0) l
                                   where l.report_id = pg_temp.rid('k163') and l.in_scope))),
          '1|1', 'recent_filter_keeps_in_scope_guards: a filter on a detachment the guard is still in (preview and own) still lists the decision');
reset role;
-- R4-B1: a recent decision stays in the unfiltered list after its guard leaves the checker's scope (only the redaction flips), so the fingerprint must carry the in-scope
-- verdict. Failure caught: a scope change between two pages keeps total and fingerprint equal and the reader joins an unmasked page 1 to a masked page 2.
create temp table t_fp_before as
  select min(l.total_count) as n, min(l.scope_fingerprint) as fp, bool_or(l.in_scope) filter (where l.report_id = pg_temp.rid('k163')) as k163_in
    from public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, null, 0) l;
update public.employees set detachment_id = (pg_temp.dets(array['6']))[1] where id = pg_temp.eid(163);   -- guard 163 (decided by 110) moves outside 110's scope
select is((select concat_ws('|', b.k163_in, min(l.total_count) = b.n, min(l.scope_fingerprint) <> b.fp, bool_or(l.in_scope) filter (where l.report_id = pg_temp.rid('k163')))
             from t_fp_before b, public.accessibility_address_supervisor_list(pg_temp.uid(110), 'recent', null, null, null, 0) l group by b.n, b.fp, b.k163_in),
          't|t|t|f', 'fingerprint_carries_scope: the same recent list read before and after a guard leaves the checker''s scope has the same total and a different fingerprint');
update public.employees set detachment_id = (pg_temp.dets(array['4']))[1] where id = pg_temp.eid(163);   -- back, so later assertions see the original state
select is((select to_regprocedure('public.accessibility_address_supervisor_list(uuid, text, uuid)') is null), true,
          'three_arg_dropped: the old three-argument list function is gone (20270124120300), so the six-argument one is the only overload');
select is((select concat_ws('|', has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'), has_function_privilege('service_role', p.oid, 'EXECUTE'))
             from pg_proc p where p.proname = 'accessibility_address_supervisor_list'), 'f|f|t',
          'six_arg_grants: only service_role may execute it (anon and authenticated are refused, as the exec_denied5 probes above prove by running it)');

-- ===== PR 2 (Task 10): the guard's own notice, accessibility_address_own_case(p_user_id, p_employee_id) ============================
insert into auth.users (id, email, aud, role)
  select pg_temp.uid(n), 'pgtap-f6-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(131, 135) n;
update public.profiles set status = 'active', roles = array['guard'] where id in (select pg_temp.uid(n) from generate_series(131, 135) n);
select pg_temp.gd(131); select pg_temp.gd(132); select pg_temp.gd(133); select pg_temp.gd(134);
select pg_temp.file(131, 'k131', '131 New St'); select pg_temp.file(132, 'k132', '132 New St');
select pg_temp.file(133, 'k133', '133 New St'); select pg_temp.file(134, 'k134', '134 New St');
set local role service_role;
select is(pg_temp.flg('k131', 0, 41, 'looks_fake', 'knows_area', 'NOTE-MARKER-F6') ->> 'code', 'ok', 'setup: guard 131 flagged with a private note');
select is(pg_temp.flg('k132', 0, 41) ->> 'code', 'ok', 'setup: guard 132 flagged');
select is(pg_temp.flg('k133', 0, 41) ->> 'code', 'ok', 'setup: guard 133 flagged');
select is(pg_temp.flg('k134', 0, 41) ->> 'code', 'ok', 'setup: guard 134 flagged');
select is((select o.restore_outcome || '|' || o.flag_reason || '|' || o.street || '|' || (o.submitted_at is not null)::text
             from public.accessibility_address_own_case(pg_temp.uid(131), pg_temp.eid(131)) o),
          'restored|looks_fake|131 Old St|true', 'own_case_returns_open_case: the guard gets the outcome, the reason they will be shown, and the address on file now');
reset role;
-- the login of guard 132 moves: it is now only an alias on guards 133 and 134 (each with its own open case)
update public.employees set user_id = null where id = pg_temp.eid(132);
update public.employees set linked_user_ids = array[pg_temp.uid(132)] where id in (pg_temp.eid(133), pg_temp.eid(134));
set local role service_role;
select is((select count(*)::int from public.accessibility_address_own_case(pg_temp.uid(132), pg_temp.eid(132))), 0,
          'own_case_follows_login: the login that left guard 132 gets neither the former guard''s case nor their address');
select is((select o.street from public.accessibility_address_own_case(pg_temp.uid(132), pg_temp.eid(133)) o), '133 Old St',
          '... as an alias on guard 133 it gets 133''s case on 133''s form');
select is((select o.street from public.accessibility_address_own_case(pg_temp.uid(132), pg_temp.eid(134)) o), '134 Old St',
          '... and 134''s case on 134''s form (one login on two employees: each form follows its own employee)');
select is((select count(*)::int from public.accessibility_address_own_case(pg_temp.uid(135), pg_temp.eid(133))), 0,
          'own_case_refuses_a_stranger: a login that holds neither user_id nor an alias of the employee gets nothing');
select is((select count(*)::int from public.accessibility_address_own_case(pg_temp.uid(131), pg_temp.eid(131)) o where to_jsonb(o)::text like '%NOTE-MARKER-F6%')
          + (select count(*)::int from pg_proc p, unnest(p.proargnames) a where p.proname = 'accessibility_address_own_case' and a like '%note%'), 0,
          'own_case_has_no_note: the private note is in no returned column');
reset role;
create function pg_temp.exec_denied_own() returns int language plpgsql as $f$
declare n int := 0; z constant uuid := '00000000-0000-4000-8000-000000000000';
begin
  begin perform * from public.accessibility_address_own_case(z, z); exception when insufficient_privilege then n := n + 1; when others then null; end;
  return n;
end $f$;
set local role anon;
select is(pg_temp.exec_denied_own(), 1, 'own_case anon_cannot_execute (42501)');
reset role;
set local role authenticated;
select is(pg_temp.exec_denied_own(), 1, 'own_case authenticated_cannot_execute (42501): a guard reads their case only through the server');
reset role;

-- ===== PR 2 (Task 11): go-live after deploy (20270122090000_accessibility_address_check_live.sql) =================================
-- the replayed schema ran that file (go-live set, checked at the top of this file); here its one statement, run again
update public.accessibility_address_check_settings set live_since = null;
update public.accessibility_address_check_settings set live_since = now() where live_since is null;
create temp table t_live as select (live_since is not null) as was_set from public.accessibility_address_check_settings;
update public.accessibility_address_check_settings set live_since = timestamptz '2027-01-22 09:00+08';
update public.accessibility_address_check_settings set live_since = now() where live_since is null;
select is((select (select was_set from t_live)::text || '|' || (live_since = timestamptz '2027-01-22 09:00+08')::text from public.accessibility_address_check_settings),
          'true|true', 'live_since_set_once: the go-live statement sets an unset date and never moves one that is already set');

select * from finish();
rollback;
