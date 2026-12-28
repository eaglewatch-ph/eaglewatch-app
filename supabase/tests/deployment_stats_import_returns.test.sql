-- Proof for the roster import's filed returns, provenance link and run-outcome fixes
-- (supabase/migrations/20261105120000_stats_import_files_returns.sql;
--  docs/brainstorms/2026-11-05-stats-import-files-returns-pr3-plan.md D2, D5, [F1], [F3], [R3], [F8]). Run by `supabase test db`.
--   Part 1 (T2, this block): 1. structure and grants, 2. the return link (roster_import_movements.status_audit_id), 3. run outcomes
--   (begin idle rule, finish after a stale close, touch), 4. open-run coverage of the recorder, 5. touch grants by role.
--   Part 2 (T3a): 6. the statistics expansion. Part 3 (T3b): 7. the rollup (section 11 batch split, 1e attribution, run span columns).
--   Part 4 (T4): 8. the overdue view, the lifecycle guard of a filed return, the open-run RPC. Part 5 (T5): 9. the backfill (candidates, filing, equivalence, side effects, privileges).
--   Later tasks append below the last marker at the bottom.
-- Keep `plan(n)` in step: add the new assertions to n when you append below the marker.
-- Synthetic fixtures only (.invalid addresses, deterministic uuids); everything rolls back. Timelines are explicit timestamps (UTC;
-- Manila = UTC+8) or offsets from the transaction start, with a one-minute margin around every 6-hour boundary so the wall clock
-- (begin_roster_import_run reads clock_timestamp(), fixtures read now()) never decides a result.
begin;
create extension if not exists pgtap with schema extensions;
select plan(388);

-- ---- fixtures: a person (an app user who types text), a client + detachment, guards ----
insert into auth.users (id, email, aud, role) values
  ('c9c9c9c9-0000-4000-8000-0000000000a1', 'pgtap-rir-person@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-0000000000c1', 'pgtap-rir client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap-rir detachment', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');

create function pg_temp.g(n int) returns uuid language sql as $f$ select ('c9c9c9c9-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('c9c9c9c9-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap', 'rir' || n from generate_series(1, 20) n;

-- scratch ids/snapshots (superuser-only; the role-switched sections below never read it)
create temp table t_rir(k text primary key, v text) on commit drop;

-- one status flip exactly as employees_status_audit stores it (changed_by NULL = the import / a migration, no JWT)
create function pg_temp.aud(p_emp uuid, p_old text, p_new text, p_at timestamptz, p_by uuid default null) returns bigint language sql as $f$
  insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (p_emp, p_old, p_new, p_by, p_at) returning id
$f$;

-- Files one movement the way the import does: sets the transaction-local setting eaglewatch.return_audit_id (p_setting; '' = reset),
-- then inserts the acknowledged, applied movement. Defaults: the system actor, the import's notes prefix, created_at = now().
create function pg_temp.file_ret(p_id uuid, p_guard uuid, p_type text, p_prior text, p_setting text,
                                 p_created timestamptz default now(),
                                 p_actor uuid default '00000000-0000-0000-0000-0000000005a5',
                                 p_notes text default 'Auto-filed by roster reseed — sheet moved status (pgTAP fixture)') returns void language plpgsql as $f$
begin
  perform set_config('eaglewatch.return_audit_id', coalesce(p_setting, ''), true);
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
  values (p_id, p_guard, 'c9c9c9c9-0000-4000-8000-0000000000b1', p_type, '2026-09-01', 'acknowledged', p_actor, p_actor, p_created, true, p_prior, p_notes, p_created);
end
$f$;

-- ============================================================================================================
-- 1. structure, constraints, function properties
-- ============================================================================================================
select has_column('public', 'roster_import_movements', 'status_audit_id', 'roster_import_movements has a status_audit_id column');
select col_type_is('public', 'roster_import_movements', 'status_audit_id', 'bigint', 'status_audit_id is a bigint (employees_status_audit.id)');
select is((select c.confdeltype::text from pg_constraint c where c.conrelid = 'public.roster_import_movements'::regclass and c.contype = 'f'
              and c.confrelid = 'public.employees_status_audit'::regclass), 'n',
  'status_audit_id references employees_status_audit ON DELETE SET NULL');
select ok(exists (select 1 from pg_index i where i.indrelid = 'public.roster_import_movements'::regclass and i.indisunique and i.indnatts = 1
                    and i.indkey[0] = (select a.attnum from pg_attribute a where a.attrelid = 'public.roster_import_movements'::regclass and a.attname = 'status_audit_id')),
  'status_audit_id carries a UNIQUE constraint');
select is((select column_name || ' ' || is_nullable || ' ' || column_default from information_schema.columns
            where table_schema = 'public' and table_name = 'roster_import_runs' and column_name = 'closed_stale'), 'closed_stale NO false',
  'roster_import_runs.closed_stale is NOT NULL and defaults to false (every existing row therefore reads false)');
select is((select data_type || ' ' || is_nullable from information_schema.columns
            where table_schema = 'public' and table_name = 'roster_import_runs' and column_name = 'last_activity_at'), 'timestamp with time zone YES',
  'roster_import_runs.last_activity_at is a nullable timestamptz');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace
             and proname in ('begin_roster_import_run', 'finish_roster_import_run', 'touch_roster_import_run', 'roster_import_movement_record')), 4,
  'exactly one of each function: begin, finish, touch and the recorder (no stale overload next to a replaced signature)');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.roster_import_movement_record()'::regprocedure),
  'true {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'the recorder keeps SECURITY DEFINER, its pinned search_path and its service_role-only ACL');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.begin_roster_import_run(bigint)'::regprocedure),
  'true {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'begin keeps SECURITY DEFINER, its pinned search_path and its service_role-only ACL');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.finish_roster_import_run(bigint,boolean)'::regprocedure),
  'true {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'finish keeps SECURITY DEFINER, its pinned search_path and its service_role-only ACL');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.touch_roster_import_run(bigint)'::regprocedure),
  'true {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'touch is SECURITY DEFINER with a pinned search_path and EXECUTE for service_role only (nothing for PUBLIC)');
select is((select pg_get_triggerdef(t.oid) like '%AFTER INSERT ON public.guard_movement_reports%' and pg_get_triggerdef(t.oid) like '%WHEN%0005a5%'
             from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_roster_import_movement_record'), true,
  'the recorder is still an AFTER INSERT trigger with a WHEN clause on the system actor');

-- ============================================================================================================
-- 2. the return link  (D2, [F1])
-- ============================================================================================================
-- 2a. LIVE: the flip is written by the real trigger (changed_at = now(), changed_by = auth.uid() = NULL), the movement takes the default created_at = now().
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(1);
update public.employees set status = 'on_duty'       where id = pg_temp.g(1);
insert into t_rir select 'live_audit', a.id::text from public.employees_status_audit a
 where a.employee_id = pg_temp.g(1) and a.old_status = 'on_sick_leave' and a.new_status = 'on_duty';
select is((select count(*)::int from public.employees_status_audit a where a.employee_id = pg_temp.g(1) and a.old_status = 'on_sick_leave' and a.new_status = 'on_duty'
             and a.changed_by is null and a.changed_at = now()), 1,
  'fixture check: the trigger wrote one no-actor audit row for the return, stamped with the transaction start');
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(1), pg_temp.g(1), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'live_audit')) $$,
  'a live return filed with the setting naming its own flip is accepted');
select is((select status_audit_id::text from public.roster_import_movements where movement_id = pg_temp.m(1)), (select v from t_rir where k = 'live_audit'),
  'the provenance row links the return to its status flip (exact live link)');
select is((select (m.run_id is null and m.sheet_dated = false and m.created_at = g.created_at and m.import_effective_date = g.effective_date)
             from public.roster_import_movements m join public.guard_movement_reports g on g.id = m.movement_id where m.movement_id = pg_temp.m(1)), true,
  'the rest of the provenance row is recorded exactly as for any import movement');

-- 2b. borrowed target, and a BACKFILL-shaped link (explicit historical stamps instead of now())
insert into t_rir select 'borrowed_audit', pg_temp.aud(pg_temp.g(2), 'on_vacation_leave', 'borrowed', '2026-09-01 02:00+00')::text;
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(2), pg_temp.g(2), 'on_duty_borrowed', 'on_vacation_leave', (select v from t_rir where k = 'borrowed_audit'), '2026-09-01 02:00+00') $$,
  'an on_duty_borrowed return links to its flip into borrowed, at an explicit (backfill-style) timestamp');
select is((select status_audit_id::text from public.roster_import_movements where movement_id = pg_temp.m(2)), (select v from t_rir where k = 'borrowed_audit'),
  'the borrowed return is linked to its borrowed flip (exact backfill-style link)');

-- 2c. every one of the 13 out-statuses is return-shaped
do $$
declare s text; i int := 0; a bigint;
begin
  foreach s in array array['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave',
                           'on_201_completion_leave', 'on_training_leave', 'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent'] loop
    i := i + 1;
    a := pg_temp.aud(pg_temp.g(3), s, 'on_duty', '2026-09-02 00:00+00'::timestamptz + i * interval '1 second');
    perform pg_temp.file_ret(('c9c9c9c9-0000-4000-8000-0000000004' || lpad(i::text, 2, '0'))::uuid, pg_temp.g(3), 'assignment_order', s, a::text,
                             '2026-09-02 00:00+00'::timestamptz + i * interval '1 second');
  end loop;
end $$;
select is((select count(*)::int from public.roster_import_movements m join public.employees_status_audit a on a.id = m.status_audit_id
            where m.movement_id::text like 'c9c9c9c9-0000-4000-8000-0000000004%' and a.employee_id = pg_temp.g(3)), 13,
  'a return from each of the 13 out-statuses is linked to its flip');

-- 2d. fail closed: each mismatch raises (and the movement is not left behind). Reference time T0 = 2026-09-03 02:00+00.
insert into t_rir select 'ok_audit', pg_temp.aud(pg_temp.g(4), 'on_sick_leave', 'on_duty', '2026-09-03 02:00+00')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(10), pg_temp.g(4), 'assignment_order', 'on_sick_leave', '', '2026-09-03 02:00+00') $$,
  '%eaglewatch.return_audit_id is not set%', 'a filed return with no setting raises');
select throws_like($$ select pg_temp.file_ret(pg_temp.m(11), pg_temp.g(4), 'assignment_order', 'on_sick_leave', 'abc', '2026-09-03 02:00+00') $$,
  '%is not a status audit id%', 'a setting that is not an audit id raises');
select throws_like($$ select pg_temp.file_ret(pg_temp.m(12), pg_temp.g(4), 'assignment_order', 'on_sick_leave', '999999999999999999', '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'a setting naming no audit row raises');
insert into t_rir select 'other_guard_audit', pg_temp.aud(pg_temp.g(5), 'on_sick_leave', 'on_duty', '2026-09-03 02:00+00')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(13), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'other_guard_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'the audit row of ANOTHER guard raises (wrong guard)');
insert into t_rir select 'wrong_old_audit', pg_temp.aud(pg_temp.g(4), 'on_vacation_leave', 'on_duty', '2026-09-03 02:00+00')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(14), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'wrong_old_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'a flip from a different old status raises (wrong transition: old_status <> prior_status)');
select throws_like($$ select pg_temp.file_ret(pg_temp.m(15), pg_temp.g(4), 'on_duty_borrowed', 'on_sick_leave', (select v from t_rir where k = 'ok_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'a borrowed order naming a flip onto on_duty raises (wrong transition: new_status <> borrowed)');
insert into t_rir select 'borrowed_flip_audit', pg_temp.aud(pg_temp.g(4), 'on_sick_leave', 'borrowed', '2026-09-03 02:00+00')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(16), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'borrowed_flip_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'an assignment order naming a flip onto borrowed raises (wrong transition: new_status <> on_duty)');
insert into t_rir select 'late_audit', pg_temp.aud(pg_temp.g(4), 'on_sick_leave', 'on_duty', '2026-09-03 02:00:00.000001+00')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(17), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'late_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'a flip one microsecond away from created_at raises (changed_at must equal created_at exactly)');
insert into t_rir select 'person_audit', pg_temp.aud(pg_temp.g(4), 'on_sick_leave', 'on_duty', '2026-09-03 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000a1')::text;
select throws_like($$ select pg_temp.file_ret(pg_temp.m(18), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'person_audit'), '2026-09-03 02:00+00') $$,
  '%is not this guard''s flip%', 'a flip made by a signed-in person raises (changed_by must be NULL)');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(10), pg_temp.m(11), pg_temp.m(12), pg_temp.m(13), pg_temp.m(14), pg_temp.m(15),
                                                                           pg_temp.m(16), pg_temp.m(17), pg_temp.m(18))), 0,
  'a refused return leaves neither the movement nor a provenance row behind (the whole insert aborts)');

-- 2e. a flip is filed once: the second return naming the same audit row raises, and the link is UNIQUE even if inserted by hand
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(19), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'ok_audit'), '2026-09-03 02:00+00') $$,
  'the matching return for the same flip is accepted once');
select throws_like($$ select pg_temp.file_ret(pg_temp.m(20), pg_temp.g(4), 'assignment_order', 'on_sick_leave', (select v from t_rir where k = 'ok_audit'), '2026-09-03 02:00+00') $$,
  '%is already linked to another filed return%', 'a second return naming an already linked flip raises');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes) values
  (pg_temp.m(21), pg_temp.g(4), 'c9c9c9c9-0000-4000-8000-0000000000b1', 'assignment_order', '2026-09-03', 'acknowledged', 'c9c9c9c9-0000-4000-8000-0000000000a1', 'on_sick_leave', 'typed by a person');
select throws_ok($$ insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date, status_audit_id)
                    values (pg_temp.m(21), '2026-09-03', '2026-09-03 02:00+00', '2026-09-03', (select v::bigint from t_rir where k = 'ok_audit')) $$,
  '23505', null, 'the database itself refuses a second provenance row for the same status flip (UNIQUE)');

-- 2f. only the SYSTEM actor's return-shaped movements take the branch
-- (i) the real trigger never looks at a person's text: no raise, no provenance row (as before this migration)
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(22), pg_temp.g(6), 'assignment_order', 'on_sick_leave', '', now(), 'c9c9c9c9-0000-4000-8000-0000000000a1') $$,
  'a person typing the import prefix on an assignment order from an out-status raises nothing');
select is((select count(*)::int from public.roster_import_movements where movement_id = pg_temp.m(22)), 0, 'and it is not recorded as an import movement (unchanged: the trigger fires for the system actor only)');
-- (ii) the function itself, with the trigger''s WHEN clause taken away for a moment: still no raise for a non-system actor, recorded by prefix alone as before
insert into t_rir select 'trgdef', pg_get_triggerdef(t.oid) from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_roster_import_movement_record';
drop trigger trg_roster_import_movement_record on public.guard_movement_reports;
create trigger trg_roster_import_movement_record after insert on public.guard_movement_reports for each row execute function public.roster_import_movement_record();
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(23), pg_temp.g(6), 'assignment_order', 'on_sick_leave', '', now(), 'c9c9c9c9-0000-4000-8000-0000000000a1') $$,
  'function-level: a non-system actor with the prefix on an out-status assignment order raises nothing');
select is((select count(*)::int || ' ' || count(status_audit_id)::int from public.roster_import_movements where movement_id = pg_temp.m(23)), '1 0',
  'function-level: and it is recorded by prefix as before, with no status_audit_id');
select throws_like($$ select pg_temp.file_ret(pg_temp.m(24), pg_temp.g(6), 'assignment_order', 'on_sick_leave', '') $$,
  '%eaglewatch.return_audit_id is not set%', 'function-level control: the same movement by the system actor does raise');
drop trigger trg_roster_import_movement_record on public.guard_movement_reports;
do $$ begin execute (select v from t_rir where k = 'trgdef'); end $$;
select is((select pg_get_triggerdef(t.oid) from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_roster_import_movement_record'),
  (select v from t_rir where k = 'trgdef'), 'the recorder trigger is restored exactly as it was');

-- 2g. everything that is not a return behaves exactly as before: no setting needed, status_audit_id stays NULL, even with a stale setting
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(30), pg_temp.g(7), 'suspended', 'on_duty', '') $$, 'an out-movement (suspended from on_duty) is filed with no setting');
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(31), pg_temp.g(7), 'on_sick_leave', 'on_duty', (select v from t_rir where k = 'ok_audit')) $$,
  'an out-movement filed while a stale setting names an already linked flip raises nothing');
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(32), pg_temp.g(7), 'suspended', 'on_sick_leave', '') $$,
  'an out-to-out movement (suspended from on_sick_leave) is not return-shaped: no setting needed');
select lives_ok($$ select pg_temp.file_ret(pg_temp.m(33), pg_temp.g(7), 'assignment_order', 'on_duty', '') $$,
  'an assignment order from on_duty (prior_status is not an out-status) is not return-shaped: no setting needed');
select is((select count(*)::int || ' ' || count(status_audit_id)::int from public.roster_import_movements where movement_id in (pg_temp.m(30), pg_temp.m(31), pg_temp.m(32), pg_temp.m(33))), '4 0',
  'all four are recorded as import movements with status_audit_id NULL (recorded exactly as before)');
select is((select count(*)::int from public.roster_import_movements where status_audit_id is not null), 1 + 1 + 13 + 1,
  'only the filed returns carry a link: the live one, the borrowed one, the 13 out-status ones and the matching return of 2e');

-- 2h. ON DELETE SET NULL
delete from public.employees_status_audit where id = (select v::bigint from t_rir where k = 'live_audit');
select is((select count(*)::int || ' ' || count(status_audit_id)::int from public.roster_import_movements where movement_id = pg_temp.m(1)), '1 0',
  'deleting a status audit row keeps the provenance row and clears its link (ON DELETE SET NULL)');

-- ============================================================================================================
-- 3. run outcomes: begin (idle rule), finish (an explicit outcome replaces the stale-close guess), touch  (D5, [F3], [R3], #1616)
-- ============================================================================================================
delete from public.roster_import_movements;
delete from public.roster_import_runs;

-- a provenance row linked to a run at a chosen instant (a person-typed carrier movement: the recorder ignores it, so the link is set by hand)
create function pg_temp.link_to(p_run bigint, p_at timestamptz, p_n int) returns void language plpgsql as $f$
declare v_id uuid := ('c9c9c9c9-0000-4000-8000-0000000005' || lpad(p_n::text, 2, '0'))::uuid;
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at)
  values (v_id, pg_temp.g(8), 'c9c9c9c9-0000-4000-8000-0000000000b1', 'suspended', '2026-09-01', 'acknowledged', 'c9c9c9c9-0000-4000-8000-0000000000a1', 'on_duty', 'carrier for a provenance row', p_at);
  insert into public.roster_import_movements (movement_id, run_id, run_day, created_at, import_effective_date)
  values (v_id, p_run, (p_at at time zone 'Asia/Manila')::date, p_at, '2026-09-01');
end $f$;

-- Fixtures (all relative to the transaction start):
--   940001 alive : open, started 10 h ago, last touch 5 h 59 min ago          -> survives a concurrent begin (idle < 6 h)
--   940002 idle  : open, started 10 h ago, last touch 6 h 01 min ago          -> closed stale, finished_at = the last touch
--   940003 old   : open, started 6 h 01 min ago, never touched                -> closed stale at its own start
--   940004 young : open, started 5 h 59 min ago, never touched                -> survives
--   940005 linked: open, started 9 h 30 min ago, touch 9 h ago, a linked movement 8 h ago  -> closed stale at that movement
--   940006 touched-late: started 10 h ago, touch 7 h ago, a linked movement 8 h ago       -> closed stale at the touch
--   940007 done  : finished ok two days ago                                   -> untouched by begin
--   940008 legacy: finished two days ago, ok = false, closed_stale at its default (a row from before this migration) -> untouched, never reinstated
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at, finished_at, ok) overriding system value
select v.id, (v.st at time zone 'Asia/Manila')::date, v.st, v.la, v.fin, v.ok
  from (values (940001, now() - interval '10 hours',          now() - interval '5 hours 59 minutes', null::timestamptz, true),
               (940002, now() - interval '10 hours',          now() - interval '6 hours 1 minute',   null,              true),
               (940003, now() - interval '6 hours 1 minute',  null,                                  null,              true),
               (940004, now() - interval '5 hours 59 minutes', null,                                 null,              true),
               (940005, now() - interval '9 hours 30 minutes', now() - interval '9 hours',           null,              true),
               (940006, now() - interval '10 hours',          now() - interval '7 hours',            null,              true),
               (940007, now() - interval '50 hours',          null,                                  now() - interval '49 hours', true),
               (940008, now() - interval '50 hours',          null,                                  now() - interval '49 hours', false)) as v(id, st, la, fin, ok);
select pg_temp.link_to(940005, now() - interval '8 hours', 1);
select pg_temp.link_to(940006, now() - interval '8 hours', 2);
insert into t_rir select 'before_' || run_id, r::text from public.roster_import_runs r where run_id in (940001, 940004, 940007, 940008);

-- 940008 (the highest id) is a legacy not-ok run: the start check refuses to open on it unless it is accepted by id (this section is about the idle close, not that check)
insert into t_rir select 'begin1', public.begin_roster_import_run(940008)::text;

select is((select r.finished_at is null and r.ok and not r.closed_stale from public.roster_import_runs r where r.run_id = 940001), true,
  'begin leaves an open run alone when it was touched 5 h 59 min ago, however old its start is (idle rule: a long run that keeps touching is alive)');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text from public.roster_import_runs r where r.run_id = 940002), 'false true true',
  'begin closes a run idle for 6 h 01 min as stale and failed, at its last touch');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.started_at)::text from public.roster_import_runs r where r.run_id = 940003), 'false true true',
  'begin closes a never-touched run started 6 h 01 min ago as stale, at its own start');
select is((select r.finished_at is null and r.ok and not r.closed_stale from public.roster_import_runs r where r.run_id = 940004), true,
  'begin leaves a never-touched run started 5 h 59 min ago alone');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = now() - interval '8 hours')::text from public.roster_import_runs r where r.run_id = 940005), 'false true true',
  'the stale close ends the run at its last LINKED movement when that is the latest evidence');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text from public.roster_import_runs r where r.run_id = 940006), 'false true true',
  'the stale close ends the run at its last TOUCH when that is later than its last linked movement (a trailing chunk with no movement)');
select is((select string_agg(r::text, '|' order by run_id) from public.roster_import_runs r where run_id in (940001, 940004, 940007, 940008)),
  (select string_agg(v, '|' order by k) from t_rir where k like 'before\_%'), 'begin changes nothing on the runs it leaves alone, finished ones (even a failed legacy one) included');

-- reinstatement: the explicit outcome replaces the guess
select lives_ok($$ select public.finish_roster_import_run(940006) $$, 'finish(N) on a stale-closed run does not raise');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text from public.roster_import_runs r where r.run_id = 940006), 'true false true',
  'finish(N) reinstates a stale-closed run: ok again, no longer a guess, finished_at = the evidence (last touch), NOT the time of the call');
select lives_ok($$ select public.touch_roster_import_run(940005) $$, 'touch works on a run that was already closed as stale');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.last_activity_at >= now())::text || ' ' || (r.finished_at = now() - interval '8 hours')::text from public.roster_import_runs r where r.run_id = 940005),
  'false true true true', 'the touch records the evidence but does not change the guess (still failed, still stale, finished_at unchanged)');
select lives_ok($$ select public.finish_roster_import_run(940005) $$, 'finish(N) after a late touch');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text || ' ' || (r.finished_at > now() - interval '8 hours')::text from public.roster_import_runs r where r.run_id = 940005),
  'true false true true', 'the reinstated finished_at is the later of the stale close and the last touch (a chunk that committed after the close extends it)');
select lives_ok($$ select public.finish_roster_import_run(940002, false) $$, 'finish(N, false) on a stale-closed run does not raise');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text from public.roster_import_runs r where r.run_id = 940002), 'false false true',
  'finish(N, false) after a stale close stays failed, now as an explicit outcome (no longer a guess)');
select lives_ok($$ select public.finish_roster_import_run(940002) $$, 'a later plain finish does not raise');
select is((select ok from public.roster_import_runs where run_id = 940002), false, 'the explicit failure is sticky: a later plain finish does not reinstate it');
select lives_ok($$ select public.finish_roster_import_run(940003, null) $$, 'finish(N, NULL) on a stale-closed run does not raise');
select is((select r.ok::text || ' ' || r.closed_stale::text from public.roster_import_runs r where r.run_id = 940003), 'true false', 'a NULL outcome is the default (ok): it reinstates a stale-closed run');

-- today''s behaviour for every other run
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (940009, '2026-09-01', now() - interval '1 hour'), (940010, '2026-09-01', now() - interval '1 hour');
select lives_ok($$ select public.finish_roster_import_run(940009, false) $$, 'finish(N, false) on an ordinary open run');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at is not null)::text from public.roster_import_runs r where r.run_id = 940009), 'false false true',
  'an explicit failure closes the run, failed, and it is not a stale-close guess');
select lives_ok($$ select public.finish_roster_import_run(940009) $$, 'then a plain finish');
select is((select ok from public.roster_import_runs where run_id = 940009), false, 'an explicit failure is sticky (as before this migration)');
select lives_ok($$ select public.finish_roster_import_run(940010) $$, 'finish(N) on an ordinary open run');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at >= r.started_at)::text from public.roster_import_runs r where r.run_id = 940010), 'true false true',
  'finish(N) closes an ordinary run ok (as before this migration)');
select lives_ok($$ select public.finish_roster_import_run(940010, false) $$, 'a failure reported after a success');
select is((select ok from public.roster_import_runs where run_id = 940010), false, 'ok only ever goes from true to false (as before this migration)');
select lives_ok($$ select public.finish_roster_import_run(940008) $$, 'finish(N) on a legacy failed run (closed_stale at its default)');
select is((select r::text from public.roster_import_runs r where r.run_id = 940008), (select v from t_rir where k = 'before_940008'),
  'a row from before the migration (failed, closed_stale false) cannot be told from an explicit failure: it stays exactly as it was and is never reinstated');
select throws_ok($$ select public.finish_roster_import_run(987654321) $$, 'P0002', null, 'finish on a run that does not exist still raises');

-- touch
select lives_ok($$ select public.touch_roster_import_run(940004) $$, 'touch records activity for an open run');
select is((select (r.last_activity_at >= now() and r.last_activity_at >= r.started_at and r.finished_at is null and r.ok and not r.closed_stale)
             from public.roster_import_runs r where r.run_id = 940004), true, 'last_activity_at = the real clock (clock_timestamp, not before the transaction start); the run''s state is untouched');
select lives_ok($$ select public.touch_roster_import_run(940007) $$, 'touch also works on a finished run (whatever its state)');
select is((select (r.last_activity_at >= now() and r.ok and not r.closed_stale and r.finished_at = now() - interval '49 hours') from public.roster_import_runs r where r.run_id = 940007), true,
  'and records the activity without touching the outcome or finished_at');
update public.roster_import_runs set last_activity_at = now() + interval '1 hour' where run_id = 940001;
insert into t_rir select 'future_touch', last_activity_at::text from public.roster_import_runs where run_id = 940001;
select lives_ok($$ select public.touch_roster_import_run(940001) $$, 'touch on a run whose last activity is ahead of the clock');
select is((select last_activity_at::text from public.roster_import_runs where run_id = 940001), (select v from t_rir where k = 'future_touch'), 'last_activity_at never moves backwards');
select throws_ok($$ select public.touch_roster_import_run(987654321) $$, 'P0002', null, 'touch on a run that does not exist raises (like finish): a wrong id shows instead of silently recording nothing');

-- overlapping runs: A (stale-closed, then reinstated) and B (open, started later) never borrow each other's evidence
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at, finished_at, ok, closed_stale) overriding system value values
  (940021, '2026-09-01', now() - interval '12 hours', now() - interval '11 hours', now() - interval '11 hours', false, true);
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (940022, '2026-09-01', now() - interval '2 hours');
insert into t_rir select 'b_before', r::text from public.roster_import_runs r where run_id = 940022;
select public.touch_roster_import_run(940021);
select is((select r::text from public.roster_import_runs r where run_id = 940022), (select v from t_rir where k = 'b_before'), 'overlap: touching A (closed as stale) never extends B');
select public.finish_roster_import_run(940021);
select is((select r::text from public.roster_import_runs r where run_id = 940022), (select v from t_rir where k = 'b_before'), 'overlap: reinstating A leaves B untouched (still open, same evidence)');
select is((select r.ok::text || ' ' || r.closed_stale::text || ' ' || (r.finished_at = r.last_activity_at)::text from public.roster_import_runs r where r.run_id = 940021), 'true false true',
  'overlap: A was reinstated with its own evidence (its own last touch)');
insert into t_rir select 'a_before', r::text from public.roster_import_runs r where run_id = 940021;
select public.touch_roster_import_run(940022);
select is((select r::text from public.roster_import_runs r where run_id = 940021), (select v from t_rir where k = 'a_before'), 'overlap: touching B never moves A');
select is((select (r.last_activity_at >= now() and r.finished_at is null) from public.roster_import_runs r where r.run_id = 940022), true, 'overlap: B''s own touch is recorded on B');

-- ============================================================================================================
-- 4. the recorder covers an open run by its IDLE time, like begin  ([F3])
-- ============================================================================================================
delete from public.roster_import_movements;
delete from public.roster_import_runs;
-- touched run: started 8 h ago, touched 1 h ago, open -> covers a movement created 30 min ago (7 h 30 min after its start)
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at) overriding system value values
  (940031, '2026-09-01', now() - interval '8 hours', now() - interval '1 hour');
select pg_temp.file_ret(pg_temp.m(40), pg_temp.g(9), 'suspended', 'on_duty', '', now() - interval '30 minutes');
select is((select run_id from public.roster_import_movements where movement_id = pg_temp.m(40)), 940031::bigint,
  'an open run that kept being touched still covers a chunk 7 h 30 min after it started (it is alive: the chunk links to it)');
delete from public.roster_import_runs;
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (940032, '2026-09-01', now() - interval '8 hours');
select pg_temp.file_ret(pg_temp.m(41), pg_temp.g(9), 'suspended', 'on_duty', '', now() - interval '30 minutes');
select is((select run_id from public.roster_import_movements where movement_id = pg_temp.m(41)), null::bigint,
  'an untouched open run stops covering 6 hours after its start (unchanged)');
delete from public.roster_import_runs;
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at) overriding system value values
  (940033, '2026-09-01', now() - interval '8 hours', now() - interval '7 hours');
select pg_temp.file_ret(pg_temp.m(42), pg_temp.g(9), 'suspended', 'on_duty', '', now() - interval '30 minutes');
select is((select run_id from public.roster_import_movements where movement_id = pg_temp.m(42)), null::bigint,
  'a run idle for 6 h 30 min (last touched 7 h ago) no longer covers a chunk created 30 min ago');

-- ============================================================================================================
-- 5. grants: touch is service_role only
-- ============================================================================================================
select ok(not has_function_privilege('anon', 'public.touch_roster_import_run(bigint)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.touch_roster_import_run(bigint)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.touch_roster_import_run(bigint)', 'EXECUTE'), 'touch_roster_import_run: EXECUTE for service_role only');
set local role anon;
select throws_ok($$ select public.touch_roster_import_run(940033) $$, '42501', null, 'anon cannot call touch_roster_import_run');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.touch_roster_import_run(940033) $$, '42501', null, 'a signed-in session cannot call touch_roster_import_run');
reset role;
select set_config('request.jwt.claims', '', true);   -- claims outlive `reset role`; the lifecycle guard (section 8) reads them, so the privileged connection below must carry none
set local role service_role;
select lives_ok($$ select public.touch_roster_import_run(940033) $$, 'service_role can call touch_roster_import_run');
select lives_ok($$ select public.finish_roster_import_run(940033) $$, 'service_role can call finish_roster_import_run on a stale-closed or open run');
select lives_ok($$ select public.begin_roster_import_run() $$, 'service_role can call begin_roster_import_run');
reset role;

-- ===== Part 2 (T3a): the statistics expansion counts FILED returns, infers only unfiled ones (append later tasks below this marker) =====

-- ============================================================================================================
-- 6. the expansion counts FILED returns and infers only unfiled ones  (T3a: D3, D4, [C1] [C5] [F2] [F5] [R1] [R2])
-- ============================================================================================================
-- Real triggers throughout: a filed return is inserted the way the import does it (the transaction-local setting eaglewatch.return_audit_id,
-- then the acknowledged system movement; the recorder trigger links it to its status flip) and trg_guard_movement_audit writes its entry, so
-- the moved_at rule is exercised on the real INSERT entry. Two ways to file: LIVE (the INSERT entry is moved to the movement's created_at, as
-- when both stamps are the chunk's now()) and BACKFILL-style (the INSERT entry stays at the wall clock, created_at is the historical flip).
-- Every scenario compares a filed return with its INFERRED TWIN: snapshot the guard's events with only the status flip behind them, file
-- the return, and require the same rows (units, days, window); only the key (r: -> m:) and movement_id differ.
-- Timeline (UTC; Manila = UTC+8): runs 8 Sep and 15 Sep (finished, ok; window of the 15th = 9 - 15 Sep, 7 days). Later scenarios add
-- their own runs and run days; every guard belongs to one scenario.
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'c9c9c9c9-0000-4000-8000-0000000000a1');
delete from public.employees_status_audit;
delete from public.guard_movement_audit;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap', 'rir' || n from generate_series(21, 70) n;
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (950001, '2026-09-08', '2026-09-08 01:00+00', '2026-09-08 02:00+00'),
  (950002, '2026-09-15', '2026-09-15 01:00+00', '2026-09-15 02:00+00');

create function pg_temp.p(n int) returns uuid language sql as $f$ select ('c9c9c9c9-0000-4000-8000-0000000007' || lpad(n::text, 2, '0'))::uuid $f$;

-- an import OUT-movement as the import files it (system actor, prefix, prior on_duty, dated by the import = its Manila day); p_live: INSERT audit entry at created_at
create function pg_temp.imp_out(p_id uuid, p_guard int, p_type text, p_at timestamptz, p_live boolean default true) returns void language plpgsql as $f$
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
  values (p_id, pg_temp.g(p_guard), 'c9c9c9c9-0000-4000-8000-0000000000b1', p_type, (p_at at time zone 'Asia/Manila')::date, 'acknowledged',
          '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', p_at, true, 'on_duty',
          'Auto-filed by roster reseed — sheet moved status on_duty → ' || p_type || ' (pgTAP fixture)', p_at);
  if p_live then update public.guard_movement_audit set changed_at = p_at where movement_id = p_id and op = 'insert'; end if;
end $f$;

-- the import's FILED RETURN: names the flip through the setting, then the acknowledged system movement (type from the status entered)
create function pg_temp.imp_ret(p_id uuid, p_guard int, p_prior text, p_new text, p_audit bigint, p_at timestamptz, p_live boolean default true) returns void language plpgsql as $f$
begin
  perform set_config('eaglewatch.return_audit_id', p_audit::text, true);
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
  values (p_id, pg_temp.g(p_guard), 'c9c9c9c9-0000-4000-8000-0000000000b1', case p_new when 'borrowed' then 'on_duty_borrowed' else 'assignment_order' end,
          (p_at at time zone 'Asia/Manila')::date, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', p_at, true, p_prior,
          'Auto-filed by roster reseed — sheet moved status ' || p_prior || ' → ' || p_new || ' (pgTAP fixture)', p_at);
  perform set_config('eaglewatch.return_audit_id', '', true);
  if p_live then update public.guard_movement_audit set changed_at = p_at where movement_id = p_id and op = 'insert'; end if;
end $f$;

-- an APP movement (a person filed it): its history is replaced by ONE entry (pending -> p_to at p_at), or by none (p_to NULL = a movement older than the audit trigger)
create function pg_temp.app_mov(p_id uuid, p_guard int, p_type text, p_prior text, p_eff date, p_reviewed timestamptz, p_status text default 'acknowledged', p_exp date default null) returns void language plpgsql as $f$
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
  values (p_id, pg_temp.g(p_guard), 'c9c9c9c9-0000-4000-8000-0000000000b1', p_type, p_eff, p_exp, p_status, 'c9c9c9c9-0000-4000-8000-0000000000a1', p_reviewed, p_prior, 'pgTAP app movement', coalesce(p_reviewed, now()));
end $f$;
create function pg_temp.hist(p_id uuid, p_from text, p_to text, p_at timestamptz, p_keep boolean default false) returns void language plpgsql as $f$
begin
  if not p_keep then delete from public.guard_movement_audit where movement_id = p_id; end if;
  if p_to is not null then
    insert into public.guard_movement_audit (movement_id, op, changed_at, old_row, new_row)
    values (p_id, 'update', p_at, jsonb_build_object('review_status', p_from), jsonb_build_object('review_status', p_to));
  end if;
end $f$;

-- what the expansion says about a guard's RETURNS (events that put the guard on duty / borrowed)
create function pg_temp.ev(p_guard int) returns text language sql as $f$
  select coalesce(string_agg(e.stat_day || ':' || e.units || ':' || e.estimated::text || ':' || coalesce(e.import_run_day::text, '-') || ':' || coalesce(e.prior_status, '-') || '>' || e.target_status, ' ' order by e.stat_day, e.event_key), '-')
    from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(p_guard) and e.target_status in ('on_duty', 'borrowed')
$f$;
create function pg_temp.kk(p_guard int) returns text language sql as $f$   -- key kinds: r/false = inferred, m/true = a movement's event
  select coalesce(string_agg(distinct substr(e.event_key, 1, 1) || '/' || (e.movement_id is not null)::text, ','), '-')
    from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(p_guard) and e.target_status in ('on_duty', 'borrowed')
$f$;
create function pg_temp.nk(p_guard int) returns text language sql as $f$   -- number of distinct events and their units
  select count(distinct e.event_key) || ' ' || coalesce(sum(e.units), 0)
    from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(p_guard) and e.target_status in ('on_duty', 'borrowed')
$f$;
create function pg_temp.sp(p_guard int) returns text language sql as $f$   -- first day, last day, rows, units
  select coalesce(min(e.stat_day)::text, '-') || ' ' || coalesce(max(e.stat_day)::text, '-') || ' ' || count(*) || ' ' || coalesce(sum(e.units), 0)
    from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(p_guard) and e.target_status in ('on_duty', 'borrowed')
$f$;
create function pg_temp.win(p_from date, p_to date) returns text language sql as $f$   -- the windows table for run days p_from..p_to
  select coalesce(string_agg(w.run_day || '/' || w.window_start || '/' || coalesce(w.span_start::text, '-') || '/' || coalesce(w.span_end::text, '-'), ' ' order by w.run_day, w.span_start), '-')
    from public._deployment_stat_import_windows() w where w.run_day between p_from and p_to
$f$;

-- ---- 6a. the two helpers ----
select is((select string_agg(t || '=' || coalesce(public._movement_target_status(t), '-'), ' ' order by t)
             from unnest(array['assignment_order', 'on_duty_borrowed', 'request_back_to_duty', 'suspended', 'on_sick_leave', 'awol_unverified', 'resigned', 'deployed']) t),
  'assignment_order=on_duty awol_unverified=awol_unverified deployed=deployed on_duty_borrowed=borrowed on_sick_leave=on_sick_leave request_back_to_duty=- resigned=resigned suspended=suspended',
  'the status map: assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> NULL, every other type itself');
select is(public._movement_target_status(null), null::text, 'the status map of NULL is NULL');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '-') || ' ' || p.proacl::text || ' ' || p.provolatile::text from pg_proc p where p.oid = 'public._movement_target_status(text)'::regprocedure),
  'false - {postgres=X/postgres,service_role=X/postgres} i', 'the status map is a plain IMMUTABLE function (no SET, so the planner can inline it), service_role only');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '-') || ' ' || p.proacl::text || ' ' || p.provolatile::text from pg_proc p where p.oid = 'public._movement_moved_at(uuid,timestamptz,boolean)'::regprocedure),
  'false {search_path=public} {postgres=X/postgres,service_role=X/postgres} s', 'moved_at is SECURITY INVOKER, STABLE, with a pinned search_path, service_role only');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '-') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public._deployment_stat_event_rows(date,date)'::regprocedure),
  'false {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'the expansion keeps SECURITY INVOKER, its pinned search_path and its service_role-only ACL');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '-') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public._deployment_stat_import_windows()'::regprocedure),
  'false {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'the windows function keeps SECURITY INVOKER, its pinned search_path and its service_role-only ACL');
select is((select reloptions::text from pg_class where oid = 'public.v_deployment_stat_events'::regclass), '{security_invoker=true}', 'the events view is still security_invoker');

-- ---- 6b. S1-S3: a filed return spreads exactly like its inferred twin did ----
-- S1 a plain return (filed LIVE).
insert into t_rir select 'a21', pg_temp.aud(pg_temp.g(21), 'on_sick_leave', 'on_duty', '2026-09-15 01:20+00')::text;
insert into t_rir select 'twin21', pg_temp.ev(21);
select is(pg_temp.kk(21) || ' / ' || pg_temp.sp(21), 'r/false / 2026-09-09 2026-09-15 7 10000', 'S1 twin: with only the status flip behind it the return is inferred (key r:), spread over the whole window 9 - 15 Sep');
select lives_ok($$ select pg_temp.imp_ret(pg_temp.p(1), 21, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a21'), '2026-09-15 01:20+00', true) $$, 'S1: the import files the return (live)');
select is(pg_temp.ev(21), (select v from t_rir where k = 'twin21'), 'S1: the filed return spreads exactly like its inferred twin (same days, units, run day, transition)');
select is(pg_temp.kk(21) || ' / ' || pg_temp.nk(21), 'm/true / 1 10000', 'S1: and it is ONE event now keyed by the movement (m:, movement_id set), not also inferred');
select is((select string_agg(distinct e.event_key, ',') from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(21)), 'm:' || pg_temp.p(1)::text, 'S1: the event key is m:<movement id>');

-- S2 a return after an exact leave inside the window (from_day moves to the day after it); filed BACKFILL-style.
select pg_temp.app_mov(pg_temp.p(2), 22, 'on_vacation_leave', 'on_duty', '2026-09-12', '2026-09-12 02:00+00');
select pg_temp.hist(pg_temp.p(2), 'pending', 'acknowledged', '2026-09-12 02:00+00');
insert into t_rir select 'a22', pg_temp.aud(pg_temp.g(22), 'on_vacation_leave', 'on_duty', '2026-09-15 01:21+00')::text;
insert into t_rir select 'twin22', pg_temp.ev(22);
select is(pg_temp.kk(22) || ' / ' || pg_temp.sp(22), 'r/false / 2026-09-13 2026-09-15 3 10000', 'S2 twin: the inferred return after an exact leave on 12 Sep is spread over the days after it (13 - 15 Sep)');
select lives_ok($$ select pg_temp.imp_ret(pg_temp.p(3), 22, 'on_vacation_leave', 'on_duty', (select v::bigint from t_rir where k = 'a22'), '2026-09-15 01:21+00', false) $$, 'S2: the return is filed backfill-style (INSERT audit entry at the wall clock, created_at = the flip)');
select is(pg_temp.ev(22), (select v from t_rir where k = 'twin22'), 'S2: the filed return keeps the twin''s from_day (the day after the guard''s exact leave) and its units');
select is(pg_temp.kk(22), 'm/true', 'S2: and is no longer inferred');

-- S3 a borrowed return (type on_duty_borrowed, target borrowed).
insert into t_rir select 'a23', pg_temp.aud(pg_temp.g(23), 'awol_confirmed', 'borrowed', '2026-09-15 01:22+00')::text;
insert into t_rir select 'twin23', pg_temp.ev(23);
select lives_ok($$ select pg_temp.imp_ret(pg_temp.p(4), 23, 'awol_confirmed', 'borrowed', (select v::bigint from t_rir where k = 'a23'), '2026-09-15 01:22+00', false) $$, 'S3: a return onto borrowed is filed as an on_duty_borrowed order');
select is(pg_temp.ev(23), (select v from t_rir where k = 'twin23'), 'S3: and it spreads exactly like its inferred twin (prior awol_confirmed, target borrowed)');
select is((select e.movement_type || ' ' || e.target_status || ' ' || count(*) from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(23) group by e.movement_type, e.target_status),
  'on_duty_borrowed borrowed 7', 'S3: the rows carry the on_duty_borrowed type and the borrowed target through the shared status map');

-- ---- 6c. S4: the two-minute accounted-for rule on both branches (g17), now on moved_at ----
-- Each guard has one import flip on 15 Sep (09:2x - 09:3x Manila) and an assignment order of the app, filed from the status the flip left, dated
-- 20 Aug (outside the 14-day band of the exact-movement-in rule, so ONLY the two-minute rule can hide the return, as g17 of the spread test).
-- g24 order applied 1 minute after the flip (history entry), return filed BACKFILL-style     -> the order accounts for the flip: counted once (the order)
-- g25 order with NO audit history at all (older than the trigger), reviewed_at 1 minute after -> reviewed_at tier ([F5]): counted once
-- g26 order applied 30 minutes after the flip, but its reviewed_at is 1 minute after          -> moved_at decides, not reviewed_at: the return survives
-- g27 order applied 1 minute after the flip, FLAGGED 3 hours later (re-flag moves reviewed_at) -> still accounts for the flip: counted once
-- g28 order with no history, re-flagged 3 hours later (reviewed_at moved)                     -> the documented limit of the legacy tier: the return survives
-- g29 order applied exactly 2 minutes after the flip -> accounts;  g30 2 min 1 s after -> does not
-- g31 order filed from on_duty (the stale-leave sweep''s shape) -> not the same transition: the return survives
-- g32 on_duty_borrowed order from awol_unverified, flip onto borrowed -> accounts through the status map;  g33 the same order, flip onto on_duty -> does not
create function pg_temp.g17(p_guard int, p_n int, p_flip timestamptz, p_prior text, p_new text, p_ao_type text, p_ao_prior text, p_applied timestamptz, p_reviewed timestamptz,
                            p_history boolean, p_live boolean, p_status text default 'acknowledged') returns void language plpgsql as $f$
declare v_audit bigint;
begin
  v_audit := pg_temp.aud(pg_temp.g(p_guard), p_prior, p_new, p_flip);
  perform pg_temp.app_mov(pg_temp.p(p_n), p_guard, p_ao_type, p_ao_prior, '2026-08-20', p_reviewed, p_status);
  perform pg_temp.hist(pg_temp.p(p_n), 'pending', case when p_history then 'acknowledged' end, p_applied);
  insert into t_rir values ('aud' || p_guard, v_audit::text);
end $f$;
select pg_temp.g17(24, 10, '2026-09-15 01:23:00+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', '2026-09-15 01:24:00+00', '2026-09-15 01:24:00+00', true,  false);
select pg_temp.g17(25, 11, '2026-09-15 01:23:10+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', null,                         '2026-09-15 01:24:10+00', false, true);
select pg_temp.g17(26, 12, '2026-09-15 01:23:20+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', '2026-09-15 01:53:20+00', '2026-09-15 01:24:20+00', true,  true);
select pg_temp.g17(27, 13, '2026-09-15 01:23:30+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', '2026-09-15 01:24:30+00', '2026-09-15 04:23:30+00', true,  true, 'flagged');
select pg_temp.hist(pg_temp.p(13), 'acknowledged', 'flagged', '2026-09-15 04:23:30+00', true);
select pg_temp.g17(28, 14, '2026-09-15 01:23:40+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', null,                         '2026-09-15 04:23:40+00', false, true, 'flagged');
select pg_temp.g17(29, 15, '2026-09-15 01:23:50+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', '2026-09-15 01:25:50+00', '2026-09-15 01:25:50+00', true,  true);
select pg_temp.g17(30, 16, '2026-09-15 01:24:00+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', '2026-09-15 01:26:01+00', '2026-09-15 01:26:01+00', true,  true);
select pg_temp.g17(31, 17, '2026-09-15 01:24:10+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_duty',       '2026-09-15 01:25:10+00', '2026-09-15 01:25:10+00', true,  true);
select pg_temp.g17(32, 18, '2026-09-15 01:24:20+00', 'awol_unverified', 'borrowed', 'on_duty_borrowed', 'awol_unverified', '2026-09-15 01:25:20+00', '2026-09-15 01:25:20+00', true, true);
select pg_temp.g17(33, 19, '2026-09-15 01:24:30+00', 'awol_unverified', 'on_duty', 'on_duty_borrowed', 'awol_unverified', '2026-09-15 01:25:30+00', '2026-09-15 01:25:30+00', true, true);
-- the inferred twin of every guard first: what the expansion says with only the flip and the order behind it
insert into t_rir select 'tw' || n, pg_temp.ev(n) from generate_series(24, 33) n;
select is(pg_temp.nk(24) || ' / ' || pg_temp.kk(24), '1 10000 / m/true', 'S4 twin g24: the inferred return is hidden by the order applied a minute after it: the guard has one movement-in (the order, exact on 20 Aug)');
select is(pg_temp.nk(26) || ' / ' || pg_temp.kk(26), '2 20000 / m/true,r/false', 'S4 twin g26: an order applied 30 minutes after the flip does not account for it: two movement-ins (the order and the inferred return)');
-- now the import files the returns
select pg_temp.imp_ret(pg_temp.p(20 + (n - 24)), n, case when n in (32, 33) then 'awol_unverified' else 'on_sick_leave' end,
                       case when n = 32 then 'borrowed' else 'on_duty' end, (select v::bigint from t_rir where k = 'aud' || n),
                       (select a.changed_at from public.employees_status_audit a where a.id = (select v::bigint from t_rir where k = 'aud' || n)), n <> 24)
  from generate_series(24, 33) n;
select is((select count(*)::int from public.roster_import_movements where status_audit_id is not null and movement_id in (select pg_temp.p(20 + n) from generate_series(0, 9) n)), 10,
  'S4 fixture: the import filed ten returns, each linked to its flip');
select is(pg_temp.ev(24), (select v from t_rir where k = 'tw24'), 'S4 g17 FILED (backfill-style): the order applied 1 minute after the flip still hides the filed return: the same rows as the twin, counted once');
select is(pg_temp.nk(24) || ' / ' || pg_temp.kk(24), '1 10000 / m/true', 'S4 g24: one movement-in, the order');
select is(pg_temp.ev(25), (select v from t_rir where k = 'tw25'), 'S4 [F5] g25: an order with no audit history is matched on reviewed_at: it still hides the filed return (same rows as the twin)');
select is(pg_temp.nk(25), '1 10000', 'S4 g25: counted once');
select is(pg_temp.ev(26), (select v from t_rir where k = 'tw26'), 'S4 g26: the order was applied 30 minutes after the flip, so its coincidental reviewed_at changes nothing: the filed return survives, spread like its twin');
select is(pg_temp.nk(26) || ' / ' || pg_temp.kk(26), '2 20000 / m/true', 'S4 g26: two movement-ins (the order, the filed return), both movement events');
select is(pg_temp.ev(27), (select v from t_rir where k = 'tw27'), 'S4 g27: a re-flag 3 hours later moved reviewed_at but not the moment the order was applied: it still accounts for the flip');
select is(pg_temp.nk(27), '1 10000', 'S4 g27: counted once');
select is(pg_temp.ev(28), (select v from t_rir where k = 'tw28'), 'S4 [F5] g28: a pre-trigger order re-flagged 3 hours later no longer matches by reviewed_at (documented limit): the filed return survives, as its twin');
select is(pg_temp.nk(28), '2 20000', 'S4 g28: two movement-ins');
select is(pg_temp.ev(29), (select v from t_rir where k = 'tw29'), 'S4 g29: an order applied exactly 2 minutes after the flip accounts for it (inclusive bound)');
select is(pg_temp.nk(29), '1 10000', 'S4 g29: counted once');
select is(pg_temp.ev(30), (select v from t_rir where k = 'tw30'), 'S4 g30: an order applied 2 minutes 1 second after the flip does not');
select is(pg_temp.nk(30), '2 20000', 'S4 g30: two movement-ins');
select is(pg_temp.ev(31), (select v from t_rir where k = 'tw31'), 'S4 g31: an order filed from on_duty (not from the status the flip left) never accounts for it: the filed return survives');
select is(pg_temp.nk(31), '2 20000', 'S4 g31: two movement-ins');
select is(pg_temp.ev(32), (select v from t_rir where k = 'tw32'), 'S4 g32: an on_duty_borrowed order from the status the flip left accounts for a flip onto borrowed (shared status map): the filed return is hidden');
select is(pg_temp.nk(32), '1 10000', 'S4 g32: counted once');
select is(pg_temp.ev(33), (select v from t_rir where k = 'tw33'), 'S4 g33: the same order does not account for a flip onto on_duty (it moves the guard to borrowed): the filed return survives');
select is(pg_temp.nk(33), '2 20000', 'S4 g33: two movement-ins');

-- ---- 6c2. S4b [F5] tier (c): "applied and never moved INTO an applied state", not "no audit history at all" ----
-- A movement older than the audit trigger (2026-05-13) that a person later EDITS (notes only) gets audit entries from then on, none of them an
-- application. It must keep accounting for its flip by reviewed_at (the old rule said "any history at all = accounts for nothing").
-- g60 pre-trigger order (acknowledged, no history), reviewed_at 1 minute after the flip, then a real NOTES-ONLY edit -> still accounts: counted once
-- g61 the same order, then a real RE-FLAG 3 hours later (reviewed_at re-stamped, applied -> applied)                  -> the documented limit: the return survives
select pg_temp.g17(60, 80, '2026-09-15 01:25:00+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', null, '2026-09-15 01:26:00+00', false, true);
select pg_temp.g17(61, 81, '2026-09-15 01:25:10+00', 'on_sick_leave', 'on_duty', 'assignment_order', 'on_sick_leave', null, '2026-09-15 01:26:10+00', false, true);
insert into t_rir select 'tw60', pg_temp.ev(60);
select is(pg_temp.nk(60), '1 10000', 'S4b twin g60: the pre-trigger order (no history) hides the inferred return by reviewed_at: one movement-in');
update public.guard_movement_reports set notes = 'edited by a person (pgTAP S4b)' where id = pg_temp.p(80);
update public.guard_movement_reports set review_status = 'flagged', reviewed_at = '2026-09-15 04:25:10+00' where id = pg_temp.p(81);
select is((select count(*)::int from public.guard_movement_audit a where a.movement_id = pg_temp.p(80) and a.op = 'update' and a.old_row ->> 'review_status' = a.new_row ->> 'review_status'),
  1, 'S4b fixture: the notes-only edit wrote an audit entry that is NOT an application (applied -> applied)');
select pg_temp.imp_ret(pg_temp.p(90), 60, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'aud60'),
                       (select a.changed_at from public.employees_status_audit a where a.id = (select v::bigint from t_rir where k = 'aud60')), true);
select pg_temp.imp_ret(pg_temp.p(91), 61, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'aud61'),
                       (select a.changed_at from public.employees_status_audit a where a.id = (select v::bigint from t_rir where k = 'aud61')), true);
select is(pg_temp.ev(60), (select v from t_rir where k = 'tw60'), 'S4b g60: after a notes-only edit the order has audit history but no applying entry, and STILL hides the filed return by reviewed_at (same rows as the twin)');
select is(pg_temp.nk(60), '1 10000', 'S4b g60: counted once');
select is(pg_temp.nk(61), '2 20000', 'S4b g61: a real re-flag re-stamped reviewed_at 3 hours later, so the order no longer matches the flip (documented limit of tier c): the filed return survives');

-- ---- 6d. S5 [R1]: two returns of one guard filed less than two minutes apart never hide each other ----
insert into t_rir select 'a34_1', pg_temp.aud(pg_temp.g(34), 'on_sick_leave', 'on_duty', '2026-09-15 01:30:00+00')::text;
select pg_temp.aud(pg_temp.g(34), 'on_duty', 'on_sick_leave', '2026-09-15 01:30:40+00');
insert into t_rir select 'a34_2', pg_temp.aud(pg_temp.g(34), 'on_sick_leave', 'on_duty', '2026-09-15 01:31:30+00')::text;
insert into t_rir select 'twin34', pg_temp.ev(34);
select is(pg_temp.nk(34), '2 20000', 'S5 twin: two leave/return cycles inside 90 seconds are two inferred returns');
select pg_temp.imp_ret(pg_temp.p(40), 34, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a34_1'), '2026-09-15 01:30:00+00', true);
select pg_temp.imp_ret(pg_temp.p(41), 34, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a34_2'), '2026-09-15 01:31:30+00', true);
select is(pg_temp.nk(34) || ' / ' || pg_temp.kk(34), '2 20000 / m/true', 'S5 [R1]: both filed returns survive: a filed return is never another''s suppressor, even with the same transition 90 seconds apart');
select is(pg_temp.ev(34), (select v from t_rir where k = 'twin34'), 'S5 [R1]: and they spread exactly like the two inferred ones');

-- ---- 6e. S6 / S7: a cancelled filed return counts nothing and is not re-inferred; a re-dated one is exact ----
insert into t_rir select 'a35', pg_temp.aud(pg_temp.g(35), 'on_sick_leave', 'on_duty', '2026-09-15 01:33:00+00')::text;
select pg_temp.imp_ret(pg_temp.p(42), 35, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a35'), '2026-09-15 01:33:00+00', true);
select is(pg_temp.nk(35), '1 10000', 'S6 fixture: the filed return counts before it is cancelled');
set local role service_role;
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.p(42);
reset role;
select is(pg_temp.ev(35), '-', 'S6: cancelled by the service role, the filed return counts nothing and its status flip is NOT inferred again (the link drops it unconditionally)');
select is((select count(*)::int from public.roster_import_movements where movement_id = pg_temp.p(42) and status_audit_id = (select v::bigint from t_rir where k = 'a35')), 1,
  'S6: the provenance row still links the cancelled movement to its flip');

insert into t_rir select 'a36', pg_temp.aud(pg_temp.g(36), 'on_sick_leave', 'on_duty', '2026-09-15 01:34:00+00')::text;
select pg_temp.imp_ret(pg_temp.p(43), 36, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a36'), '2026-09-15 01:34:00+00', true);
select is(pg_temp.sp(36), '2026-09-09 2026-09-15 7 10000', 'S7 fixture: before it is re-dated the filed return is spread over the window');
update public.guard_movement_reports set effective_date = '2026-09-12' where id = pg_temp.p(43);
select is(pg_temp.ev(36), '2026-09-12:10000:false:-:on_sick_leave>on_duty', 'S7: a person re-dating the filed return makes it an exact movement-in on its new date, counted once (no spread, no inferred twin)');
select is((select string_agg(distinct e.event_source || ' ' || e.event_key, ',') from public._deployment_stat_event_rows(null, null) e where e.guard_id = pg_temp.g(36)), 'movement m:' || pg_temp.p(43)::text,
  'S7: it is a movement event keyed m:<movement>, like any exact movement-in');

-- ---- 6f. S8: failed-run adoption ----
-- A run on 22 Sep FAILED; its chunk filed a return (guard 37) and the guard 38 flip is the unfiled twin. No successful run on or after the 22nd yet.
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values (950003, '2026-09-22', '2026-09-22 01:00+00', '2026-09-22 02:00+00', false);
insert into t_rir select 'a37', pg_temp.aud(pg_temp.g(37), 'on_vacation_leave', 'on_duty', '2026-09-22 01:20+00')::text;
insert into t_rir select 'a38', pg_temp.aud(pg_temp.g(38), 'on_vacation_leave', 'on_duty', '2026-09-22 01:20+00')::text;
select pg_temp.imp_ret(pg_temp.p(44), 37, 'on_vacation_leave', 'on_duty', (select v::bigint from t_rir where k = 'a37'), '2026-09-22 01:20+00', true);
select is((select r.run_id::text || ' ' || (not r.ok)::text from public.roster_import_movements m join public.roster_import_runs r on r.run_id = m.run_id where m.movement_id = pg_temp.p(44)), '950003 true',
  'S8 fixture: the filed return is linked to the run that failed');
select is(pg_temp.ev(37) || ' / ' || pg_temp.ev(38), '- / -', 'S8: while no successful run follows, the failed run''s filed return counts nothing yet, exactly like the unfiled twin (pending, not exact)');
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (950004, '2026-09-29', '2026-09-29 01:00+00', '2026-09-29 02:00+00');
select is(pg_temp.sp(37), '2026-09-16 2026-09-29 14 10000', 'S8: once the retry on 29 Sep has run, the failed run''s filed return is adopted by it and spread over the whole gap since the last successful run (16 - 29 Sep)');
select is(pg_temp.ev(37), pg_temp.ev(38), 'S8: and exactly like its inferred twin of the same failed run');
select is(pg_temp.kk(37) || ' ' || pg_temp.kk(38), 'm/true r/false', 'S8: the filed one is a movement event, the twin an inferred one');

-- ---- 6g. S9: an unfiled return (no detachment, nothing filed) is still inferred next to filed ones ----
insert into t_rir select 'a39', pg_temp.aud(pg_temp.g(39), 'suspended', 'on_duty', '2026-09-15 01:35:00+00')::text;
select is(pg_temp.kk(39) || ' / ' || pg_temp.sp(39), 'r/false / 2026-09-09 2026-09-15 7 10000', 'S9: a status flip nobody filed (a guard with no detachment) is inferred, spread over the window, as before');

-- ---- 6h. S10: moved_at ----
-- import out-movement filed LIVE (INSERT entry = created_at): the moment is what it always was
select pg_temp.imp_out(pg_temp.p(50), 40, 'suspended', '2026-09-14 01:30:00+00', true);
select is(public._movement_moved_at(pg_temp.p(50), '2026-09-14 01:30:00+00', true), '2026-09-14 01:30:00+00'::timestamptz,
  'S10: a live import out-movement keeps its moment: the INSERT entry, equal to created_at');
select is((select max(a.changed_at) from public.guard_movement_audit a where a.movement_id = pg_temp.p(50) and a.op = 'insert'), '2026-09-14 01:30:00+00'::timestamptz, 'S10 fixture: its INSERT entry is at created_at');
-- import row filed BACKFILL-style: the INSERT entry is the wall clock, created_at the historical moment
select pg_temp.imp_out(pg_temp.p(51), 41, 'suspended', '2026-09-14 01:31:00+00', false);
select is(public._movement_moved_at(pg_temp.p(51), '2026-09-14 01:31:00+00', true), '2026-09-14 01:31:00+00'::timestamptz,
  'S10: a backfilled import row is applied at its created_at, NOT at the INSERT entry (the backfill time)');
select ok((select a.changed_at from public.guard_movement_audit a where a.movement_id = pg_temp.p(51) and a.op = 'insert') >= now(), 'S10 fixture: its INSERT entry is the wall clock');
-- a later non-applied -> applied UPDATE entry of an import row still wins
select pg_temp.hist(pg_temp.p(51), 'pending', 'acknowledged', '2026-09-14 05:00:00+00', true);
select is(public._movement_moved_at(pg_temp.p(51), '2026-09-14 01:31:00+00', true), '2026-09-14 05:00:00+00'::timestamptz, 'S10: a later non-applied -> applied UPDATE entry of an import row still wins');
select pg_temp.hist(pg_temp.p(51), 'acknowledged', 'flagged', '2026-09-14 09:00:00+00', true);
select is(public._movement_moved_at(pg_temp.p(51), '2026-09-14 01:31:00+00', true), '2026-09-14 05:00:00+00'::timestamptz, 'S10: a re-flag (applied -> applied) is not an application: the moment stays');
-- app rows: unchanged
select pg_temp.app_mov(pg_temp.p(52), 42, 'on_sick_leave', 'on_duty', '2026-09-14', '2026-09-14 02:00+00');
select pg_temp.hist(pg_temp.p(52), null, null, null);
insert into public.guard_movement_audit (movement_id, op, changed_at, new_row) values (pg_temp.p(52), 'insert', '2026-09-14 02:00+00', jsonb_build_object('review_status', 'acknowledged'));
select is(public._movement_moved_at(pg_temp.p(52), '2026-09-01 00:00+00', false), '2026-09-14 02:00:00+00'::timestamptz, 'S10: an app movement filed already applied is applied at its INSERT entry (unchanged)');
select is(public._movement_moved_at(pg_temp.p(52), '2026-09-14 03:00+00', true), '2026-09-14 03:00:00+00'::timestamptz, 'S10: the INSERT entry of an import-filed movement is not read: its moment is the created_at it is given, not the entry at 02:00');
select pg_temp.hist(pg_temp.p(52), null, null, null);
select is(public._movement_moved_at(pg_temp.p(52), '2026-09-14 02:00+00', false), null::timestamptz, 'S10: an app movement with no audit entry has no known moment (NULL)');
select is(public._movement_moved_at(pg_temp.p(52), '2026-09-14 02:00+00', true), '2026-09-14 02:00:00+00'::timestamptz, 'S10: an import-filed movement with no entry at all is applied at its created_at');

-- ---- 6i. S11: D4, the day an awol_unverified is counted on stops following reviewed_at ----
select pg_temp.app_mov(pg_temp.p(53), 43, 'awol_unverified', 'on_duty', '2026-09-05', '2026-09-14 05:00+00', 'flagged');
select pg_temp.hist(pg_temp.p(53), 'pending', 'acknowledged', '2026-09-10 03:00+00');
select pg_temp.hist(pg_temp.p(53), 'acknowledged', 'flagged', '2026-09-14 05:00+00', true);
select is((select e.stat_day from public.v_deployment_stat_events e where e.movement_id = pg_temp.p(53)), '2026-09-10'::date,
  'S11: an app awol_unverified without a return date counts on the day it was applied (10 Sep); the re-flag on the 14th (reviewed_at moved) does not move it');
select pg_temp.app_mov(pg_temp.p(54), 44, 'awol_unverified', 'on_duty', '2026-09-05', '2026-09-12 02:00+00');
select pg_temp.hist(pg_temp.p(54), null, null, null);
select is((select e.stat_day from public.v_deployment_stat_events e where e.movement_id = pg_temp.p(54)), '2026-09-12'::date, 'S11: with no known moment it falls back to the reviewed_at day');
select pg_temp.app_mov(pg_temp.p(55), 45, 'awol_unverified', 'on_duty', '2026-09-05', null);
select pg_temp.hist(pg_temp.p(55), null, null, null);
select is((select e.stat_day from public.v_deployment_stat_events e where e.movement_id = pg_temp.p(55)), '2026-09-05'::date, 'S11: with neither a moment nor a review time it falls back to effective_date');
select pg_temp.app_mov(pg_temp.p(56), 46, 'awol_unverified', 'on_duty', '2026-09-05', '2026-09-14 05:00+00', 'acknowledged', '2026-09-07');
select pg_temp.hist(pg_temp.p(56), 'pending', 'acknowledged', '2026-09-10 03:00+00');
select is((select e.stat_day from public.v_deployment_stat_events e where e.movement_id = pg_temp.p(56)), '2026-09-08'::date, 'S11: a return date still wins: expected_return + 1');

-- ---- 6j. S13 [C5]: an orphan run (no run record): filed returns never widen its span ----
-- 6 Oct has no run record. Two import leaves at 11:00 and 11:20 Manila build the implicit span 10:00 - 12:20 Manila (02:00 - 04:20 UTC).
select pg_temp.imp_out(pg_temp.p(60), 47, 'suspended', '2026-10-06 03:00+00');
select pg_temp.imp_out(pg_temp.p(61), 48, 'suspended', '2026-10-06 03:20+00');
insert into t_rir select 'a49', pg_temp.aud(pg_temp.g(49), 'on_sick_leave', 'on_duty', '2026-10-06 03:50+00')::text;   -- inside the span
insert into t_rir select 'a50', pg_temp.aud(pg_temp.g(50), 'on_sick_leave', 'on_duty', '2026-10-06 04:10+00')::text;   -- inside, 10 minutes before its end
insert into t_rir select 'a51', pg_temp.aud(pg_temp.g(51), 'on_sick_leave', 'on_duty', '2026-10-06 05:00+00')::text;   -- 40 minutes beyond the span: not a run return
insert into t_rir select 'orph_win', pg_temp.win('2026-10-01', '2026-10-12');
insert into t_rir select 'orph_ev', pg_temp.ev(49) || ' | ' || pg_temp.ev(50) || ' | ' || pg_temp.ev(51);
select is((select v from t_rir where k = 'orph_win'), '2026-10-06/2026-09-30/2026-10-06 02:00:00+00/2026-10-06 04:20:00+00', 'S13 twin: the orphan run''s span is min..max created_at +/- 60 minutes, its window 30 Sep - 6 Oct');
select is(pg_temp.sp(49) || ' / ' || pg_temp.sp(50) || ' / ' || pg_temp.sp(51), '2026-09-30 2026-10-06 7 10000 / 2026-09-30 2026-10-06 7 10000 / - - 0 0', 'S13 twin: the two flips inside the span are inferred; the one 40 minutes past it is not a run return');
select pg_temp.imp_ret(pg_temp.p(62), 49, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a49'), '2026-10-06 03:50+00', false);
select pg_temp.imp_ret(pg_temp.p(63), 50, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a50'), '2026-10-06 04:10+00', true);
select is(pg_temp.win('2026-10-01', '2026-10-12'), (select v from t_rir where k = 'orph_win'), 'S13 [C5]: filing the returns changes no span, run day or window (the span still ends at 04:20 UTC)');
select is((select count(*)::int from public.roster_import_movements where movement_id in (pg_temp.p(62), pg_temp.p(63)) and run_id is null and status_audit_id is not null), 2, 'S13 fixture: both returns are provenance rows with no run (an orphan run) and a link');
select is(pg_temp.ev(49) || ' | ' || pg_temp.ev(50) || ' | ' || pg_temp.ev(51), (select v from t_rir where k = 'orph_ev'), 'S13 [C5]: the filed returns spread like their twins and the flip 40 minutes beyond the span is STILL not pulled in by a widened span');
select is(pg_temp.kk(49) || ' ' || pg_temp.kk(50) || ' ' || pg_temp.kk(51), 'm/true m/true -', 'S13: the filed ones are movement events; guard 51''s flip stays uncounted');

-- ---- 6k. S14 [R2]: an orphan run that crosses Manila midnight ----
-- The span of the 13th (leave 23:30 Manila) contains a return at 00:20 Manila on the 14th. The recorder files that return with run_day 14 (the Manila date
-- of created_at), but its twin is the 13th''s. The days, spans and windows must not change, and the return keeps the 13th. Filed LIVE (13 Oct), then BACKFILL-style (20 Oct).
select pg_temp.imp_out(pg_temp.p(64), 52, 'suspended', '2026-10-13 15:30+00');
insert into t_rir select 'a53', pg_temp.aud(pg_temp.g(53), 'on_sick_leave', 'on_duty', '2026-10-13 16:20+00')::text;
insert into t_rir select 'mid_win1', pg_temp.win('2026-10-07', '2026-10-19');
insert into t_rir select 'mid_ev1', pg_temp.ev(53);
select is(pg_temp.ev(53), '2026-10-07:1429:true:2026-10-13:on_sick_leave>on_duty 2026-10-08:1429:true:2026-10-13:on_sick_leave>on_duty 2026-10-09:1429:true:2026-10-13:on_sick_leave>on_duty '
                       || '2026-10-10:1429:true:2026-10-13:on_sick_leave>on_duty 2026-10-11:1428:true:2026-10-13:on_sick_leave>on_duty 2026-10-12:1428:true:2026-10-13:on_sick_leave>on_duty 2026-10-13:1428:true:2026-10-13:on_sick_leave>on_duty',
  'S14 twin: the return 00:20 Manila on the 14th belongs to the 13th (its span), window 7 - 13 Oct');
select pg_temp.imp_ret(pg_temp.p(65), 53, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a53'), '2026-10-13 16:20+00', true);
select is((select m.run_day::text from public.roster_import_movements m where m.movement_id = pg_temp.p(65)), '2026-10-14', 'S14 fixture: the recorder gave the filed return run_day 14 Oct (Manila date of created_at)');
select is(pg_temp.win('2026-10-07', '2026-10-19'), (select v from t_rir where k = 'mid_win1'), 'S14 [R2]: the 14th did not become a run day: spans, days and windows are identical after filing live');
select is(pg_temp.ev(53), (select v from t_rir where k = 'mid_ev1'), 'S14 [R2]: and the filed return is placed exactly like its twin, on the 13th (not the provenance day)');

select pg_temp.imp_out(pg_temp.p(66), 54, 'suspended', '2026-10-20 15:30+00');
insert into t_rir select 'a55', pg_temp.aud(pg_temp.g(55), 'on_sick_leave', 'on_duty', '2026-10-20 16:20+00')::text;
insert into t_rir select 'mid_win2', pg_temp.win('2026-10-14', '2026-10-26');
insert into t_rir select 'mid_ev2', pg_temp.ev(55);
select pg_temp.imp_ret(pg_temp.p(67), 55, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a55'), '2026-10-20 16:20+00', false);
select is(pg_temp.win('2026-10-14', '2026-10-26'), (select v from t_rir where k = 'mid_win2'), 'S14 [R2]: the same by a backfill-style insert (INSERT entry at the wall clock): spans, days and windows identical');
select is(pg_temp.ev(55), (select v from t_rir where k = 'mid_ev2'), 'S14 [R2]: and the filed return keeps the twin''s run day (20 Oct) and window');

-- ---- 6l. S15 [F2] / S16: returns no span places are exact ----
-- 27 Oct: an orphan run that filed only returns (no out-movement, so no span, no run day, no window)
insert into t_rir select 'a56', pg_temp.aud(pg_temp.g(56), 'on_sick_leave', 'on_duty', '2026-10-27 03:00+00')::text;
insert into t_rir select 'a57', pg_temp.aud(pg_temp.g(57), 'suspended', 'borrowed', '2026-10-27 03:30+00')::text;
insert into t_rir select 'f2_win', pg_temp.win('2026-10-20', '2026-11-30');
select is(pg_temp.ev(56) || ' | ' || pg_temp.ev(57), '- | -', 'S15 twin: with no span, nothing infers these two flips (they are in no run window)');
select pg_temp.imp_ret(pg_temp.p(68), 56, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a56'), '2026-10-27 03:00+00', true);
select pg_temp.imp_ret(pg_temp.p(69), 57, 'suspended', 'borrowed', (select v::bigint from t_rir where k = 'a57'), '2026-10-27 03:30+00', false);
select is(pg_temp.win('2026-10-20', '2026-11-30'), (select v from t_rir where k = 'f2_win'), 'S15 [F2]: the two filed returns create no run day, span or window');
select is(pg_temp.ev(56) || ' | ' || pg_temp.ev(57), '2026-10-27:10000:false:-:on_sick_leave>on_duty | 2026-10-27:10000:false:-:suspended>borrowed',
  'S15 [F2]: each counts once, exactly, on its effective_date (a real acknowledged row is not lost)');
select is((select string_agg(distinct e.event_source || '/' || e.estimated::text, ',') from public._deployment_stat_event_rows(null, null) e where e.guard_id in (pg_temp.g(56), pg_temp.g(57))), 'movement/false',
  'S15 [F2]: as movement events, not estimates');
-- S16: a filed return whose status audit row was deleted (ON DELETE SET NULL) can no longer be placed by a span: exact, and not inferred
insert into t_rir select 'a58', pg_temp.aud(pg_temp.g(58), 'on_sick_leave', 'on_duty', '2026-10-27 04:00+00')::text;
select pg_temp.imp_ret(pg_temp.p(70), 58, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a58'), '2026-10-27 04:00+00', true);
delete from public.employees_status_audit where id = (select v::bigint from t_rir where k = 'a58');
select is(pg_temp.ev(58), '2026-10-27:10000:false:-:on_sick_leave>on_duty', 'S16: a return whose link was cleared (audit row deleted) is exact on its effective_date, never lost');

-- S7b: a filed return re-dated FAR from its flip (outside the 14-day band of the same-cycle dedup) is still counted once, as an exact movement-in
insert into t_rir select 'a59', pg_temp.aud(pg_temp.g(59), 'on_sick_leave', 'on_duty', '2026-09-15 01:36:00+00')::text;
select pg_temp.imp_ret(pg_temp.p(71), 59, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a59'), '2026-09-15 01:36:00+00', true);
update public.guard_movement_reports set effective_date = '2026-08-20' where id = pg_temp.p(71);
select is(pg_temp.ev(59) || ' / ' || pg_temp.nk(59), '2026-08-20:10000:false:-:on_sick_leave>on_duty / 1 10000',
  'S7b: re-dated 26 days before its flip (outside the dedup band) the filed return is still ONE exact movement-in: it is neither spread as well nor inferred');

-- ---- 6l2. S17 [R1-B3]: an UNFINISHED run's span follows its last sign of life, like the recorder and begin_roster_import_run() ----
-- Run A (3 Nov) starts 00:00 UTC, keeps touching until 07:00, files a return at 07:00 and never gets its finish call; run B starts at 08:00 and finishes
-- at 09:00 the same day, so it adopts A. The recorder and begin keep an unfinished run alive until 6 hours after its last touch (13:00 UTC), so the span
-- of A must reach 13:00 too: the old cap (start + 6 h = 06:00) left the 07:00 return in no span (no run day, "unsettled") although B adopted A.
-- g62's flip is at 07:00 (the last touch itself); g63's is at 13:01, a minute past the end of the extended span, and stays out. The previous run day is
-- 27 Oct (the return of S16 lost its link, so its provenance row stands as an implicit-span run day), so the window of 3 Nov is 28 Oct - 3 Nov (7 days).
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at) overriding system value values
  (950010, '2026-11-03', '2026-11-03 00:00+00', '2026-11-03 07:00+00');
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (950011, '2026-11-03', '2026-11-03 08:00+00', '2026-11-03 09:00+00');
insert into t_rir select 'a62', pg_temp.aud(pg_temp.g(62), 'on_sick_leave', 'on_duty', '2026-11-03 07:00+00')::text;
insert into t_rir select 'a63', pg_temp.aud(pg_temp.g(63), 'on_sick_leave', 'on_duty', '2026-11-03 13:01+00')::text;
select is(pg_temp.win('2026-11-03', '2026-11-03'),
  '2026-11-03/2026-10-28/2026-11-03 00:00:00+00/2026-11-03 13:00:00+00 2026-11-03/2026-10-28/2026-11-03 08:00:00+00/2026-11-03 09:00:00+00',
  'S17: the unfinished run spans start .. 6 h after its last touch (13:00), adopted by the 3 Nov run that finished; the finished run spans its own hour');
insert into t_rir select 'tw62', pg_temp.ev(62);
select is(pg_temp.sp(62) || ' / ' || pg_temp.kk(62), '2026-10-28 2026-11-03 7 10000 / r/false',
  'S17 twin: the flip at 07:00 (past start + 6 h, within the heartbeat span) is inferred and spread over the whole window 28 Oct - 3 Nov');
select is(pg_temp.sp(63), '- - 0 0', 'S17: a flip at 13:01, past 6 h after the last touch and after run B, is in no span: not a run return');
select pg_temp.imp_ret(pg_temp.p(92), 62, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'a62'), '2026-11-03 07:00+00', true);
select is((select m.run_id::text from public.roster_import_movements m where m.movement_id = pg_temp.p(92)), '950010',
  'S17 fixture: the recorder linked the filed return to the unfinished run (its idle rule, the one the span must agree with)');
select is(pg_temp.ev(62), (select v from t_rir where k = 'tw62'), 'S17: the filed return is placed on the 3 Nov run day and spread over its window, exactly like its inferred twin');
select is(pg_temp.kk(62) || ' / ' || pg_temp.nk(62), 'm/true / 1 10000', 'S17: and counted once, as a movement event');
select ok(pg_temp.ev(62) like '%:true:2026-11-03:on_sick_leave>on_duty%', 'S17: it is an estimate attached to the 3 Nov run day (import_run_day), not an exact movement-in with no run day');

-- ---- 6m. grants of the new helpers ----
select ok(not has_function_privilege('anon', 'public._movement_target_status(text)', 'EXECUTE') and not has_function_privilege('authenticated', 'public._movement_target_status(text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public._movement_target_status(text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public._movement_moved_at(uuid,timestamptz,boolean)', 'EXECUTE') and not has_function_privilege('authenticated', 'public._movement_moved_at(uuid,timestamptz,boolean)', 'EXECUTE')
          and has_function_privilege('service_role', 'public._movement_moved_at(uuid,timestamptz,boolean)', 'EXECUTE'), 'both helpers: EXECUTE for service_role only (nothing for PUBLIC, anon, authenticated)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public._movement_moved_at(gen_random_uuid(), now(), false) $$, '42501', null, 'a signed-in session cannot call _movement_moved_at');
select throws_ok($$ select public._movement_target_status('assignment_order') $$, '42501', null, 'a signed-in session cannot call _movement_target_status');
reset role;
select set_config('request.jwt.claims', '', true);   -- claims outlive `reset role`; the lifecycle guard (section 8) reads them, so the privileged connection below must carry none
set local role service_role;
select lives_ok($$ select public._movement_moved_at(gen_random_uuid(), now(), true), public._movement_target_status('assignment_order'), count(*) from public._deployment_stat_event_rows('2026-09-15', '2026-09-15') $$,
  'service_role can call both helpers and the expansion that reads them');
reset role;

-- ===== Part 3 (T3b): the rollup - section 11 batch split, 1e status_change_unfiled attribution, run span columns =====

-- ============================================================================================================
-- 7. compute_deployment_stats: batch_returns / batch_events by TARGET status, 1e by link / moved_at / reviewed_at, run_span_start / _end
--    (T3b: D3 section 11 + [C8]/[R4] 1e, D4, [F5], [X2])
-- ============================================================================================================
-- Real triggers throughout (recorder, guard_movement_audit); fixtures reuse the section-6 helpers. A 1e scenario owns one Manila day (Dec
-- 2026) and the guards it names; the batch / span scenarios own Nov 2026. 1e counts EVERY status flip of the day, so each day below holds
-- exactly the flips its scenario describes.
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'c9c9c9c9-0000-4000-8000-0000000000a1');
delete from public.employees_status_audit;
delete from public.guard_movement_audit;
delete from public.deployment_stat_import_state;
delete from public.deployment_stat_daily;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap', 'rir' || n from generate_series(71, 99) n;

create function pg_temp.q(n int) returns uuid language sql as $f$ select ('c9c9c9c9-0000-4000-8000-0000000008' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.fmt(p_ts timestamptz) returns text language sql as $f$ select coalesce(to_char(p_ts at time zone 'UTC', 'YYYY-MM-DD HH24:MI'), '-') $f$;
-- 1e for one day: recompute the day, then the status_change_unfiled rows as 'dim=count ...' ('total' last)
create function pg_temp.u(p_day date) returns text language plpgsql as $f$
begin
  perform public.compute_deployment_stats(p_day);
  return (select coalesce(string_agg(d.dim || '=' || d.value::int, ' ' order by d.dim), '-')
            from public.deployment_stat_daily d where d.day = p_day and d.source = 'app' and d.metric_key = 'status_change_unfiled');
end $f$;
-- the import state of a day: awaiting run_day window_start batch_events batch_returns span_start span_end
create function pg_temp.st(p_day date) returns text language sql as $f$
  select coalesce(s.awaiting::text || ' ' || coalesce(s.run_day::text, '-') || ' ' || coalesce(s.window_start::text, '-') || ' ' || coalesce(s.batch_events::text, '-') || ' '
                  || coalesce(s.batch_returns::text, '-') || ' ' || pg_temp.fmt(s.run_span_start) || ' ' || pg_temp.fmt(s.run_span_end), 'no row')
    from (select 1) one left join public.deployment_stat_import_state s on s.day = p_day
$f$;

-- ---- 7a. the two new columns and what stayed the same ----
select is((select string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ', ' order by column_name) from information_schema.columns
            where table_schema = 'public' and table_name = 'deployment_stat_import_state' and column_name in ('run_span_start', 'run_span_end')),
  'run_span_end timestamp with time zone YES, run_span_start timestamp with time zone YES', 'deployment_stat_import_state has run_span_start and run_span_end, nullable timestamptz');
select ok(col_description('public.deployment_stat_import_state'::regclass, (select attnum from pg_attribute where attrelid = 'public.deployment_stat_import_state'::regclass and attname = 'run_span_start')) like '%NULL while awaiting%'
          and col_description('public.deployment_stat_import_state'::regclass, (select attnum from pg_attribute where attrelid = 'public.deployment_stat_import_state'::regclass and attname = 'run_span_end')) like '%NULL while awaiting%'
          and col_description('public.deployment_stat_import_state'::regclass, (select attnum from pg_attribute where attrelid = 'public.deployment_stat_import_state'::regclass and attname = 'batch_returns')) like '%inferred%'
          and col_description('public.deployment_stat_import_state'::regclass, (select attnum from pg_attribute where attrelid = 'public.deployment_stat_import_state'::regclass and attname = 'batch_events')) like '%NOT returns%',
  'both span columns are commented, and the batch columns say what they count now (returns filed AND inferred / the other import events)');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '-') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.compute_deployment_stats(date)'::regprocedure),
  'true {search_path=public,lock_timeout=5s} {postgres=X/postgres,service_role=X/postgres}', 'the rollup keeps SECURITY DEFINER, its SETs (search_path = public, plus the 5 s lock_timeout of 20261111100100) and its service_role-only ACL');
select ok(has_column_privilege('authenticated', 'public.deployment_stat_import_state', 'run_span_start', 'SELECT') and has_column_privilege('authenticated', 'public.deployment_stat_import_state', 'run_span_end', 'SELECT')
          and not has_column_privilege('authenticated', 'public.deployment_stat_import_state', 'run_span_start', 'UPDATE') and not has_column_privilege('authenticated', 'public.deployment_stat_import_state', 'run_span_end', 'INSERT')
          and not has_column_privilege('anon', 'public.deployment_stat_import_state', 'run_span_start', 'SELECT')
          and has_column_privilege('service_role', 'public.deployment_stat_import_state', 'run_span_end', 'UPDATE'),
  'the new columns ride the existing grants: SELECT for authenticated, nothing for anon, no session write, service_role writes');

-- ---- 7b. fixtures of the batch split and the spans (Nov 2026; UTC, Manila = UTC+8) ----
-- Runs: 3 Nov and 10 Nov (ok); two FAILED runs adopted by the 17 Nov run (the first starts three days before it, the second ends after it);
-- 24 Nov has NO run row (an orphan span from its movements); 30 Nov is after every run (awaiting).
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (960001, '2026-11-03', '2026-11-03 01:00+00', '2026-11-03 02:00+00', true),
  (960002, '2026-11-10', '2026-11-10 01:00+00', '2026-11-10 02:00+00', true),
  (960003, '2026-11-14', '2026-11-14 01:00+00', '2026-11-14 03:00+00', false),
  (960004, '2026-11-17', '2026-11-17 03:00+00', '2026-11-17 05:00+00', false),
  (960005, '2026-11-17', '2026-11-17 01:00+00', '2026-11-17 02:00+00', true);
-- the 10 Nov run: one out-movement, two FILED returns (a plain one and a borrowed one) and one return nobody filed
select pg_temp.imp_out(pg_temp.q(20), 90, 'on_sick_leave', '2026-11-10 01:20+00', true);
insert into t_rir select 'b91', pg_temp.aud(pg_temp.g(91), 'on_sick_leave', 'on_duty', '2026-11-10 01:25+00')::text;
select pg_temp.imp_ret(pg_temp.q(21), 91, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'b91'), '2026-11-10 01:25+00', true);
insert into t_rir select 'b92', pg_temp.aud(pg_temp.g(92), 'suspended', 'borrowed', '2026-11-10 01:26+00')::text;
select pg_temp.imp_ret(pg_temp.q(22), 92, 'suspended', 'borrowed', (select v::bigint from t_rir where k = 'b92'), '2026-11-10 01:26+00', true);
insert into t_rir select 'b93', pg_temp.aud(pg_temp.g(93), 'on_sick_leave', 'on_duty', '2026-11-10 01:30+00')::text;
-- the 24 Nov orphan: two out-movements, no run record (span = first created_at - 60 min .. last created_at + 60 min)
select pg_temp.imp_out(pg_temp.q(23), 95, 'on_sick_leave', '2026-11-24 03:00+00', true);
select pg_temp.imp_out(pg_temp.q(24), 96, 'suspended', '2026-11-24 03:30+00', true);

-- ---- 7c. section 11: batch_returns = import events whose target is on duty / borrowed (filed + inferred), batch_events = the others ----
select is((select string_agg(k || '=' || n, ' ' order by k)
             from (select CASE WHEN e.target_status IN ('on_duty', 'borrowed') THEN CASE WHEN e.movement_id IS NULL THEN 'inferred' ELSE 'filed' END ELSE 'out' END AS k, count(distinct e.event_key) AS n
                     from public._deployment_stat_event_rows('2026-11-04', '2026-11-10') e where e.import_run_day = '2026-11-10' group by 1) x),
  'filed=2 inferred=1 out=1', 'fixture: the 10 Nov run spreads 1 out-movement, 2 FILED returns (they carry a movement_id) and 1 inferred return');
select lives_ok($$ select public.compute_deployment_stats(d::date) from (values ('2026-10-20'), ('2026-11-04'), ('2026-11-07'), ('2026-11-10'), ('2026-11-16'), ('2026-11-22'), ('2026-11-30')) v(d) $$,
  'the rollup computes the batch / span days');
select is(pg_temp.st('2026-11-07'), 'false 2026-11-10 2026-11-04 1 3 2026-11-10 01:00 2026-11-10 02:00',
  'section 11: batch_events 1 (the out-movement) and batch_returns 3 (the 2 FILED returns + the inferred one), with the run''s span');
select is(pg_temp.st('2026-11-04') || ' / ' || pg_temp.st('2026-11-10'), pg_temp.st('2026-11-07') || ' / ' || pg_temp.st('2026-11-07'),
  'the first and the last day of the window carry the same batch and span as the middle one (the marker describes the run)');

-- ---- 7d. the span columns ----
select is(pg_temp.st('2026-11-16'), 'false 2026-11-17 2026-11-11 0 0 2026-11-14 01:00 2026-11-17 05:00',
  'two FAILED runs adopted by the 17 Nov run count: span start = the earliest start (14 Nov), span end = the latest end (17 Nov 05:00), past the run''s own 02:00');
select is(pg_temp.st('2026-11-22'), 'false 2026-11-24 2026-11-18 2 0 2026-11-24 02:00 2026-11-24 04:30',
  'an ORPHAN run (movements with no run record): the implicit span first created_at - 60 min .. last created_at + 60 min; its 2 out-movements are the batch');
select is(pg_temp.st('2026-11-30'), 'true - - - - - -', 'a day after every run is awaiting: no run day, no batch, no span');
select is(pg_temp.st('2026-10-20'), 'false - - - - - -', 'a day before the first window is covered by no run: not awaiting, no run day, no span');
select is((select count(*)::int || ' of ' || (select count(*)::int from public.deployment_stat_import_state where run_day is not null) from public.deployment_stat_import_state s
             cross join lateral (select min(w.span_start) a, max(w.span_end) b from public._deployment_stat_import_windows() w where w.run_day = s.run_day) x
            where s.run_day is not null and (s.run_span_start is distinct from x.a or s.run_span_end is distinct from x.b)),
  '0 of 5', 'every state row''s span is the min start / max end of _deployment_stat_import_windows() for its run day (the windows the expansion uses)');

-- ---- 7e. an admin-tier session reads the spans; none can write them (the statistics tables are admin-tier only since 20261111100000) ----
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a1';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select to_char(run_span_start at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' ' || to_char(run_span_end at time zone 'UTC', 'YYYY-MM-DD HH24:MI') from public.deployment_stat_import_state where day = '2026-11-16'), '2026-11-14 01:00 2026-11-17 05:00',
  'an active admin reads run_span_start / run_span_end through the existing read policy');
select throws_ok($$ update public.deployment_stat_import_state set run_span_end = now() where day = '2026-11-16' $$, '42501', null, 'a signed-in account cannot write the span');
reset role;
update public.profiles set roles = '{}', status = 'pending' where id = 'c9c9c9c9-0000-4000-8000-0000000000a1';
select set_config('request.jwt.claims', '', true);   -- claims outlive `reset role`; the lifecycle guard (section 8) reads them, so the privileged connection below must carry none

-- ---- 7f. 1e status_change_unfiled: (a) linked by a filed return, (b) applied within 2 min by a non-return movement, (c) no history: reviewed within 2 min ----
-- E1 (a): the flip an import-filed return records is filed by identity; cancelling the return does not change that
insert into t_rir select 'e1', pg_temp.aud(pg_temp.g(72), 'on_sick_leave', 'on_duty', '2026-12-01 03:00+00')::text;
select pg_temp.imp_ret(pg_temp.q(1), 72, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'e1'), '2026-12-01 03:00+00', true);
select is(pg_temp.u('2026-12-01'), 'total=0', 'E1 (a): the flip an import-filed return is linked to is filed (no longer unfiled)');
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.q(1);
select is(pg_temp.u('2026-12-01'), 'total=0', 'E1 (a): and stays filed after the return is cancelled (an exact link, not a time match)');
-- E2: import-filed returns never take part in the time rule
insert into t_rir select 'e2a', pg_temp.aud(pg_temp.g(73), 'on_sick_leave', 'on_duty', '2026-12-02 03:00+00')::text;
select pg_temp.imp_ret(pg_temp.q(2), 73, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'e2a'), '2026-12-02 03:00+00', true);
insert into t_rir select 'e2b', pg_temp.aud(pg_temp.g(73), 'on_duty', 'on_vacation_leave', '2026-12-02 03:01+00', 'c9c9c9c9-0000-4000-8000-0000000000a1')::text;
select is(pg_temp.u('2026-12-02'), 'on_vacation_leave=1 total=1', 'E2: an unrelated manual flip ONE MINUTE after a filed return stays UNFILED (the return does not hide it by time)');
-- E3 (b): an app movement applied (guard_movement_audit) within 2 minutes of the flip; another guard's flip at the same moment is untouched
select pg_temp.app_mov(pg_temp.q(3), 74, 'on_sick_leave', 'on_duty', '2026-12-03', '2026-12-03 03:00+00');
select pg_temp.hist(pg_temp.q(3), 'needs_review', 'acknowledged', '2026-12-03 03:00+00');
insert into t_rir select 'e3a', pg_temp.aud(pg_temp.g(74), 'on_duty', 'on_sick_leave', '2026-12-03 03:00:30+00', 'c9c9c9c9-0000-4000-8000-0000000000a1')::text;
insert into t_rir select 'e3b', pg_temp.aud(pg_temp.g(75), 'on_duty', 'on_vacation_leave', '2026-12-03 03:00:30+00', 'c9c9c9c9-0000-4000-8000-0000000000a1')::text;
select is(pg_temp.u('2026-12-03'), 'on_vacation_leave=1 total=1', 'E3 (b): the flip next to an applied app movement of its guard is filed; a profile edit of another guard stays unfiled');
-- E4 (b): the window is two minutes either side, inclusive
select pg_temp.app_mov(pg_temp.q(4), 76, 'on_sick_leave', 'on_duty', '2026-12-04', '2026-12-04 03:00+00');
select pg_temp.hist(pg_temp.q(4), 'needs_review', 'acknowledged', '2026-12-04 03:00+00');
select pg_temp.app_mov(pg_temp.q(5), 77, 'on_sick_leave', 'on_duty', '2026-12-04', '2026-12-04 03:00+00');
select pg_temp.hist(pg_temp.q(5), 'needs_review', 'acknowledged', '2026-12-04 03:00+00');
insert into t_rir select 'e4a', pg_temp.aud(pg_temp.g(76), 'on_duty', 'on_sick_leave', '2026-12-04 03:02:00+00')::text;   -- +120 s: filed
insert into t_rir select 'e4b', pg_temp.aud(pg_temp.g(76), 'on_sick_leave', 'suspended', '2026-12-04 03:02:01+00')::text;  -- +121 s: unfiled
insert into t_rir select 'e4c', pg_temp.aud(pg_temp.g(77), 'on_duty', 'on_sick_leave', '2026-12-04 02:58:00+00')::text;   -- -120 s: filed
insert into t_rir select 'e4d', pg_temp.aud(pg_temp.g(77), 'on_sick_leave', 'suspended', '2026-12-04 02:57:59+00')::text;  -- -121 s: unfiled
select is(pg_temp.u('2026-12-04'), 'suspended=2 total=2', 'E4 (b): a flip exactly 2 minutes from the apply moment (either side) is filed, one second further is not');
-- E5 (b): a re-flag moves reviewed_at but not moved_at - the filed flip stays filed, and a flip next to the NEW reviewed_at is not hidden
select pg_temp.app_mov(pg_temp.q(6), 78, 'on_sick_leave', 'on_duty', '2026-12-05', '2026-12-05 03:00+00');
select pg_temp.hist(pg_temp.q(6), 'needs_review', 'acknowledged', '2026-12-05 03:00+00');
select pg_temp.app_mov(pg_temp.q(7), 79, 'on_sick_leave', 'on_duty', '2026-12-05', '2026-12-05 03:00+00');
select pg_temp.hist(pg_temp.q(7), 'needs_review', 'acknowledged', '2026-12-05 03:00+00');
insert into t_rir select 'e5a', pg_temp.aud(pg_temp.g(78), 'on_duty', 'on_sick_leave', '2026-12-05 03:00:10+00')::text;
insert into t_rir select 'e5b', pg_temp.aud(pg_temp.g(79), 'on_duty', 'on_sick_leave', '2026-12-05 03:00:10+00')::text;
update public.guard_movement_reports set review_status = 'flagged', reviewed_at = '2026-12-05 06:00+00' where id in (pg_temp.q(6), pg_temp.q(7));   -- the real re-flag: the trigger writes applied -> applied
insert into t_rir select 'e5c', pg_temp.aud(pg_temp.g(79), 'on_sick_leave', 'suspended', '2026-12-05 06:01+00', 'c9c9c9c9-0000-4000-8000-0000000000a1')::text;
select is(pg_temp.u('2026-12-05'), 'suspended=1 total=1', 'E5 (b): after a re-flag the two original flips are still filed, and the flip a minute after the re-stamped reviewed_at is NOT hidden by it');
-- E6 (b): a movement that never applied (still in review) accounts for nothing
select pg_temp.app_mov(pg_temp.q(8), 80, 'on_sick_leave', 'on_duty', '2026-12-06', '2026-12-06 03:00+00', 'needs_review');
insert into t_rir select 'e6', pg_temp.aud(pg_temp.g(80), 'on_duty', 'on_sick_leave', '2026-12-06 03:00:10+00')::text;
select is(pg_temp.u('2026-12-06'), 'on_sick_leave=1 total=1', 'E6 (b): a movement that was never applied (needs_review) does not account for a flip next to it');
-- E7 (b): the import''s OWN out-movement (a provenance row without a link) is applied at its created_at and accounts for the flip, as before
insert into t_rir select 'e7', pg_temp.aud(pg_temp.g(81), 'on_duty', 'on_sick_leave', '2026-12-07 03:00+00')::text;
select pg_temp.imp_out(pg_temp.q(9), 81, 'on_sick_leave', '2026-12-07 03:00+00', true);
select is(pg_temp.u('2026-12-07'), 'total=0', 'E7 (b): an import OUT-movement (provenance row, no status_audit_id) still accounts for the flip it recorded');
-- E8 (c): a movement with NO audit history falls back to reviewed_at, within 2 minutes inclusive
select pg_temp.app_mov(pg_temp.q(10), 82, 'on_sick_leave', 'on_duty', '2026-12-08', '2026-12-08 03:00+00');
select pg_temp.hist(pg_temp.q(10), null, null, null);
select pg_temp.app_mov(pg_temp.q(11), 83, 'on_sick_leave', 'on_duty', '2026-12-08', '2026-12-08 03:00+00');
select pg_temp.hist(pg_temp.q(11), null, null, null);
select pg_temp.app_mov(pg_temp.q(12), 84, 'on_sick_leave', 'on_duty', '2026-12-08', '2026-12-08 03:00+00');
select pg_temp.hist(pg_temp.q(12), null, null, null);
insert into t_rir select 'e8a', pg_temp.aud(pg_temp.g(82), 'on_duty', 'on_sick_leave', '2026-12-08 03:01:00+00')::text;   -- +60 s: filed
insert into t_rir select 'e8b', pg_temp.aud(pg_temp.g(83), 'on_duty', 'on_sick_leave', '2026-12-08 03:02:01+00')::text;   -- +121 s: unfiled
insert into t_rir select 'e8c', pg_temp.aud(pg_temp.g(84), 'on_duty', 'on_sick_leave', '2026-12-08 03:02:00+00')::text;   -- +120 s: filed
select is(pg_temp.u('2026-12-08'), 'on_sick_leave=1 total=1', 'E8 (c): a movement with no audit history accounts for a flip by reviewed_at (2 minutes, inclusive)');
-- E9 (c), the documented limitation: no immutable apply moment exists for such a movement, so a re-stamped reviewed_at can toggle the flip
select pg_temp.app_mov(pg_temp.q(13), 85, 'on_sick_leave', 'on_duty', '2026-12-09', '2026-12-09 03:00+00');
select pg_temp.hist(pg_temp.q(13), null, null, null);
insert into t_rir select 'e9a', pg_temp.aud(pg_temp.g(85), 'on_duty', 'on_sick_leave', '2026-12-09 03:00:30+00')::text;
select is(pg_temp.u('2026-12-09'), 'total=0', 'E9 (c): a pre-trigger movement (no history) accounts for the flip next to its reviewed_at');
update public.guard_movement_reports set reviewed_at = '2026-12-09 06:00+00' where id = pg_temp.q(13);   -- the audit trigger writes an entry (acknowledged -> acknowledged): history, but no applying entry
insert into t_rir select 'e9b', pg_temp.aud(pg_temp.g(85), 'on_sick_leave', 'suspended', '2026-12-09 06:00:30+00')::text;
select is(pg_temp.u('2026-12-09'), 'on_sick_leave=1 total=1', 'E9 (c) documented limitation: re-stamped (the write gave it audit history but no applying entry), the movement hides the flip near its NEW reviewed_at and no longer the original one (it toggles)');
-- E10 (c): a real re-flag writes an audit entry (applied -> applied: history, but no applying entry); it is still currently applied, so tier (c) still holds
select pg_temp.app_mov(pg_temp.q(14), 86, 'on_sick_leave', 'on_duty', '2026-12-10', '2026-12-10 03:00+00');
select pg_temp.hist(pg_temp.q(14), null, null, null);
insert into t_rir select 'e10', pg_temp.aud(pg_temp.g(86), 'on_duty', 'on_sick_leave', '2026-12-10 03:00:30+00')::text;
select is(pg_temp.u('2026-12-10'), 'total=0', 'E10 (c): before any re-flag the pre-trigger movement accounts for the flip');
update public.guard_movement_reports set review_status = 'flagged', reviewed_at = '2026-12-10 06:00+00' where id = pg_temp.q(14);
insert into t_rir select 'e10b', pg_temp.aud(pg_temp.g(86), 'on_sick_leave', 'suspended', '2026-12-10 06:00:30+00')::text;
select is(pg_temp.u('2026-12-10'), 'on_sick_leave=1 total=1', 'E10 (c): after a real re-flag (audit history, no applying entry) the movement is still currently applied, so it accounts for the flip next to its NEW reviewed_at and no longer for the original one (documented limit, as E9)');
-- E11 (c): a NOTES-ONLY edit of a pre-trigger movement (history appears, reviewed_at unchanged) must not stop it accounting for its flip
select pg_temp.app_mov(pg_temp.q(15), 87, 'on_sick_leave', 'on_duty', '2026-12-11', '2026-12-11 03:00+00');
select pg_temp.hist(pg_temp.q(15), null, null, null);
insert into t_rir select 'e11', pg_temp.aud(pg_temp.g(87), 'on_duty', 'on_sick_leave', '2026-12-11 03:00:30+00')::text;
select is(pg_temp.u('2026-12-11'), 'total=0', 'E11 (c): before any edit the pre-trigger movement accounts for the flip next to its reviewed_at');
update public.guard_movement_reports set notes = 'edited by a person (pgTAP E11)' where id = pg_temp.q(15);
select is((select count(*)::int from public.guard_movement_audit a where a.movement_id = pg_temp.q(15) and a.op = 'update' and a.old_row ->> 'review_status' = a.new_row ->> 'review_status'),
  1, 'E11 fixture: the notes-only edit wrote an audit entry that is not an application (applied -> applied)');
select is(pg_temp.u('2026-12-11'), 'total=0', 'E11 (c): after a notes-only edit the movement has audit history but no applying entry, and STILL accounts for its flip by reviewed_at');

-- ---- 7g. the span columns follow the run: an awaiting day is rewritten once a run covers it, and again when the run grows ----
-- (the Dec scenarios above left an orphan run day on 7 Dec: the awaiting day below is after it)
select public.compute_deployment_stats('2026-12-20');
select is(pg_temp.st('2026-12-20'), 'true - - - - - -', 'a day after every run day is awaiting');
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (960006, '2026-12-25', '2026-12-25 01:00+00', '2026-12-25 02:00+00', true);
select public.compute_deployment_stats('2026-12-20');
select is(pg_temp.st('2026-12-20'), 'false 2026-12-25 2026-12-08 0 0 2026-12-25 01:00 2026-12-25 02:00', 'the same day recomputed after a run covers it gets that run''s day, window and span');
update public.roster_import_runs set finished_at = '2026-12-25 03:00+00' where run_id = 960006;
select public.compute_deployment_stats('2026-12-20');
select is(pg_temp.st('2026-12-20'), 'false 2026-12-25 2026-12-08 0 0 2026-12-25 01:00 2026-12-25 03:00', 'and a recompute rewrites the span when the run''s end moved (the upsert updates both columns)');


-- ===== Part 4 (T4): the overdue view (D7e), the lifecycle guard of a filed return (D7h, [F6], [F7]) and the open-run RPC ([X4]) =====

-- ============================================================================================================
-- 8. v_overdue_movements + close_stale_leave_returns, guard_movement_import_return_guard, roster_import_open_runs
-- ============================================================================================================
-- Real triggers and policies throughout; the role-switched blocks use literal ids (the temp helpers and t_rir are privileged-only).
-- Guards 11-16 = the sweep scenario, 17-20 = the lifecycle guard. Movement ids ...0000000012NN (leaves 11-16, their returns 31-36, guard rows 41-44).
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'c9c9c9c9-0000-4000-8000-0000000000a1');
delete from public.employees_status_audit;
delete from public.guard_movement_audit;
select set_config('request.jwt.claims', '', true);
insert into auth.users (id, email, aud, role) values
  ('c9c9c9c9-0000-4000-8000-0000000000a2', 'pgtap-rir-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000a3', 'pgtap-rir-sup1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000a4', 'pgtap-rir-sup2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('c9c9c9c9-0000-4000-8000-0000000000a3', 'c9c9c9c9-0000-4000-8000-0000000000a4');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('c9c9c9c9-0000-4000-8000-0000000000b2', 'pgtap-rir detachment B', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
insert into public.employees (id, employee_type, user_id) values
  ('c9c9c9c9-0000-4000-8000-0000000009a3', 'sa', 'c9c9c9c9-0000-4000-8000-0000000000a3'),
  ('c9c9c9c9-0000-4000-8000-0000000009a4', 'sa', 'c9c9c9c9-0000-4000-8000-0000000000a4');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('c9c9c9c9-0000-4000-8000-0000000000b1', 'c9c9c9c9-0000-4000-8000-0000000009a3', 'Security Assistant'),
  ('c9c9c9c9-0000-4000-8000-0000000000b2', 'c9c9c9c9-0000-4000-8000-0000000009a4', 'Security Assistant');
update public.employees set status = 'on_duty', detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b1' where id in (select pg_temp.g(n) from generate_series(11, 20) n);

-- ---- 8a. structure of the new objects ----
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public.guard_movement_import_return_guard()'::regprocedure),
  'true {"search_path=\"\""} {postgres=X/postgres,service_role=X/postgres}', 'the guard is SECURITY DEFINER with a pinned search_path; EXECUTE for service_role only (nothing for PUBLIC, anon, authenticated)');
select is((select pg_get_triggerdef(t.oid) from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_guard_movement_import_return_guard'),
  'CREATE TRIGGER trg_guard_movement_import_return_guard BEFORE DELETE OR UPDATE ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION guard_movement_import_return_guard()',
  'the guard is a BEFORE UPDATE OR DELETE row trigger on guard_movement_reports');
select ok(exists (select 1 from pg_index i where i.indrelid = 'public.roster_import_movements'::regclass and i.indisunique and i.indnatts = 1 and i.indisvalid
                    and i.indkey[0] = (select a.attnum from pg_attribute a where a.attrelid = 'public.roster_import_movements'::regclass and a.attname = 'movement_id')),
  'roster_import_movements has a unique index on movement_id, so the guard''s probe (movement_id = OLD.id) is an index lookup');
select is((select p.prosecdef::text || ' ' || p.provolatile::text || ' ' || coalesce(p.proconfig::text, '') from pg_proc p where p.oid = 'public.roster_import_open_runs()'::regprocedure),
  'true s {"search_path=\"\""}', 'roster_import_open_runs is SECURITY DEFINER, STABLE, with a pinned search_path');
select is(pg_get_function_result('public.roster_import_open_runs()'::regprocedure),
  'TABLE(run_id bigint, started_at timestamp with time zone, last_activity_at timestamp with time zone, idle_since timestamp with time zone)',
  'roster_import_open_runs returns exactly (run_id, started_at, last_activity_at, idle_since)');
select ok(has_function_privilege('authenticated', 'public.roster_import_open_runs()', 'EXECUTE') and has_function_privilege('service_role', 'public.roster_import_open_runs()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.roster_import_open_runs()', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.roster_import_open_runs()'::regprocedure and a.grantee = 0),
  'roster_import_open_runs: EXECUTE for authenticated and service_role; none for anon or PUBLIC');
select ok(exists (select 1 from pg_class c where c.oid = 'public.v_overdue_movements'::regclass and c.reloptions @> array['security_invoker=true'])
          and has_table_privilege('authenticated', 'public.v_overdue_movements', 'SELECT') and has_table_privilege('service_role', 'public.v_overdue_movements', 'SELECT')
          and not has_table_privilege('anon', 'public.v_overdue_movements', 'SELECT') and not has_table_privilege('authenticated', 'public.v_overdue_movements', 'UPDATE'),
  'v_overdue_movements keeps security_invoker and its grants (SELECT for authenticated and service_role, nothing for anon, no writes)');

-- ---- 8b. D7e: a filed return closes a leave, so the stale-leave sweep files no second order for it ----
-- Every guard below has an OVERDUE leave (app movement, acknowledged, expected_return 10 days ago, created 30 days ago) and stored status on_duty.
--   g11 the import filed an assignment_order return                      -> closed: no sweep order
--   g16 the import filed an on_duty_borrowed return                      -> closed: no sweep order
--   g12 app-only leave, nothing after it                                 -> still overdue: the sweep files its order, as before
--   g13 the import's return was CANCELLED                                 -> still overdue (only an acknowledged return closes)
--   g14 a PERSON-filed acknowledged assignment_order (not the system)     -> still overdue (only the system actor's closes)
--   g15 a system-actor acknowledged movement of another type             -> still overdue (only assignment_order / on_duty_borrowed close)
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001211', 11, 'on_sick_leave',     'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001212', 12, 'on_sick_leave',     'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001213', 13, 'on_sick_leave',     'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001214', 14, 'on_sick_leave',     'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001215', 15, 'on_sick_leave',     'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001216', 16, 'on_vacation_leave', 'on_duty', (now() at time zone 'Asia/Manila')::date - 31, now() - interval '30 days', 'acknowledged', (now() at time zone 'Asia/Manila')::date - 10);
insert into t_rir select 'o11', pg_temp.aud(pg_temp.g(11), 'on_sick_leave', 'on_duty', now() - interval '5 days')::text;
insert into t_rir select 'o13', pg_temp.aud(pg_temp.g(13), 'on_sick_leave', 'on_duty', now() - interval '5 days')::text;
insert into t_rir select 'o16', pg_temp.aud(pg_temp.g(16), 'on_vacation_leave', 'borrowed', now() - interval '5 days')::text;
select pg_temp.imp_ret('c9c9c9c9-0000-4000-8000-000000001231', 11, 'on_sick_leave',     'on_duty',  (select v::bigint from t_rir where k = 'o11'), now() - interval '5 days');
select pg_temp.imp_ret('c9c9c9c9-0000-4000-8000-000000001233', 13, 'on_sick_leave',     'on_duty',  (select v::bigint from t_rir where k = 'o13'), now() - interval '5 days');
select pg_temp.imp_ret('c9c9c9c9-0000-4000-8000-000000001236', 16, 'on_vacation_leave', 'borrowed', (select v::bigint from t_rir where k = 'o16'), now() - interval '5 days');
update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001233';   -- no JWT claims: the migration owner's SQL passes the lifecycle guard
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001234', 14, 'assignment_order', 'on_sick_leave', (now() at time zone 'Asia/Manila')::date - 5, now() - interval '5 days', 'acknowledged');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
values ('c9c9c9c9-0000-4000-8000-000000001235', pg_temp.g(15), 'c9c9c9c9-0000-4000-8000-0000000000b1', 'on_vacation_leave', (now() at time zone 'Asia/Manila')::date - 5, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5',
        now() - interval '5 days', true, 'on_duty', 'pgTAP system movement that is not a return', now() - interval '5 days');
select is((select string_agg(right(o.guard_id::text, 2), ',' order by o.guard_id) from public.v_overdue_movements o where right(o.guard_id::text, 2) between '11' and '16' and o.guard_id::text like 'c9c9c9c9-0000-4000-8000-00000000021_'),
  '12,13,14,15', 'D7e: only the guards without an acknowledged system assignment_order / on_duty_borrowed after the leave stay overdue (g11 and g16 are closed by the import''s filed returns)');
insert into t_rir select 'sweep_dry', public.close_stale_leave_returns(true)::text;
select is((select string_agg(right(c ->> 'guard_id', 2), ',' order by c ->> 'guard_id') from jsonb_array_elements((select v::jsonb from t_rir where k = 'sweep_dry') -> 'closed') c
            where c ->> 'guard_id' like 'c9c9c9c9-0000-4000-8000-00000000021_'),
  '12,13,14,15', 'the sweep (dry run) lists the app-only leave and the three non-closing cases, and neither guard the import returned');
select public.close_stale_leave_returns(false);
select is((select string_agg(right(m.guard_id::text, 2) || ':' || m.review_status, ',' order by m.guard_id) from public.guard_movement_reports m
            where m.notes like 'Auto-filed: closes overdue%' and m.guard_id::text like 'c9c9c9c9-0000-4000-8000-00000000021_'),
  '12:deployed,13:deployed,14:deployed,15:deployed', 'the sweep filed its own (deployed) order for the app-only leave and the non-closing cases, and none for the guards the import returned');
select is((select count(*)::int from public.v_overdue_movements o where o.guard_id::text like 'c9c9c9c9-0000-4000-8000-00000000021_'), 0,
  'after the sweep no leave of these guards is overdue any more (its own deployed orders close, as before)');

-- ---- 8c. D7h + [F6]: the lifecycle guard of a filed return ----
-- g17 R1 = filed return (the subject)   g18 R2 = filed return (service_role / delete)   g19 N1 = an ordinary app movement
-- g20 O1 = an import OUT-movement (provenance row, no status_audit_id)
insert into t_rir select 'r1', pg_temp.aud(pg_temp.g(17), 'on_sick_leave', 'on_duty', '2026-11-20 03:00+00')::text;
insert into t_rir select 'r2', pg_temp.aud(pg_temp.g(18), 'on_sick_leave', 'on_duty', '2026-11-20 03:00+00')::text;
select pg_temp.imp_ret('c9c9c9c9-0000-4000-8000-000000001241', 17, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'r1'), '2026-11-20 03:00+00');
select pg_temp.imp_ret('c9c9c9c9-0000-4000-8000-000000001242', 18, 'on_sick_leave', 'on_duty', (select v::bigint from t_rir where k = 'r2'), '2026-11-20 03:00+00');
select pg_temp.app_mov('c9c9c9c9-0000-4000-8000-000000001243', 19, 'on_sick_leave', 'on_duty', '2026-11-20', '2026-11-20 03:00+00', 'acknowledged');
select pg_temp.imp_out('c9c9c9c9-0000-4000-8000-000000001244', 20, 'on_sick_leave', '2026-11-20 03:00+00');
select is((select count(*)::int from public.roster_import_movements where movement_id in ('c9c9c9c9-0000-4000-8000-000000001241', 'c9c9c9c9-0000-4000-8000-000000001242') and status_audit_id is not null), 2, 'fixture: the two filed returns are linked to their flips');
select is((select count(*)::int from public.roster_import_movements where movement_id = 'c9c9c9c9-0000-4000-8000-000000001244' and status_audit_id is null), 1, 'fixture: the import out-movement is recorded without a link');

-- as an ADMIN-TIER session. #2900 PR 8: a session role holds SELECT only on the table, so the admin's direct write or delete is a 42501 at the privilege and the filed return stays as filed;
-- the guard's own rules (JWT claims, so they judge the DEFINER entry point and the privileged connection alike) are proven below with the admin's claims on the privileged connection (the refusals and the
-- no-change writes) and through gm_edit_movement (the allowed edits and a detachment change).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'permission denied for table guard_movement_reports', 'PR 8: an admin session cannot update a filed return directly (42501 at the privilege)');
select throws_ok($$ delete from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'permission denied for table guard_movement_reports', 'PR 8: an admin session cannot delete a filed return directly (42501 at the privilege)');
-- the entry point an editor really uses: a detachment change is refused by the guard, nothing is written
select throws_ok($$ select public.gm_edit_movement('c9c9c9c9-0000-4000-8000-000000001241', jsonb_build_object('detachment_id', 'c9c9c9c9-0000-4000-8000-0000000000b2')) $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'PR 8: gm_edit_movement of a filed return''s detachment is refused by the guard (the editor''s real path)');
select lives_ok($$ select public.gm_edit_movement('c9c9c9c9-0000-4000-8000-000000001241', jsonb_build_object('notes', (select notes from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241') || ' (edited by an admin)')) $$, 'admin: a notes edit that keeps the import prefix is allowed (gm_edit_movement)');
select lives_ok($$ select public.gm_edit_movement('c9c9c9c9-0000-4000-8000-000000001241', jsonb_build_object('effective_date', (select effective_date + 1 from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'))) $$, 'admin: re-dating a filed return (effective_date) is allowed (gm_edit_movement)');
reset role;
-- the rest of the guard's rules for an admin-tier actor, on the privileged connection carrying the admin's claims (RLS and the privilege out of the way, the trigger alone decides)
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: cancelling a filed return is refused (review_status)');
select throws_ok($$ update public.guard_movement_reports set applied_to_status = false where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: un-applying a filed return is refused (applied_to_status)');
select throws_ok($$ update public.guard_movement_reports set movement_type = 'on_duty_borrowed' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: changing the type of a filed return is refused (movement_type)');
select throws_ok($$ update public.guard_movement_reports set detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b2' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: moving a filed return to another detachment is refused (detachment_id)');
select throws_ok($$ update public.guard_movement_reports set borrowed_to_detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b2' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: setting borrowed_to_detachment_id on a filed return is refused');
select throws_ok($$ update public.guard_movement_reports set prior_status = 'suspended' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: changing prior_status of a filed return is refused');
select throws_ok($$ update public.guard_movement_reports set prior_detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b2' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: changing prior_detachment_id of a filed return is refused');
select throws_ok($$ update public.guard_movement_reports set guard_id = 'c9c9c9c9-0000-4000-8000-000000000219' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: pointing a filed return at another guard is refused (guard_id)');
select throws_ok($$ update public.guard_movement_reports set submitted_by = 'c9c9c9c9-0000-4000-8000-0000000000a1' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: re-attributing a filed return to a person (submitted_by) is refused: every reader keys "system-filed" on it');
select throws_ok($$ update public.guard_movement_reports set notes = 'edited without the import prefix' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: a notes edit that drops the import prefix is refused');
select throws_ok($$ update public.guard_movement_reports set notes = null where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: clearing the notes of a filed return is refused');
select throws_ok($$ update public.guard_movement_reports set notes = notes || ' (edit)', review_status = 'flagged' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: a notes edit that also re-flags the return is refused (the whole write)');
select throws_ok($$ delete from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'admin: deleting a filed return is refused');
select lives_ok($$ update public.guard_movement_reports set review_status = review_status, applied_to_status = applied_to_status, guard_id = guard_id, movement_type = movement_type,
                     prior_status = prior_status, prior_detachment_id = prior_detachment_id, detachment_id = detachment_id, borrowed_to_detachment_id = borrowed_to_detachment_id,
                     notes = notes || ' (rewritten)' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$,
  'admin: an edit that rewrites every guarded column with its OLD value (what the edit action sends) is allowed');
select lives_ok($$ update public.guard_movement_reports set submitted_by = submitted_by where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, 'admin: writing submitted_by back with its OLD value is allowed (only a change is refused)');
select lives_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001243' $$, 'admin: an ordinary app movement is unaffected (cancel allowed)');
select lives_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001244' $$, 'admin: the import''s OUT-movement (no status_audit_id) is unaffected (cancel allowed)');
select set_config('request.jwt.claims', '', true);
select is((select review_status || ' ' || applied_to_status::text || ' ' || movement_type || ' ' || detachment_id::text || ' ' || coalesce(borrowed_to_detachment_id::text, '-') || ' ' || guard_id::text from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'),
  'acknowledged true assignment_order c9c9c9c9-0000-4000-8000-0000000000b1 - c9c9c9c9-0000-4000-8000-000000000217', 'after the refusals the filed return is exactly as filed');
select is((select notes || ' ' || effective_date::text from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'),
  'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty (pgTAP fixture) (edited by an admin) (rewritten) 2026-11-21', 'the allowed edits (notes, effective_date) took effect');
select is((select e.status || ' ' || e.detachment_id::text from public.employees e where e.id = 'c9c9c9c9-0000-4000-8000-000000000217'), 'on_duty c9c9c9c9-0000-4000-8000-0000000000b1', 'the guard''s status and detachment are untouched by the refused writes');
select is((select count(*)::int from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'), 1, 'the filed return still exists after the refused DELETE');
select is((select submitted_by::text from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'), '00000000-0000-0000-0000-0000000005a5', 'the filed return is still filed by the system actor after the refused submitted_by write');

-- as SUPERVISORS: the policies decide which rows they see; they hold no write privilege (PR 8), so a write is a 42501 (before PR 8 it hit 0 rows, no policy)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*)::int from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'), 1, 'RLS: a supervisor of the row''s detachment can read the filed return');
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'permission denied for table guard_movement_reports',
  'a supervisor cannot cancel a filed return (PR 8: 42501 at the privilege; it was 0 rows, no update policy)');
select throws_ok($$ delete from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'permission denied for table guard_movement_reports',
  'a supervisor cannot delete a filed return (PR 8: 42501 at the privilege; it was 0 rows, no delete policy)');
reset role;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241'), 0, 'RLS: a supervisor of ANOTHER detachment cannot read the filed return');
reset role;

-- the trigger itself, with RLS out of the way (the privileged connection carrying a JWT): a supervisor, an admin, an anon and a role-less claim are all refused
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'the trigger refuses a supervisor session even when RLS is out of the way');
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ update public.guard_movement_reports set detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b2' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'the trigger refuses an admin-tier session (the admin tier is NOT exempt)');
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ delete from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'the trigger refuses an anon claim');
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'c9c9c9c9-0000-4000-8000-000000001241' $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.', 'the trigger fails closed on a claim with no role');

-- service_role (JWT role) and a session with no JWT claims pass
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ update public.guard_movement_reports set review_status = 'cancelled', applied_to_status = false where id = 'c9c9c9c9-0000-4000-8000-000000001242' $$, 'service_role can cancel and un-apply a filed return (rollback and repair tools)');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select review_status || ' ' || applied_to_status::text from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001242'), 'cancelled false', 'the service_role write took effect');
select lives_ok($$ update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true where id = 'c9c9c9c9-0000-4000-8000-000000001242' $$, 'a session with no JWT claims (migrations, owner SQL) can change a filed return');
select is((select review_status || ' ' || applied_to_status::text from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001242'), 'acknowledged true', 'the no-JWT write took effect');
select is((select e.status || ' ' || e.detachment_id::text from public.employees e where e.id = 'c9c9c9c9-0000-4000-8000-000000000218'), 'on_duty c9c9c9c9-0000-4000-8000-0000000000b1', 'the guard of the service_role-edited return is untouched too (the guard never writes employees)');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ delete from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001242' $$, 'service_role can delete a filed return (the rollback runbook)');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_movement_reports where id = 'c9c9c9c9-0000-4000-8000-000000001242') || ' ' || (select count(*)::int from public.roster_import_movements where movement_id = 'c9c9c9c9-0000-4000-8000-000000001242'), '0 0', 'the delete removed the return and its provenance row (cascade)');

-- ---- 8d. X4: roster_import_open_runs() ----
-- A: open since 10 h, last touched 2 h ago (idle 2 h).  B: open since 3 h, never touched (idle 3 h).  C: finished (not listed).
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at, finished_at, ok) overriding system value values
  (960101, '2026-11-26', now() - interval '10 hours', now() - interval '2 hours', null, true),
  (960102, '2026-11-26', now() - interval '3 hours',  null,                       null, true),
  (960103, '2026-11-25', now() - interval '20 hours', now() - interval '19 hours', now() - interval '18 hours', true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq($$ select run_id, started_at, last_activity_at, idle_since from public.roster_import_open_runs() $$,
  $$ values (960101::bigint, now() - interval '10 hours', now() - interval '2 hours', now() - interval '2 hours'),
            (960102::bigint, now() - interval '3 hours',  null::timestamptz,          now() - interval '3 hours') $$,
  'an admin-tier session sees the open runs oldest first with idle_since = the later of the start and the last touch; the finished run is not listed');
reset role;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.roster_import_open_runs()), 0, 'a signed-in non-admin gets no rows');
reset role;
set local role anon;
select throws_ok($$ select * from public.roster_import_open_runs() $$, '42501', null, 'anon cannot execute roster_import_open_runs');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.roster_import_open_runs()), 0, 'service_role has no auth.uid(), so it gets no rows either');
reset role;
select set_config('request.jwt.claims', '', true);

-- ===== Part 5 (T5): the backfill - _import_return_candidates, _backfill_import_returns, the postcondition subject =====

-- ============================================================================================================
-- 9. the backfill files every historical import return since the floor  (T5: D6, [F1] [F2] [F7] [F8], owner decision Q2 = a)
-- ============================================================================================================
-- Real triggers throughout: the backfill inserts through the real recorder (roster_import_movement_record), which links each return to its
-- run and to its flip from the transaction-local setting; the real compute_deployment_stats() produces the daily numbers compared before
-- and after. Timeline (UTC; Manila = UTC+8). Runs (ok, finished unless noted):
--   971001 5 Aug (BEFORE the 13 Aug floor)   971002 13 Aug (= the floor)   971003 8 Sep   971004 15 Sep 01:00-02:00   971005 run day 16 Sep,
--   15 Sep 01:40-03:00 (OVERLAPS 971004: a flip in both belongs to the later run day)   971006 FAILED, run day 10 Sep (adopted by 15 Sep)
--   971007 22 Sep 15:00-17:00 (straddles Manila midnight)   an ORPHAN day, 29 Sep: no run row, two import out-movements 02:00/02:30
--   build the implicit span 01:00-03:30.
-- One guard per scenario (g21..g53); the movement ids are pg_temp.mv(n) (n = the guard number, +100 for a second movement).
--   candidates:  g21 leave detachment (Q2 a)   g22 borrowed + fallback to the current detachment   g23 NO detachment: skipped, stays inferred
--     g24 flip 23:30 PHT   g25 flip 00:30 PHT (next Manila day)   g26 failed run adopted by 15 Sep   g27 orphan span   g30 sweep-style order
--     (prior on_duty) near the flip   g31 a filed return 70 s before a second flip   g37 run day = the floor   g38 two overlapping spans
--     g39 hidden by the same-cycle dedup   g40/g41/g50 Q2 corner cases   g42 two cycles a minute apart   g43 a CANCELLED order near the flip
--     g44 an order onto a DIFFERENT status near the flip   g46 order 2 min 1 s after   g49 order applied 30 min after but reviewed near
--   not candidates: g28 outside the orphan span   g29 accounted for (g17)   g32 flip by a person   g33 from on_duty   g34 onto suspended
--     g35 inside no span   g36 run before the floor   g45 order exactly 2 min after   g47 order 90 s before   g48 pre-trigger order reviewed near
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'c9c9c9c9-0000-4000-8000-0000000000a1');
delete from public.employees_status_audit;
delete from public.guard_movement_audit;
select set_config('request.jwt.claims', '', true);
update public.employees set status = 'on_duty', detachment_id = 'c9c9c9c9-0000-4000-8000-0000000000b1' where id in (select pg_temp.g(n) from generate_series(21, 70) n);
update public.employees set detachment_id = null where id = pg_temp.g(23);

insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (971001, '2026-08-05', '2026-08-05 01:00+00', '2026-08-05 02:00+00', true),
  (971002, '2026-08-13', '2026-08-13 01:00+00', '2026-08-13 02:00+00', true),
  (971003, '2026-09-08', '2026-09-08 01:00+00', '2026-09-08 02:00+00', true),
  (971004, '2026-09-15', '2026-09-15 01:00+00', '2026-09-15 02:00+00', true),
  (971005, '2026-09-16', '2026-09-15 01:40+00', '2026-09-15 03:00+00', true),
  (971006, '2026-09-10', '2026-09-10 01:00+00', '2026-09-10 02:00+00', false),
  (971007, '2026-09-22', '2026-09-22 15:00+00', '2026-09-22 17:00+00', true);

create function pg_temp.mv(n int) returns uuid language sql as $f$ select ('c9c9c9c9-0000-4000-8000-00000011' || lpad(n::text, 4, '0'))::uuid $f$;
-- one status flip as the import writes it (changed_by NULL; a person''s flip passes p_by), without a result row
create function pg_temp.fl(p_guard uuid, p_old text, p_new text, p_at timestamptz, p_by uuid default null) returns void language plpgsql as $f$
begin
  perform pg_temp.aud(p_guard, p_old, p_new, p_at, p_by);
end $f$;
-- the audit id of a guard's flip at an instant (every guard/instant below is unique)
create function pg_temp.aid(p_guard int, p_at timestamptz) returns bigint language sql as $f$
  select id from public.employees_status_audit where employee_id = pg_temp.g(p_guard) and changed_at = p_at
$f$;
-- a leave (or any movement) of the guard at a chosen detachment, created and reviewed at p_created
create function pg_temp.lv(p_id uuid, p_guard int, p_type text, p_created timestamptz, p_det uuid, p_status text default 'acknowledged') returns void language plpgsql as $f$
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
  values (p_id, pg_temp.g(p_guard), p_det, p_type, (p_created at time zone 'Asia/Manila')::date, p_status, 'c9c9c9c9-0000-4000-8000-0000000000a1', p_created, 'on_duty', 'pgTAP movement at a chosen detachment', p_created);
end $f$;
-- the candidate list, one line per flip: guard, instant, transition, run day
create function pg_temp.cl() returns text language sql as $f$
  select coalesce(string_agg(right(c.employee_id::text, 2) || ' ' || to_char(c.changed_at at time zone 'UTC', 'MM-DD HH24:MI:SS') || ' ' || c.old_status || '>' || c.new_status || ' ' || to_char(c.run_day, 'MM-DD'),
                             ' | ' order by c.employee_id, c.changed_at), '-')
    from public._import_return_candidates() c
$f$;
-- every event row of the expansion except its key, movement id and effective date (a filed return and its inferred twin differ there by design)
create function pg_temp.evall() returns text language sql as $f$
  select coalesce(string_agg(right(e.guard_id::text, 2) || ':' || e.event_source || ':' || e.stat_day || ':' || e.units || ':' || e.estimated::text || ':' || coalesce(e.import_run_day::text, '-') || ':'
                             || coalesce(e.prior_status, '-') || '>' || coalesce(e.target_status, '-') || ':' || e.movement_type, E'\n' order by
                             right(e.guard_id::text, 2) || ':' || e.event_source || ':' || e.stat_day || ':' || e.units || ':' || e.estimated::text || ':' || coalesce(e.import_run_day::text, '-') || ':'
                             || coalesce(e.prior_status, '-') || '>' || coalesce(e.target_status, '-') || ':' || e.movement_type), '-')
    from public._deployment_stat_event_rows(null, null) e
$f$;
-- the backfilled movement of a guard whose flip was at p_at, as text
create function pg_temp.bfrow(p_guard int, p_at timestamptz) returns text language sql as $f$
  select m.movement_type || ' det=' || right(m.detachment_id::text, 2) || ' prior_det=' || coalesce(right(m.prior_detachment_id::text, 2), '-')
         || ' borrowed=' || coalesce(right(m.borrowed_to_detachment_id::text, 2), '-') || ' eff=' || m.effective_date
         || ' run=' || coalesce(i.run_id::text, '-') || '/' || i.run_day
    from public.guard_movement_reports m
    join public.roster_import_movements i on i.movement_id = m.id
    join public.employees_status_audit a on a.id = i.status_audit_id
   where m.guard_id = pg_temp.g(p_guard) and a.changed_at = p_at and m.notes like '%(backfilled %'
$f$;
create function pg_temp.recompute() returns void language plpgsql as $f$
declare d date;
begin
  for d in select generate_series('2026-08-13'::date, '2026-09-30'::date, '1 day')::date loop
    perform public.compute_deployment_stats(d);
  end loop;
end $f$;

-- the orphan day: two import out-movements without a run record
select pg_temp.imp_out(pg_temp.mv(152), 52, 'on_sick_leave',     '2026-09-29 02:00+00');
select pg_temp.imp_out(pg_temp.mv(153), 53, 'on_vacation_leave', '2026-09-29 02:30+00');

-- ---- the flips (audit rows as the import writes them: changed_by NULL) and the movements around them ----
-- g21 Q2 (a): the leave this return closes is at detachment B (b2); the guard is NOW at A (b1)
select pg_temp.lv(pg_temp.mv(21), 21, 'on_sick_leave', '2026-09-01 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b2');
select pg_temp.fl(pg_temp.g(21), 'on_sick_leave', 'on_duty', '2026-09-15 01:20:00+00');
-- g22 no leave movement: falls back to the guard's current detachment; a flip onto BORROWED
select pg_temp.fl(pg_temp.g(22), 'awol_unverified', 'borrowed', '2026-09-15 01:25:00+00');
-- g23 no leave movement and no current detachment: skipped, stays inferred
select pg_temp.fl(pg_temp.g(23), 'on_vacation_leave', 'on_duty', '2026-09-15 01:26:00+00');
-- g24 / g25 either side of Manila midnight (run 971007 = 22 Sep 23:00 - 23 Sep 01:00 PHT)
select pg_temp.fl(pg_temp.g(24), 'on_sick_leave', 'on_duty', '2026-09-22 15:30:00+00');
select pg_temp.fl(pg_temp.g(25), 'suspended',     'on_duty', '2026-09-22 16:30:00+00');
-- g26 inside the span of the FAILED run (adopted by the 15 Sep run)
select pg_temp.fl(pg_temp.g(26), 'on_emergency_leave', 'on_duty', '2026-09-10 01:30:00+00');
-- g27 inside the orphan span (29 Sep 01:00 - 03:30);  g28 15 minutes after it (outside)
select pg_temp.fl(pg_temp.g(27), 'awol_confirmed', 'on_duty', '2026-09-29 03:00:00+00');
select pg_temp.fl(pg_temp.g(28), 'on_sick_leave',  'on_duty', '2026-09-29 03:45:00+00');
-- g29 accounted for (g17 of the spread test): an order from the status the flip left, onto the status it entered, dated outside the 14-day band,
-- applied one minute after the flip
select pg_temp.fl(pg_temp.g(29), 'on_sick_leave', 'on_duty', '2026-09-15 01:27:00+00');
select pg_temp.app_mov(pg_temp.mv(29), 29, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:28:00+00');
select pg_temp.hist(pg_temp.mv(29), 'pending', 'acknowledged', '2026-09-15 01:28:00+00');
-- g30 a stale-leave-sweep-style order (prior_status on_duty, 'deployed') applied a minute after: NOT the same transition, so not accounted for
-- (the flip is still a candidate), while 1e already counts the flip as filed
select pg_temp.fl(pg_temp.g(30), 'on_sick_leave', 'on_duty', '2026-09-15 01:28:00+00');
select pg_temp.app_mov(pg_temp.mv(30), 30, 'assignment_order', 'on_duty', '2026-09-15', '2026-09-15 01:29:00+00', 'deployed');
select pg_temp.hist(pg_temp.mv(30), 'pending', 'deployed', '2026-09-15 01:29:00+00');
-- g31 cycle one was filed LIVE (linked); cycle two, 70 seconds later, is a candidate: a filed return never suppresses another flip ([R1])
select pg_temp.fl(pg_temp.g(31), 'on_sick_leave', 'on_duty', '2026-09-15 01:29:30+00');
select pg_temp.imp_ret(pg_temp.mv(31), 31, 'on_sick_leave', 'on_duty', pg_temp.aid(31, '2026-09-15 01:29:30+00'), '2026-09-15 01:29:30+00', true);
select pg_temp.fl(pg_temp.g(31), 'on_duty',       'on_sick_leave', '2026-09-15 01:30:00+00');
select pg_temp.fl(pg_temp.g(31), 'on_sick_leave', 'on_duty',       '2026-09-15 01:30:40+00');
-- g32 the flip was made by a signed-in person; g33 from on_duty (not an out-status); g34 onto suspended (not on duty / borrowed)
select pg_temp.fl(pg_temp.g(32), 'on_sick_leave', 'on_duty',   '2026-09-15 01:30:00+00', 'c9c9c9c9-0000-4000-8000-0000000000a1');
select pg_temp.fl(pg_temp.g(33), 'on_duty',       'borrowed',   '2026-09-15 01:31:00+00');
select pg_temp.fl(pg_temp.g(34), 'on_sick_leave', 'suspended', '2026-09-15 01:32:00+00');
-- g35 inside no span (20 Sep);  g36 inside the run before the floor;  g37 inside the run ON the floor
select pg_temp.fl(pg_temp.g(35), 'on_sick_leave', 'on_duty', '2026-09-20 12:00:00+00');
select pg_temp.fl(pg_temp.g(36), 'on_sick_leave', 'on_duty', '2026-08-05 01:30:00+00');
select pg_temp.fl(pg_temp.g(37), 'on_sick_leave', 'on_duty', '2026-08-13 01:30:00+00');
-- g38 inside the spans of 971004 AND 971005: the later run day (16 Sep) wins
select pg_temp.fl(pg_temp.g(38), 'on_training_leave', 'on_duty', '2026-09-15 01:50:00+00');
-- g39 an exact order of the same leave cycle (dated 14 Sep, applied 14 Sep) already counts the return: the inferred flip is hidden by the same-cycle dedup
select pg_temp.fl(pg_temp.g(39), 'on_vacation_leave', 'on_duty', '2026-09-15 01:33:00+00');
select pg_temp.app_mov(pg_temp.mv(39), 39, 'assignment_order', 'on_vacation_leave', '2026-09-14', '2026-09-14 03:00:00+00');
select pg_temp.hist(pg_temp.mv(39), 'pending', 'acknowledged', '2026-09-14 03:00:00+00');
-- g40 Q2: the LATEST taken-effect leave before the flip: older (b1), newer (b2), a newer CANCELLED one (b1), one created after the flip (b1) -> b2
select pg_temp.lv(pg_temp.mv(40), 40, 'on_sick_leave',     '2026-09-01 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b1');
select pg_temp.lv(pg_temp.mv(140), 40, 'on_vacation_leave', '2026-09-10 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b2');
select pg_temp.lv(pg_temp.mv(240), 40, 'on_sick_leave',     '2026-09-12 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b1', 'cancelled');
select pg_temp.lv(pg_temp.mv(340), 40, 'on_sick_leave',     '2026-09-16 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b1');
select pg_temp.fl(pg_temp.g(40), 'on_vacation_leave', 'on_duty', '2026-09-15 01:34:00+00');
-- g41 Q2: only an OUT-movement names the leave: a newer transfer order (type assignment_order, at b2) is ignored -> b1
select pg_temp.lv(pg_temp.mv(41), 41, 'on_sick_leave',     '2026-09-05 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b1');
select pg_temp.lv(pg_temp.mv(141), 41, 'assignment_order', '2026-09-12 02:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b2');
select pg_temp.fl(pg_temp.g(41), 'on_sick_leave', 'on_duty', '2026-09-15 01:35:00+00');
-- g42 two leave/return cycles a minute apart: two flips, two returns
select pg_temp.fl(pg_temp.g(42), 'on_sick_leave', 'on_duty',       '2026-09-15 01:36:00+00');
select pg_temp.fl(pg_temp.g(42), 'on_duty',       'on_sick_leave', '2026-09-15 01:36:15+00');
select pg_temp.fl(pg_temp.g(42), 'on_sick_leave', 'on_duty',       '2026-09-15 01:36:45+00');
-- g43 an order near the flip that is CANCELLED now (it was applied at 01:37, cancelled later): it accounts for nothing
select pg_temp.fl(pg_temp.g(43), 'on_sick_leave', 'on_duty', '2026-09-15 01:37:30+00');
select pg_temp.app_mov(pg_temp.mv(43), 43, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:37:00+00', 'cancelled');
select pg_temp.hist(pg_temp.mv(43), 'pending', 'acknowledged', '2026-09-15 01:37:00+00');
select pg_temp.hist(pg_temp.mv(43), 'acknowledged', 'cancelled', '2026-09-15 02:30:00+00', true);
-- g44 an order near the flip onto a DIFFERENT status (borrowed; the flip went onto on duty)
select pg_temp.fl(pg_temp.g(44), 'on_sick_leave', 'on_duty', '2026-09-15 01:38:00+00');
select pg_temp.app_mov(pg_temp.mv(44), 44, 'on_duty_borrowed', 'on_sick_leave', '2026-08-20', '2026-09-15 01:38:30+00');
select pg_temp.hist(pg_temp.mv(44), 'pending', 'acknowledged', '2026-09-15 01:38:30+00');
-- g45 / g46 / g47 the two-minute window: an order applied exactly 2:00 after (accounts), 2:01 after (does not), 1:30 BEFORE (accounts)
select pg_temp.fl(pg_temp.g(45), 'on_sick_leave', 'on_duty', '2026-09-15 01:39:00+00');
select pg_temp.app_mov(pg_temp.mv(45), 45, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:41:00+00');
select pg_temp.hist(pg_temp.mv(45), 'pending', 'acknowledged', '2026-09-15 01:41:00+00');
select pg_temp.fl(pg_temp.g(46), 'on_sick_leave', 'on_duty', '2026-09-15 01:39:10+00');
select pg_temp.app_mov(pg_temp.mv(46), 46, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:41:11+00');
select pg_temp.hist(pg_temp.mv(46), 'pending', 'acknowledged', '2026-09-15 01:41:11+00');
select pg_temp.fl(pg_temp.g(47), 'on_sick_leave', 'on_duty', '2026-09-15 01:42:00+00');
select pg_temp.app_mov(pg_temp.mv(47), 47, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:40:30+00');
select pg_temp.hist(pg_temp.mv(47), 'pending', 'acknowledged', '2026-09-15 01:40:30+00');
-- g48 a pre-trigger order (no audit history at all) reviewed a minute after: the reviewed_at tier accounts for the flip ([F5])
select pg_temp.fl(pg_temp.g(48), 'on_sick_leave', 'on_duty', '2026-09-15 01:43:00+00');
select pg_temp.app_mov(pg_temp.mv(48), 48, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:44:00+00');
select pg_temp.hist(pg_temp.mv(48), 'pending', null, '2026-09-15 01:44:00+00');
-- g49 an order applied 30 minutes after the flip, re-flagged/re-stamped to a reviewed_at within 2 minutes: moved_at decides, so it does NOT account
select pg_temp.fl(pg_temp.g(49), 'on_sick_leave', 'on_duty', '2026-09-15 01:44:30+00');
select pg_temp.app_mov(pg_temp.mv(49), 49, 'assignment_order', 'on_sick_leave', '2026-08-20', '2026-09-15 01:45:30+00');
select pg_temp.hist(pg_temp.mv(49), 'pending', 'acknowledged', '2026-09-15 02:14:30+00');
-- g50 Q2: a leave created EXACTLY at the flip instant (b2) is not "before" it; the older leave (b1) is
select pg_temp.lv(pg_temp.mv(50), 50, 'on_sick_leave',     '2026-09-02 02:00+00',    'c9c9c9c9-0000-4000-8000-0000000000b1');
select pg_temp.lv(pg_temp.mv(150), 50, 'on_vacation_leave', '2026-09-15 01:46:00+00', 'c9c9c9c9-0000-4000-8000-0000000000b2');
select pg_temp.fl(pg_temp.g(50), 'on_sick_leave', 'on_duty', '2026-09-15 01:46:00+00');

-- ---- 9a. structure and privileges ----
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text from pg_proc p where p.oid = 'public._backfill_import_returns()'::regprocedure),
  'true {search_path=public} {postgres=X/postgres,service_role=X/postgres}', 'the backfill is SECURITY DEFINER with a pinned search_path; EXECUTE for service_role only (nothing for PUBLIC, anon, authenticated)');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text || ' ' || p.provolatile::text from pg_proc p where p.oid = 'public._import_return_candidates()'::regprocedure),
  'false {search_path=public} {postgres=X/postgres,service_role=X/postgres} s', 'the candidate selection is SECURITY INVOKER, STABLE, pinned search_path, service_role only');
select is((select p.prosecdef::text || ' ' || coalesce(p.proconfig::text, '') || ' ' || p.proacl::text || ' ' || p.provolatile::text from pg_proc p where p.oid = 'public._import_returns_without_link()'::regprocedure),
  'false {search_path=public} {postgres=X/postgres,service_role=X/postgres} s', 'the postcondition subject is SECURITY INVOKER, STABLE, pinned search_path, service_role only');
select is(pg_get_function_result('public._backfill_import_returns()'::regprocedure), 'jsonb', 'the backfill returns a jsonb summary');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname in ('_backfill_import_returns', '_import_return_candidates', '_import_returns_without_link')), 3,
  'exactly one of each new function (no overload left behind)');
-- the triggers an INSERT into guard_movement_reports fires (tgtype bit 4 = INSERT): the audit snapshot, the returned_by guard (PR 4b E, X2: a no-op for the privileged connection and definer functions this backfill runs as), the import recorder and, since PR #1533,
-- the storage retirement protocol's two row triggers (a_storage_ref_not_retired from 20261019121900, trg_movement_attachment_ref from
-- 20261019122100) the loan return link guard (trg_guard_movement_reports_guard_return_audit_link, 20261125120000), the three ao_control_no_days_* triggers (20270109100200) the applied_seq stamp (guard_movement_reports_stamp_applied_seq, 20270109100240), the born-state gate (trg_guard_movement_reports_guard_state, 20270115100300) and the day-off apply witness (licence_movement_apply_witness_ins, 20270117100500: it records only an applied swap / consecutive day-off movement, never a return this backfill files); the guard fires on UPDATE / DELETE only. Nothing sits on the two tables those write to (a trigger there would be a hidden side effect of the backfill).
select is((select string_agg(t.tgname, ', ' order by t.tgname) from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and not t.tgisinternal and (t.tgtype & 4) <> 0),
  'a_storage_ref_not_retired, ao_control_no_days_gate_insert, ao_control_no_days_observe, ao_control_no_days_unreused_insert, ao_control_no_fill_insert, guard_movement_reports_discipline_notice_guard, guard_movement_reports_rbtd_approved_seq_guard, guard_movement_reports_rbtd_approved_seq_stamp, guard_movement_reports_rbtd_link_guard, guard_movement_reports_stamp_applied_seq, licence_movement_apply_witness_ins, trg_guard_movement_audit, trg_guard_movement_reports_guard_return_audit_link, trg_guard_movement_reports_guard_returned_by, trg_guard_movement_reports_guard_state, trg_guard_movement_reports_snapshot_guard, trg_movement_attachment_ref, trg_roster_import_movement_record, trg_zz_guard_movement_reports_rev',
  'the INSERT triggers on guard_movement_reports are exactly the two storage-retirement triggers, the three ao_control_no_days_* triggers (20270109100200), ao_control_no_fill_insert (20270310100000: its WHEN needs an AO-like row with no number; a backfilled assignment_order return is one and is numbered, which writes only the report and the day counter), guard_movement_reports_discipline_notice_guard (20270215100000: a no-op for the privileged connection; its check only fires for session roles), guard_movement_reports_rbtd_approved_seq_guard (20270128110300: a no-op for the privileged connection and definer functions), guard_movement_reports_rbtd_approved_seq_stamp (20270128110300: its WHEN needs a row born approved_back_to_duty, which no backfilled return is), guard_movement_reports_rbtd_link_guard (20270121150000: its WHEN needs a completed request with a link, which no backfilled return is), guard_movement_reports_stamp_applied_seq (20270109100240), licence_movement_apply_witness_ins (20270117100500), trg_guard_movement_audit, trg_guard_movement_reports_guard_return_audit_link, trg_guard_movement_reports_guard_returned_by, trg_guard_movement_reports_guard_state (20270115100300), trg_guard_movement_reports_snapshot_guard (20270117100800), trg_roster_import_movement_record and trg_zz_guard_movement_reports_rev (20270302100300: BEFORE INSERT OR UPDATE, sets rev = 1 on the born row and touches no other column, so the backfill is not otherwise affected)');
select is((select count(*)::int from pg_trigger t where t.tgrelid in ('public.guard_movement_audit'::regclass, 'public.roster_import_movements'::regclass, 'public.employees_status_audit'::regclass) and not t.tgisinternal)
          + (select count(*)::int from pg_rewrite r where r.ev_class in ('public.guard_movement_reports'::regclass, 'public.guard_movement_audit'::regclass, 'public.roster_import_movements'::regclass) and r.rulename <> '_RETURN'),
  0, 'no trigger and no rule on the tables the INSERT writes onward to (guard_movement_audit, roster_import_movements) or on employees_status_audit');

-- ---- 9b. the candidates, before anything is filed ----
select is(pg_temp.cl(),
  '21 09-15 01:20:00 on_sick_leave>on_duty 09-15 | 22 09-15 01:25:00 awol_unverified>borrowed 09-15 | 23 09-15 01:26:00 on_vacation_leave>on_duty 09-15 | 24 09-22 15:30:00 on_sick_leave>on_duty 09-22'
  || ' | 25 09-22 16:30:00 suspended>on_duty 09-22 | 26 09-10 01:30:00 on_emergency_leave>on_duty 09-15 | 27 09-29 03:00:00 awol_confirmed>on_duty 09-29 | 30 09-15 01:28:00 on_sick_leave>on_duty 09-15'
  || ' | 31 09-15 01:30:40 on_sick_leave>on_duty 09-15 | 37 08-13 01:30:00 on_sick_leave>on_duty 08-13 | 38 09-15 01:50:00 on_training_leave>on_duty 09-16 | 39 09-15 01:33:00 on_vacation_leave>on_duty 09-15'
  || ' | 40 09-15 01:34:00 on_vacation_leave>on_duty 09-15 | 41 09-15 01:35:00 on_sick_leave>on_duty 09-15 | 42 09-15 01:36:00 on_sick_leave>on_duty 09-15 | 42 09-15 01:36:45 on_sick_leave>on_duty 09-15'
  || ' | 43 09-15 01:37:30 on_sick_leave>on_duty 09-15 | 44 09-15 01:38:00 on_sick_leave>on_duty 09-15 | 46 09-15 01:39:10 on_sick_leave>on_duty 09-15 | 49 09-15 01:44:30 on_sick_leave>on_duty 09-16'
  || ' | 50 09-15 01:46:00 on_sick_leave>on_duty 09-16',
  'the candidates are exactly the 21 in-span, unlinked, not-accounted-for out-status -> on duty / borrowed flips of no-actor audit rows from run days on or after the floor, each with its latest run day');
-- equality with the expansion: every inferred event key of the expansion IS a candidate, and the only candidate the expansion does not infer is the one its same-cycle dedup hides (g39)
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) e where e.event_key like 'r:%' and substr(e.event_key, 3)::bigint not in (select audit_id from public._import_return_candidates())), 0,
  'every flip the expansion infers is a backfill candidate');
select is((select string_agg(right(c.employee_id::text, 2), ',' order by c.employee_id, c.changed_at) from public._import_return_candidates() c
            where 'r:' || c.audit_id::text not in (select e.event_key from public._deployment_stat_event_rows(null, null) e where e.event_key like 'r:%')),
  '39', 'the only candidate the expansion does not infer is the flip its same-cycle dedup hides (an exact order of the same cycle already counts that return)');
select is((select count(distinct e.event_key)::int from public._deployment_stat_event_rows(null, null) e where e.event_key like 'r:%'), 20,
  'the expansion infers 20 returns before the backfill (21 candidates less the dedup-hidden one)');

-- ---- baseline snapshots (everything the backfill must NOT change, or must change in exactly the predicted way) ----
select pg_temp.recompute();
create temp table s_before on commit drop as select day, metric_key, dim, value, estimated from public.deployment_stat_daily where source = 'app' and day between '2026-08-13' and '2026-09-30';
create temp table i_before on commit drop as select * from public.deployment_stat_import_state where day between '2026-08-13' and '2026-09-30';
create temp table x_before on commit drop as select schemaname, relname, n_tup_ins, n_tup_upd, n_tup_del from pg_stat_xact_all_tables where schemaname !~ '^pg_' and schemaname <> 'information_schema';
insert into t_rir select 'ev_before',  pg_temp.evall();
insert into t_rir select 'win_before', pg_temp.win('2026-01-01', '2026-12-31');
insert into t_rir select 'emp_before', md5(coalesce((select string_agg(e::text, '|' order by e.id) from public.employees e), ''));
insert into t_rir select 'aud_before', md5(coalesce((select string_agg(a::text, '|' order by a.id) from public.employees_status_audit a), ''));
select is((select sum(value) from s_before where metric_key = 'movement_in' and dim = 'total'), 29.0000::numeric,
  'baseline: 29 movements in over 13 Aug - 30 Sep (20 inferred returns, the live-filed one, 8 exact orders), so the before/after comparison below is not vacuous');

-- ---- 9c. the call ----
insert into t_rir select 'call1', public._backfill_import_returns()::text;
select is((select v::jsonb from t_rir where k = 'call1'), '{"filed": 20, "skipped_no_detachment": 1, "inferred_left": 1, "out_of_span_linked": 0}'::jsonb,
  'the summary: 20 filed, 1 skipped (no detachment), 1 candidate left inferred, 0 returns outside every span');
select is(current_setting('eaglewatch.return_audit_id', true), '', 'the transaction-local link setting is reset after the loop');
select is((select count(*)::int from public.guard_movement_reports where notes like '%(backfilled %'), 20, 'twenty movements were filed');
select is((select count(*)::int
             from public.guard_movement_reports m
             join public.roster_import_movements i on i.movement_id = m.id
             join public.employees_status_audit a on a.id = i.status_audit_id
            where m.notes like '%(backfilled %'
              and m.submitted_by = '00000000-0000-0000-0000-0000000005a5' and m.reviewer_id = '00000000-0000-0000-0000-0000000005a5'
              and m.review_status = 'acknowledged' and m.applied_to_status
              and m.created_at = a.changed_at and m.reviewed_at = a.changed_at and m.updated_at = a.changed_at
              and m.guard_id = a.employee_id and m.prior_status = a.old_status
              and m.movement_type = case a.new_status when 'borrowed' then 'on_duty_borrowed' else 'assignment_order' end
              and m.effective_date = (a.changed_at at time zone 'Asia/Manila')::date
              and m.expected_return is null and m.duplicate_of is null and m.cancelled_by is null
              and m.prior_detachment_id = m.detachment_id
              and (m.borrowed_to_detachment_id is not distinct from case when a.new_status = 'borrowed' then m.detachment_id end)
              and m.notes = 'Auto-filed by roster reseed (backfilled ' || to_char((now() at time zone 'Asia/Manila')::date, 'YYYY-MM-DD') || ' from the status history) — sheet moved status '
                            || a.old_status || ' → ' || a.new_status || '; sheet carries no dates, effective date = reseed run date'
              and m.notes like 'Auto-filed by roster reseed%'
              and i.sheet_dated = false and i.created_at = m.created_at and i.import_effective_date = m.effective_date), 20,
  'all 20 are acknowledged, applied, system-actor movements created and reviewed at their flip, typed by the status entered, effective on the flip''s Manila date, borrowed ones with borrowed_to_detachment_id, with the live import''s prefix and notes; each provenance row links its flip and records the import dates');
select is(pg_temp.bfrow(21, '2026-09-15 01:20:00+00'), 'assignment_order det=b2 prior_det=b2 borrowed=- eff=2026-09-15 run=971004/2026-09-15',
  'Q2 (a): a return takes the detachment of the leave it closes (b2), not the guard''s current one (b1); linked to its historical run');
select is(pg_temp.bfrow(22, '2026-09-15 01:25:00+00'), 'on_duty_borrowed det=b1 prior_det=b1 borrowed=b1 eff=2026-09-15 run=971004/2026-09-15',
  'Q2 (a): with no leave movement the guard''s current detachment (b1) is used; a borrowed return is an on_duty_borrowed order with borrowed_to_detachment_id = its detachment');
select is(pg_temp.bfrow(24, '2026-09-22 15:30:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-22 run=971007/2026-09-22', 'a flip at 23:30 PHT is effective on that Manila day (22 Sep)');
select is(pg_temp.bfrow(25, '2026-09-22 16:30:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-23 run=971007/2026-09-22',
  'a flip at 00:30 PHT is effective on the NEXT Manila day (23 Sep), although the UTC date and its run''s day are 22 Sep');
select is(pg_temp.bfrow(26, '2026-09-10 01:30:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-10 run=971006/2026-09-10', 'a flip inside a FAILED run is linked to that run record (the statistics adopt it into the next successful run)');
select is(pg_temp.bfrow(27, '2026-09-29 03:00:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-29 run=-/2026-09-29', 'a flip inside an orphan span has no run record; its provenance day is the Manila date');
select is(pg_temp.bfrow(37, '2026-08-13 01:30:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-08-13 run=971002/2026-08-13', 'a run on the floor day itself is backfilled');
select is(pg_temp.bfrow(38, '2026-09-15 01:50:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-15 run=971005/2026-09-16', 'a flip inside two overlapping runs is linked to the run that began last (and counts for the later run day)');
select is(pg_temp.bfrow(40, '2026-09-15 01:34:00+00'), 'assignment_order det=b2 prior_det=b2 borrowed=- eff=2026-09-15 run=971004/2026-09-15',
  'Q2 (a): the LATEST leave before the flip that took effect wins (a newer cancelled leave and one created after the flip are ignored)');
select is(pg_temp.bfrow(41, '2026-09-15 01:35:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-15 run=971004/2026-09-15', 'Q2 (a): only an OUT-movement names the leave (a newer transfer order at another detachment is ignored)');
select is(pg_temp.bfrow(50, '2026-09-15 01:46:00+00'), 'assignment_order det=b1 prior_det=b1 borrowed=- eff=2026-09-15 run=971005/2026-09-16', 'Q2 (a): a leave created at the very instant of the flip is not before it');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(42) and m.notes like '%(backfilled %'), 2, 'two leave/return cycles a minute apart file two returns, one per flip');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(31) and m.notes like '%(backfilled %') || ' ' || (select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(31)),
  '1 2', 'a return filed live 70 s earlier does not hide the guard''s next flip: it is backfilled next to the live one');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = any (array[pg_temp.g(28), pg_temp.g(29), pg_temp.g(32), pg_temp.g(33), pg_temp.g(34), pg_temp.g(35), pg_temp.g(36), pg_temp.g(45), pg_temp.g(47), pg_temp.g(48)])
              and m.submitted_by = '00000000-0000-0000-0000-0000000005a5'), 0, 'nothing is filed for a flip outside the spans / before the floor / by a person / not out->on duty / accounted for by an order');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(23) and m.submitted_by = '00000000-0000-0000-0000-0000000005a5'), 0, 'a guard with no detachment anywhere gets no movement (skipped)');
select is(pg_temp.kk(23) || ' / ' || pg_temp.nk(23), 'r/false / 1 10000', 'and that return stays INFERRED (one event keyed r:, spread as before)');
select is((select public._movement_moved_at(m.id, m.created_at, true) = m.created_at from public.guard_movement_reports m where m.guard_id = pg_temp.g(21) and m.notes like '%(backfilled %'), true,
  'a backfilled return is applied at its created_at, not at the backfill time of its audit INSERT entry');
select is((select count(*)::int from public.guard_movement_reports m join public.guard_movement_audit ga on ga.movement_id = m.id and ga.op = 'insert'
            where m.notes like '%(backfilled %' and ga.changed_at <> m.created_at), 20, 'fixture check: the movement audit INSERT entries of the backfilled returns are stamped at the backfill, the historical stamps are on the movements');

-- ---- 9d. equivalence: filing changes no statistic except that the linked flips stop being "unfiled" ----
select is(pg_temp.evall(), (select v from t_rir where k = 'ev_before'), 'every event row of the expansion (days, units, estimated, run day, transition) is identical before and after the backfill');
select is(pg_temp.win('2026-01-01', '2026-12-31'), (select v from t_rir where k = 'win_before'), 'the windows and spans are identical before and after: a filed return never widens a span or moves a boundary (orphan span included)');
select is((select count(distinct e.event_key)::int from public._deployment_stat_event_rows(null, null) e where e.event_key like 'r:%'), 1, 'only the skipped return is still inferred');
select is((select count(distinct e.event_key)::int from public._deployment_stat_event_rows(null, null) e where e.event_key like 'm:%' and e.target_status in ('on_duty', 'borrowed') and e.estimated), 20,
  '20 filed returns are counted as estimated events keyed by their movement: the 20 backfilled less g39 (hidden by the same-cycle dedup) plus the g31 return filed live');
select pg_temp.recompute();
create temp table s_after on commit drop as select day, metric_key, dim, value, estimated from public.deployment_stat_daily where source = 'app' and day between '2026-08-13' and '2026-09-30';
create temp table i_after on commit drop as select * from public.deployment_stat_import_state where day between '2026-08-13' and '2026-09-30';
select is((select count(*)::int from (select * from s_before where metric_key <> 'status_change_unfiled' except select * from s_after where metric_key <> 'status_change_unfiled') x)
          + (select count(*)::int from (select * from s_after where metric_key <> 'status_change_unfiled' except select * from s_before where metric_key <> 'status_change_unfiled') x), 0,
  'every daily statistic other than status_change_unfiled (movement_in, movement_out and their estimated shares included) is identical before and after, day by day');
select is((select sum(value) from s_after where metric_key = 'movement_in' and dim = 'total'), 29.0000::numeric, 'movement_in still totals 29 after the backfill');
select is((select count(*)::int from (select * from i_before except select * from i_after) x) + (select count(*)::int from (select * from i_after except select * from i_before) x), 0,
  'deployment_stat_import_state (awaiting, window, batch_events, batch_returns, run spans) is identical day by day');
-- status_change_unfiled falls, per day and status, by exactly the number of newly linked flips that were unfiled before. Computed from the audit ids:
-- three newly linked flips were ALREADY filed in 1e before (g30: an order applied a minute after; g43: a cancelled order applied at 01:37; g44: an order at 01:38:30),
-- the rest (17) were unfiled.
select is((select coalesce(string_agg(b.day || ' ' || b.dim || ' ' || (b.value - coalesce(a.value, 0)), ', ' order by b.day, b.dim), '-')
             from s_before b left join s_after a using (day, metric_key, dim) where b.metric_key = 'status_change_unfiled' and b.value <> coalesce(a.value, 0)),
          (select coalesce(string_agg(x.day || ' ' || x.dim || ' ' || x.n, ', ' order by x.day, x.dim), '-')
             from (select (au.changed_at at time zone 'Asia/Manila')::date as day, au.new_status as dim, count(*) as n
                     from public.roster_import_movements i join public.employees_status_audit au on au.id = i.status_audit_id
                    where i.movement_id in (select id from public.guard_movement_reports where notes like '%(backfilled %')
                      and au.id not in (pg_temp.aid(30, '2026-09-15 01:28:00+00'), pg_temp.aid(43, '2026-09-15 01:37:30+00'), pg_temp.aid(44, '2026-09-15 01:38:00+00'))
                    group by 1, 2
                   union all
                   select (au.changed_at at time zone 'Asia/Manila')::date, 'total', count(*)
                     from public.roster_import_movements i join public.employees_status_audit au on au.id = i.status_audit_id
                    where i.movement_id in (select id from public.guard_movement_reports where notes like '%(backfilled %')
                      and au.id not in (pg_temp.aid(30, '2026-09-15 01:28:00+00'), pg_temp.aid(43, '2026-09-15 01:37:30+00'), pg_temp.aid(44, '2026-09-15 01:38:00+00'))
                    group by 1) x),
  'status_change_unfiled is lower, per day and status, by exactly the linked flips that were unfiled before (computed from the audit ids; no row went from filed to unfiled)');
select is((select sum(b.value - a.value) from s_before b join s_after a using (day, metric_key, dim) where b.metric_key = 'status_change_unfiled' and b.dim = 'total'), 17::numeric,
  'in total 17 flips left the unfiled count (20 filed less the 3 already attributed to an order within two minutes)');

-- ---- 9e. side effects: no employee row, no other table ----
select is(md5(coalesce((select string_agg(e::text, '|' order by e.id) from public.employees e), '')), (select v from t_rir where k = 'emp_before'), 'the employees table is byte-for-byte identical before and after the backfill (status, detachment, every column)');
select is(md5(coalesce((select string_agg(a::text, '|' order by a.id) from public.employees_status_audit a), '')), (select v from t_rir where k = 'aud_before'), 'the status audit is identical: the backfill writes no flip');
select is((select string_agg(c.schemaname || '.' || c.relname || ' +' || (c.n_tup_ins - coalesce(b.n_tup_ins, 0)) || '/' || (c.n_tup_upd - coalesce(b.n_tup_upd, 0)) || '/' || (c.n_tup_del - coalesce(b.n_tup_del, 0)), ', ' order by c.schemaname, c.relname)
             from pg_stat_xact_all_tables c left join x_before b using (schemaname, relname)
            where c.schemaname !~ '^pg_' and c.schemaname <> 'information_schema'
              and c.relname not in ('s_after', 'i_after')
              and (c.n_tup_ins, c.n_tup_upd, c.n_tup_del) is distinct from (coalesce(b.n_tup_ins, 0), coalesce(b.n_tup_upd, 0), coalesce(b.n_tup_del, 0))
              and c.relname not in ('deployment_stat_daily', 'deployment_stat_import_state')),
  'public.ao_control_no_days +4/15/0, public.guard_movement_audit +20/0/0, public.guard_movement_reports +20/0/0, public.roster_import_movements +20/0/0',
  'the whole transaction between the snapshot and now wrote only the 20 movements, their audit and provenance rows and the AO day counters (#396: the 19 returned orders are numbered): no other table was touched (the recompute''s own statistics tables aside)');

-- ---- 9f. idempotent; a second call by service_role files nothing ----
select set_config('t5.movements', (select count(*) from public.guard_movement_reports)::text, true);
select set_config('t5.provenance', (select count(*) from public.roster_import_movements)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public._backfill_import_returns(), '{"filed": 0, "skipped_no_detachment": 1, "inferred_left": 1, "out_of_span_linked": 0}'::jsonb,
  'service_role can run the backfill; a second call files nothing (the filed flips are linked, the skipped one is skipped again and stays a candidate)');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::text from public.guard_movement_reports) || ' ' || (select count(*)::text from public.roster_import_movements), current_setting('t5.movements') || ' ' || current_setting('t5.provenance'),
  'the second call added no movement and no provenance row');
select is(md5(coalesce((select string_agg(e::text, '|' order by e.id) from public.employees e), '')), (select v from t_rir where k = 'emp_before'), 'the employees table is still identical after the second call');
select is((select count(*)::int from public.roster_import_movements where status_audit_id is not null), 21, '21 returns are linked to their flips: the 20 backfilled and the g31 return filed live');

-- ---- 9g. who can read a backfilled return (RLS follows detachment_id) and who can change one (the lifecycle guard) ----
select set_config('t5.ret_b2', (select m.id::text from public.guard_movement_reports m where m.guard_id = pg_temp.g(21) and m.notes like '%(backfilled %'), true);
select set_config('t5.ret_b1', (select m.id::text from public.guard_movement_reports m where m.guard_id = pg_temp.g(22) and m.notes like '%(backfilled %'), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a4","role":"authenticated"}', true);   -- the supervisor of detachment b2
select is((select count(*)::int from public.guard_movement_reports where id = current_setting('t5.ret_b2')::uuid), 1, 'RLS: a supervisor of the detachment a backfilled return was filed under (the leave''s, b2) can read it');
select is((select count(*)::int from public.guard_movement_reports where id = current_setting('t5.ret_b1')::uuid), 0, 'RLS: the same supervisor cannot read a backfilled return filed under another detachment (b1)');
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a3","role":"authenticated"}', true);   -- the supervisor of detachment b1
select is((select count(*)::int from public.guard_movement_reports where id = current_setting('t5.ret_b1')::uuid), 1, 'RLS: the supervisor of b1 can read the return filed under b1');
select is((select count(*)::int from public.guard_movement_reports where id = current_setting('t5.ret_b2')::uuid), 0, 'RLS: and cannot read the one filed under b2 (the guard is now at b1, but the leave it closed was at b2)');
select set_config('request.jwt.claims', '{"sub":"c9c9c9c9-0000-4000-8000-0000000000a2","role":"authenticated"}', true);   -- an admin
select is((select count(*)::int from public.guard_movement_reports where id in (current_setting('t5.ret_b1')::uuid, current_setting('t5.ret_b2')::uuid)), 2, 'RLS: an admin reads both');
reset role;
-- #2900 PR 8: the admin's session has no write privilege any more; the guard (judging the JWT claims, the admin's here) is proven on the privileged connection carrying the admin's claims
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = current_setting('t5.ret_b2')::uuid $$, '42501', 'Recorded by the roster import — correct the roster sheet instead.',
  'the lifecycle guard protects a BACKFILLED return exactly like a live one (an admin cannot cancel it)');
select set_config('request.jwt.claims', '', true);

-- ---- 9h. [F2] the out-of-span count: a return filed live for a flip that lies in no span ----
select pg_temp.fl(pg_temp.g(51), 'on_sick_leave', 'on_duty', '2026-09-20 12:30:00+00');
select pg_temp.imp_ret(pg_temp.mv(51), 51, 'on_sick_leave', 'on_duty', pg_temp.aid(51, '2026-09-20 12:30:00+00'), '2026-09-20 12:30:00+00', true);
select is(public._backfill_import_returns(), '{"filed": 0, "skipped_no_detachment": 1, "inferred_left": 1, "out_of_span_linked": 1}'::jsonb,
  '[F2] the summary counts a linked return whose flip lies in no span (1), and still files nothing new');

-- ---- 9i. the postcondition subject: system-actor, import-prefixed, return-shaped movements without a link ----
select is((select count(*)::int from public._import_returns_without_link()), 0, '[F8] after the backfill every system-filed, import-prefixed, return-shaped movement carries a status_audit_id');
alter table public.guard_movement_reports disable trigger trg_roster_import_movement_record;
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status, notes, created_at)
select v.id, pg_temp.g(v.guard), 'c9c9c9c9-0000-4000-8000-0000000000b1', v.typ, '2026-09-01', 'acknowledged', v.actor, v.actor, '2026-09-01 02:00+00', true, v.prior, v.notes, '2026-09-01 02:00+00'
  from (values
    (pg_temp.mv(61), 54, 'assignment_order',  'on_sick_leave', '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed by roster reseed — legacy return with no provenance row'),
    (pg_temp.mv(62), 54, 'on_duty_borrowed',  'suspended',     '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed by roster reseed — legacy return with a provenance row but no link'),
    (pg_temp.mv(63), 55, 'assignment_order',  'on_sick_leave', 'c9c9c9c9-0000-4000-8000-0000000000a1'::uuid, 'Auto-filed by roster reseed — typed by a person'),
    (pg_temp.mv(64), 55, 'assignment_order',  'on_sick_leave', '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed: closes overdue leave (the sweep, not the import)'),
    (pg_temp.mv(65), 55, 'on_vacation_leave', 'on_sick_leave', '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed by roster reseed — an out-to-out movement'),
    (pg_temp.mv(66), 55, 'assignment_order',  'on_duty',       '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed by roster reseed — a transfer from on duty'),
    (pg_temp.mv(67), 55, 'assignment_order',  null,            '00000000-0000-0000-0000-0000000005a5'::uuid, 'Auto-filed by roster reseed — no prior status')) as v(id, guard, typ, prior, actor, notes);
insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date) values (pg_temp.mv(62), '2026-09-01', '2026-09-01 02:00+00', '2026-09-01');
alter table public.guard_movement_reports enable trigger trg_roster_import_movement_record;
select is((select string_agg(x::text, ',' order by x) from public._import_returns_without_link() x), pg_temp.mv(61)::text || ',' || pg_temp.mv(62)::text,
  '[F8] a legacy return with no provenance row and one with a provenance row but no link are listed; a person''s prefixed note, the sweep''s note, an out-to-out movement, a transfer from on duty, a movement with no prior status and every linked return are not');
select is((select t.tgenabled::text from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_roster_import_movement_record'), 'O', 'the recorder trigger is enabled again');

-- ---- 9j. privileges by role: only service_role runs the three functions ----
set local role authenticated;
select throws_ok($$ select public._backfill_import_returns() $$, '42501', null, 'authenticated cannot run the backfill');
select throws_ok($$ select * from public._import_return_candidates() $$, '42501', null, 'authenticated cannot read the candidates');
select throws_ok($$ select * from public._import_returns_without_link() $$, '42501', null, 'authenticated cannot read the postcondition subject');
reset role;
set local role anon;
select throws_ok($$ select public._backfill_import_returns() $$, '42501', null, 'anon cannot run the backfill');
select throws_ok($$ select * from public._import_return_candidates() $$, '42501', null, 'anon cannot read the candidates');
select throws_ok($$ select * from public._import_returns_without_link() $$, '42501', null, 'anon cannot read the postcondition subject');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ select count(*) from public._import_return_candidates() $$, 'service_role can read the candidates');
select lives_ok($$ select count(*) from public._import_returns_without_link() $$, 'service_role can read the postcondition subject');
reset role;
select set_config('request.jwt.claims', '', true);

-- ============================================================================================================
-- 10. begin_roster_import_run(p_accept_run_id): an apply may not start on a previous run that did not finish ok, unless that run is accepted by id
--     (20270216100100; a run that died after a chunk committed and stayed open must not let a retry overwrite what guards confirmed)
-- ============================================================================================================
-- "Previous run" = the highest run_id, so the fixtures below take ids above everything used so far. A refused call raises SQLSTATE EWI01 and opens nothing.
delete from public.roster_import_movements;
delete from public.roster_import_runs;

-- 10a. no earlier run: opens
select lives_ok($$ insert into t_rir select 'sc1', public.begin_roster_import_run()::text $$, 'start check: with no earlier run begin opens a run');
select is((select count(*)::int from public.roster_import_runs), 1, 'start check: and exactly one run exists');

-- 10b. earlier run finished ok: opens (with and without an accept id that is not needed)
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value
  values (990001, '2026-12-01', now() - interval '3 hours', now() - interval '2 hours', true);
select lives_ok($$ insert into t_rir select 'sc2', public.begin_roster_import_run()::text $$, 'start check: an earlier run that finished ok lets begin open a run');
select lives_ok($$ insert into t_rir select 'sc2b', public.begin_roster_import_run(990001)::text $$, 'start check: accepting a run that finished ok is harmless');
select is((select count(*)::int from public.roster_import_runs), 4, 'start check: both of those opened a run (1 + fixture + 2)');

-- 10c. earlier run finished NOT ok: refused, with its id and state in the message; nothing is opened
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value
  values (990002, '2026-12-01', now() - interval '3 hours', now() - interval '2 hours', false);
select throws_ok($$ select public.begin_roster_import_run() $$, 'EWI01', null, 'start check: an earlier run that finished not ok refuses begin (SQLSTATE EWI01)');
select throws_like($$ select public.begin_roster_import_run() $$, '%#990002 finished but not ok%', 'start check: the refusal names the run and says it finished not ok');
select throws_like($$ select public.begin_roster_import_run(NULL) $$, '%#990002 finished but not ok%', 'start check: an explicit NULL accept id refuses the same');
select is((select count(*)::int from public.roster_import_runs), 5, 'start check: a refused begin opens nothing');
-- 10d. the same run accepted by its id: opens
select lives_ok($$ insert into t_rir select 'sc3', public.begin_roster_import_run(990002)::text $$, 'start check: the same run accepted by its id lets begin open a run');
select is((select count(*)::int from public.roster_import_runs), 6, 'start check: and that run was opened');

-- 10e. earlier run still open and fresh (ok = true): refused; the accept id of that run opens
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at, ok) overriding system value
  values (990003, '2026-12-02', now() - interval '1 hour', now() - interval '10 minutes', true);
select throws_like($$ select public.begin_roster_import_run() $$, '%#990003 did not finish: it is still open%', 'start check: an open run (ok still true) refuses begin and is named as open');
select is((select (finished_at is null and ok and not closed_stale)::text from public.roster_import_runs where run_id = 990003), 'true', 'start check: the refusal leaves the open run exactly as it was');
select lives_ok($$ insert into t_rir select 'sc4', public.begin_roster_import_run(990003)::text $$, 'start check: the open run accepted by its id lets begin open a run');
select is((select (finished_at is null and ok and not closed_stale)::text from public.roster_import_runs where run_id = 990003), 'true', 'start check: accepting a fresh open run does not close it');

-- 10f. earlier run idle for more than 6 h: the idle close would apply, and the run is still a refusal; the refusal rolls the close back, an accepted begin keeps it
insert into public.roster_import_runs (run_id, run_day, started_at, last_activity_at, ok) overriding system value
  values (990004, '2026-12-03', now() - interval '10 hours', now() - interval '7 hours', true);
select throws_like($$ select public.begin_roster_import_run() $$, '%#990004 did not finish: it is still open or went quiet for more than 6 hours%', 'start check: a run closed as stale by this begin refuses it');
select is((select (finished_at is null and ok and not closed_stale)::text from public.roster_import_runs where run_id = 990004), 'true', 'start check: the refused begin rolled its idle close back');
select lives_ok($$ insert into t_rir select 'sc5', public.begin_roster_import_run(990004)::text $$, 'start check: the stale run accepted by its id lets begin open a run');
select is((select (finished_at is not null and not ok and closed_stale)::text from public.roster_import_runs where run_id = 990004), 'true', 'start check: and the accepted begin closed it as stale and not ok, as before');

-- 10g. an accept id that is not the blocking run is refused (another run, an old one, one that does not exist)
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value
  values (990005, '2026-12-04', now() - interval '3 hours', now() - interval '2 hours', false);
select throws_ok($$ select public.begin_roster_import_run(990004) $$, 'EWI01', null, 'start check: accepting an older run does not accept the blocking one');
select throws_ok($$ select public.begin_roster_import_run(987654321) $$, 'EWI01', null, 'start check: accepting a run id that does not exist is refused');
select throws_like($$ select public.begin_roster_import_run(990004) $$, '%#990005 finished but not ok%', 'start check: and the message still names the blocking run');
select is((select count(*)::int from public.roster_import_runs where run_id > 990005 or run_id < 990001), 6, 'start check: none of the refusals opened a run');
select lives_ok($$ insert into t_rir select 'sc6', public.begin_roster_import_run(990005)::text $$, 'start check: the blocking run accepted by its id opens');

-- 10h. the grants of the new signature (the old zero-argument function is gone)
select is((select count(*)::int from pg_proc where proname = 'begin_roster_import_run' and pronamespace = 'public'::regnamespace), 1, 'start check: exactly one begin_roster_import_run exists');
select ok(not has_function_privilege('anon', 'public.begin_roster_import_run(bigint)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.begin_roster_import_run(bigint)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.begin_roster_import_run(bigint)', 'EXECUTE'), 'start check: only service_role can EXECUTE begin_roster_import_run(bigint)');

select * from finish();
rollback;
