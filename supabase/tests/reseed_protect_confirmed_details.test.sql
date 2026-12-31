-- Proof that the roster import keeps a guard-confirmed contact number / civil status and saves the old site's raw values per run
-- (supabase/migrations/20261231300000_reseed_protect_confirmed_details.sql). Run by `supabase test db`.
--   1. protection per field: confirmed after the day the old site's value last changed -> kept; on/before, or never -> overwritten; the Manila-midnight
--      boundary; the sheet's format changing without the number changing (sticky); the old site really changing; an empty ewiapp value is filled;
--      only the guard's own accounts (user_id or linked_user_ids) count.
--   2. the snapshot: one row per run per resolved employee (matched or inserted), raw cells, `since` read from the newest earlier snapshot of ANY run
--      (failed or open too) and, on an apply, from the run's own earlier chunks; an unreadable cell (blank, no-value spelling, civil status outside the
--      parser's list) is skipped for that field and carries the since; a failed run and a retry; a row with neither code nor name; duplicate rows are
--      chunk-independent; a dry run writes nothing and sees what its apply sees. The failed-run retry sequences end at the sheet's value or at the guard's
--      as the rules decide (no per-field "written since" cutoff exists any more: every assertion is on an end value).
--   3. apply preconditions (22023): no export day, no run id, closed run, wrong export day, an older run when a newer one exists, an export day older than
--      an earlier committed apply (rule 1: allowed again after the owner-go repair deletes that run's snapshot rows).
--   4. the Accessibility submit RPC (row lock, server-side recompute of contact/civil, lock_timeout), the accessibility_reports session guard
--      (allow + deny), and the privileges of the two new tables and the functions.
-- Synthetic fixtures only (obviously fake phones 0900..., guard codes OSD-nnn); everything rolls back. The import creates ON COMMIT DROP temp tables, so
-- pg_temp.go() drops them after each call.
begin;
create extension if not exists pgtap with schema extensions;
select plan(258);

-- ---- fixtures ------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a1', 'pgtap-osd-owner@pgtap.invalid',    'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a2', 'pgtap-osd-linked@pgtap.invalid',   'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000a3', 'pgtap-osd-stranger@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set status = 'active' where id in ('b1b1b1b1-0000-4000-8000-0000000000a1', 'b1b1b1b1-0000-4000-8000-0000000000a2', 'b1b1b1b1-0000-4000-8000-0000000000a3');
-- these fixtures hold ONE login (a1) on many employees on purpose (the report-owner rule is what is under test); the one-holder-per-account trigger (20261230100000)
-- would refuse that, so it is off for this test only (the transaction is rolled back at the end); only where the trigger exists (a branch without main's migration has none)
do $$ begin
  if exists (select 1 from pg_trigger where tgname = 'trg_employees_one_holder_per_account' and tgrelid = 'public.employees'::regclass) then
    alter table public.employees disable trigger trg_employees_one_holder_per_account;
  end if;
end $$;

create function pg_temp.eid(n int) returns uuid language sql immutable as $f$ select ('f1f1f1f1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.code(n int) returns text language sql immutable as $f$ select 'OSD-' || lpad(n::text, 3, '0') $f$;
-- D1 / D2: the sheet export days of the two rounds
create function pg_temp.d1() returns date language sql immutable as $f$ select date '2026-01-05' $f$;
create function pg_temp.d2() returns date language sql immutable as $f$ select date '2026-01-12' $f$;
-- Manila wall-clock moment of a date plus an interval
create function pg_temp.pht(p_d date, p_plus interval) returns timestamptz language sql immutable as $f$ select (p_d::timestamp + p_plus) at time zone 'Asia/Manila' $f$;

-- one guard (status reserve: no licence list, no movement filing), owner account a1, optional linked account a2
create function pg_temp.mk(n int, p_contact text, p_civil text, p_linked boolean default false) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, contact_number, civil_status, user_id, linked_user_ids)
  values (pg_temp.eid(n), 'guard', 'reserve', 'Test', 'Guard' || n, pg_temp.code(n), date '2024-01-01', p_contact, p_civil,
          'b1b1b1b1-0000-4000-8000-0000000000a1',
          case when p_linked then array['b1b1b1b1-0000-4000-8000-0000000000a2']::uuid[] else '{}'::uuid[] end);
end $f$;
-- a report by account `who` (a1 owner, a2 linked, a3 stranger) at a given moment; inserted as the table owner, so the session guard does not touch it
create function pg_temp.rep(n int, who int, p_at timestamptz, p_changes boolean default false) returns void language plpgsql as $f$
begin
  insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes)
  values (pg_temp.eid(n), ('b1b1b1b1-0000-4000-8000-0000000000a' || who)::uuid, p_at, p_changes);
end $f$;
-- one sheet row: parsed values and the old site's raw cells
create function pg_temp.row(p_code text, p_contact text, p_civil text, p_os_contact text, p_os_civil text) returns jsonb language sql immutable as $f$
  select jsonb_strip_nulls(jsonb_build_object('guard_code', p_code, 'contact_number', p_contact, 'civil_status', p_civil,
    'old_site_contact', p_os_contact, 'old_site_civil_status', p_os_civil, 'old_site_street', '1 Test Street', 'old_site_city', 'Testville'))
$f$;
-- a run: p_state = 'open' | 'ok' | 'failed'; the export day is its covered_through
create function pg_temp.mkrun(p_day date, p_state text) returns bigint language plpgsql as $f$
declare v bigint;
begin
  insert into public.roster_import_runs (run_day, started_at, finished_at, ok, covered_through)
  values (p_day, p_day::timestamp at time zone 'Asia/Manila', case when p_state = 'open' then null else p_day::timestamp at time zone 'Asia/Manila' + interval '1 hour' end,
          p_state <> 'failed', p_day)
  returning run_id into v;
  return v;
end $f$;
-- the import call; drops its ON COMMIT DROP temp tables so the next call in this transaction can run
create function pg_temp.go(p jsonb, p_apply boolean, p_day date, p_run bigint) returns jsonb language plpgsql as $f$
declare v jsonb;
begin
  v := public._reseed_employees_run(p, p_apply, p_day, p_run);
  drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
  return v;
end $f$;
create function pg_temp.fin(p_run bigint, p_ok boolean default true) returns void language plpgsql as $f$
begin update public.roster_import_runs set finished_at = started_at + interval '1 hour', ok = p_ok where run_id = p_run; end $f$;
create function pg_temp.phone(n int) returns text language sql as $f$ select contact_number from public.employees where id = pg_temp.eid(n) $f$;
create function pg_temp.civil(n int) returns text language sql as $f$ select civil_status from public.employees where id = pg_temp.eid(n) $f$;
create function pg_temp.snap(p_run bigint, n int) returns public.old_site_guard_details language sql as $f$
  select s from public.old_site_guard_details s where s.import_run_id = p_run and s.employee_id = pg_temp.eid(n) $f$;
create temp table t_res (k text primary key, r jsonb);
create temp table t_run (k text primary key, id bigint);

-- guards 1..8: the plain cases; every one owned by a1, a report (when any) by a1 unless noted
select pg_temp.mk(1, '09000000001', 'single');   select pg_temp.rep(1, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));            -- case 1: confirmed after D
select pg_temp.mk(2, '09000000001', 'single');   select pg_temp.rep(2, 1, pg_temp.pht(pg_temp.d1(), interval '23 hours 59 minutes')); -- case 2: confirmed ON day D
select pg_temp.mk(3, '09000000001', 'single');                                                                                        -- case 3: never confirmed
select pg_temp.mk(4, '09000000009', 'single');   select pg_temp.rep(4, 1, pg_temp.pht(pg_temp.d1(), interval '2 days'));            -- case 4: sticky across formats
select pg_temp.mk(5, '09000000009', 'single');   select pg_temp.rep(5, 1, pg_temp.pht(pg_temp.d1(), interval '2 days'));            -- case 5: the old site changes
select pg_temp.mk(6, '09000000001', 'single');   select pg_temp.rep(6, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));            -- case 6: civil "Married"
select pg_temp.mk(16, '09000000001', 'single');  select pg_temp.rep(16, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));           -- case 6: civil "Live-in" (parsed null)
select pg_temp.mk(7, '09000000001', 'single');   select pg_temp.rep(7, 1, pg_temp.pht(pg_temp.d1() + 1, interval '0'));            -- case 7: exactly (D+1) 00:00:00+08
select pg_temp.mk(17, '09000000001', 'single');  select pg_temp.rep(17, 1, pg_temp.pht(pg_temp.d1() + 1, interval '0') - interval '1 microsecond');
select pg_temp.mk(8, '', 'single');              select pg_temp.rep(8, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));            -- case 8: empty ewiapp value
select pg_temp.mk(18, null, 'single');           select pg_temp.rep(18, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));           -- case 8: NULL ewiapp value
select pg_temp.mk(13, '09000000001', 'single');  select pg_temp.rep(13, 3, pg_temp.pht(pg_temp.d1(), interval '3 days'));           -- case 13: report by an unrelated account
select pg_temp.mk(23, '09000000001', 'single', true); select pg_temp.rep(23, 2, pg_temp.pht(pg_temp.d1(), interval '3 days'));     -- case 13: report by a linked account
select pg_temp.mk(14, '09000000009', 'single');  select pg_temp.rep(14, 1, pg_temp.pht(pg_temp.d1(), interval '2 days'));           -- cases 14-15: failed run, same-day retry
-- duplicates (case 9): 91/92 identical rows, 93/94 rows whose raw cells differ; 91 and 93 in ONE call, 92 and 94 split over two calls of the same run
select pg_temp.mk(91, '09000000001', 'single');  select pg_temp.rep(91, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));
select pg_temp.mk(92, '09000000001', 'single');  select pg_temp.rep(92, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));
select pg_temp.mk(93, '09000000001', 'single');  select pg_temp.rep(93, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));
select pg_temp.mk(94, '09000000001', 'single');  select pg_temp.rep(94, 1, pg_temp.pht(pg_temp.d1(), interval '3 days'));

select is((select count(*)::int from public.employees where guard_code like 'OSD-%'), 18, 'fixture: 18 synthetic guards');

-- ---- 1. a dry run protects, counts and writes nothing -------------------------------------------------------------------
insert into t_res select 'dry1', pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(1), '09000000002', null, '09000000002', null)), false, pg_temp.d1(), null);
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'dry1'), 1, 'case 1 (dry run, NULL run id): the confirmed number is counted as protected');
select is((select (r->'changes'->>'contact_number')::int from t_res where k = 'dry1'), 0, 'case 1: a protected value is not counted as a change');
select is((select r->'samples'->'protected' from t_res where k = 'dry1'), jsonb_build_array(jsonb_build_object('guard_code', 'OSD-001', 'fields', jsonb_build_array('contact_number'))), 'case 1: the sample names the guard code and the field only');
select is((select r->>'export_day' from t_res where k = 'dry1'), '2026-01-05', 'the result carries the export day');
select is((select count(*)::int from public.old_site_guard_details), 0, 'case 11: a dry run writes no snapshot row');
select is(pg_temp.phone(1), '09000000001', 'case 11: a dry run changes no employee');
insert into t_res select 'dry3', pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(3), '09000000002', null, '09000000002', null)), false, pg_temp.d1(), null);
select is((select (r->'changes'->>'contact_number')::int from t_res where k = 'dry3'), 1, 'case 3 (dry run): an unconfirmed guard is a normal change, not protected');
insert into t_res select 'drymissing', pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(1), '09000000002', null, '09000000002', null)), false, null, null);
select is((select (r->>'export_day_missing')::boolean from t_res where k = 'drymissing'), true, 'a dry run with no export day reports export_day_missing');
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'drymissing'), 0, 'a dry run with no export day protects nothing');

-- ---- 2. apply preconditions (22023) --------------------------------------------------------------------------------------
insert into t_run select 'old_open', pg_temp.mkrun(pg_temp.d1(), 'open');
insert into t_run select 'closed', pg_temp.mkrun(pg_temp.d1(), 'ok');
insert into t_run select 'ra', pg_temp.mkrun(pg_temp.d1(), 'open');   -- newer than old_open and closed
create temp table t_p1 as select jsonb_build_array(pg_temp.row(pg_temp.code(1), '09000000002', null, '09000000002', null)) as p;
select throws_ok($$ select pg_temp.go((select p from t_p1), true, null, (select id from t_run where k = 'ra')) $$, '22023', null, 'case 12: an apply with no export day is refused');
select throws_ok($$ select pg_temp.go((select p from t_p1), true, pg_temp.d1(), null) $$, '22023', null, 'case 12: an apply with no run id is refused');
select throws_ok($$ select pg_temp.go((select p from t_p1), true, pg_temp.d1(), (select id from t_run where k = 'closed')) $$, '22023', null, 'case 12: an apply into a finished run is refused');
select throws_ok($$ select pg_temp.go((select p from t_p1), true, pg_temp.d2(), (select id from t_run where k = 'ra')) $$, '22023', null, 'case 12: an apply whose export day differs from the run''s is refused');
select throws_ok($$ select pg_temp.go((select p from t_p1), true, pg_temp.d1(), (select id from t_run where k = 'old_open')) $$, '22023', null, 'overlapping runs: an older open run cannot apply once a newer run exists');
select throws_ok($$ select pg_temp.go((select p from t_p1), true, pg_temp.d1(), 999999999) $$, '22023', null, 'an apply into a run that does not exist is refused');
select is(pg_temp.phone(1), '09000000001', 'case 12: every refusal wrote nothing');
select pg_temp.fin((select id from t_run where k = 'old_open'), false);

-- ---- 3. run A: the first successful import ---------------------------------------------------------------------------------
create temp table t_pa as select jsonb_build_array(
  pg_temp.row(pg_temp.code(1), '09000000002', null, '09000000002', null),                     -- 1 confirmed after D: kept
  pg_temp.row(pg_temp.code(2), '09000000002', null, '09000000002', null),                     -- 2 confirmed on D: overwritten
  pg_temp.row(pg_temp.code(3), '09000000002', null, '09000000002', null),                     -- 3 never confirmed: overwritten
  pg_temp.row(pg_temp.code(4), '09001234567', null, '09001234567', null),                     -- 4 sticky
  pg_temp.row(pg_temp.code(5), '09001234567', null, '09001234567', null),                     -- 5 changes later
  pg_temp.row(pg_temp.code(6), null, 'married', null, 'Married'),                             -- 6 civil protected
  pg_temp.row(pg_temp.code(16), null, null, null, 'Live-in'),                                 -- 6 civil cell the parser cannot read
  pg_temp.row(pg_temp.code(7), '09000000002', null, '09000000002', null),                     -- 7 on the boundary: protected
  pg_temp.row(pg_temp.code(17), '09000000002', null, '09000000002', null),                    -- 7 one microsecond before: overwritten
  pg_temp.row(pg_temp.code(8), '09000000002', null, '09000000002', null),                     -- 8 empty ewiapp value: filled
  pg_temp.row(pg_temp.code(18), '09000000002', null, '09000000002', null),                    -- 8 NULL ewiapp value: filled
  pg_temp.row(pg_temp.code(13), '09000000002', null, '09000000002', null),                    -- 13 stranger's report: overwritten
  pg_temp.row(pg_temp.code(23), '09000000002', null, '09000000002', null),                    -- 13 linked account's report: kept
  pg_temp.row(pg_temp.code(14), '09001234567', null, '09001234567', null),                    -- 14-15
  pg_temp.row(pg_temp.code(91), '09000000002', null, '09000000002', null),                    -- 9 identical pair, one call
  pg_temp.row(pg_temp.code(91), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(93), '09000000002', null, '09000000002', null),                    -- 9 conflicting pair, one call (raw cells differ)
  pg_temp.row(pg_temp.code(93), '09000000002', null, '09000000003', null),
  pg_temp.row(pg_temp.code(92), '09000000002', null, '09000000002', null),                    -- 9 identical pair, first half of a split
  pg_temp.row(pg_temp.code(94), '09000000002', null, '09000000002', null),                    -- 9 conflicting pair, first half of a split
  pg_temp.row('OSD-100', '09000000100', 'single', '09000000100', 'Single'),                   -- 10 a new guard
  jsonb_build_object('contact_number', '09000000555', 'old_site_contact', '09000000555')      -- neither code nor name: never inserted
) as p;
create temp table t_pa2 as select jsonb_build_array(
  pg_temp.row(pg_temp.code(92), '09000000002', null, '09000000002', null),                    -- second half of the split
  pg_temp.row(pg_temp.code(94), '09000000002', null, '09000000003', null)) as p;

-- the dry run first: its counts must equal the apply's
insert into t_res select 'dryA', pg_temp.go((select p from t_pa), false, pg_temp.d1(), null);
insert into t_res select 'applyA', pg_temp.go((select p from t_pa), true, pg_temp.d1(), (select id from t_run where k = 'ra'));
insert into t_res select 'applyA2', pg_temp.go((select p from t_pa2), true, pg_temp.d1(), (select id from t_run where k = 'ra'));
select is((select r->'protected_by_confirmation' from t_res where k = 'applyA'), (select r->'protected_by_confirmation' from t_res where k = 'dryA'), 'the apply counts the same protection as its dry run');
select is((select r->'changes' from t_res where k = 'applyA'), (select r->'changes' from t_res where k = 'dryA'), 'the apply counts the same changes as its dry run');
select is((select (r->>'export_day_missing')::boolean from t_res where k = 'applyA'), false, 'an apply is never "export day missing"');

select is(pg_temp.phone(1), '09000000001', 'case 1: the confirmed number is kept');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 1)).contact_number, '09000000002', 'case 1: the snapshot holds the old site''s raw value');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 1)).contact_since, pg_temp.d1(), 'case 1: contact_since = the export day of a first-seen value');
select is(pg_temp.phone(2), '09000000002', 'case 2: confirmed on the export day itself is NOT after it: overwritten');
select is(pg_temp.phone(3), '09000000002', 'case 3: never confirmed: overwritten');
select is(pg_temp.phone(4), '09000000009', 'case 4 (run A): confirmed, kept');
select is(pg_temp.phone(5), '09000000009', 'case 5 (run A): confirmed, kept');
select is(pg_temp.civil(6), 'single', 'case 6: a confirmed civil status is kept against the sheet''s "Married"');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 6)).civil_status, 'Married', 'case 6: the snapshot keeps the cell text');
select is(pg_temp.phone(6), '09000000001', 'case 6: the contact number of that guard is independent and untouched (no sheet number)');
select is(pg_temp.civil(16), 'single', 'case 6: a "Live-in" cell parses to nothing: no write');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 16)).civil_status, 'Live-in', 'case 6: but the snapshot stores "Live-in"');
select is(pg_temp.phone(7), '09000000001', 'case 7: a report exactly at the next Manila midnight protects');
select is(pg_temp.phone(17), '09000000002', 'case 7: a report one microsecond earlier does not');
select is(pg_temp.phone(8), '09000000002', 'case 8: an empty ewiapp number is filled from the sheet');
select is(pg_temp.phone(18), '09000000002', 'case 8: a NULL ewiapp number is filled from the sheet');
select is(pg_temp.phone(13), '09000000002', 'case 13: a report by an account that is not the guard''s does not protect');
select is(pg_temp.phone(23), '09000000001', 'case 13: a report by a linked account protects');
select is((select count(*)::int from public.employees where guard_code = 'OSD-100' and contact_number = '09000000100' and civil_status = 'single'), 1, 'case 10: a new guard is inserted with the sheet''s values');
select is((select contact_since from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'ra') and employee_id = (select id from public.employees where guard_code = 'OSD-100')), pg_temp.d1(),
  'case 10: the inserted guard has a snapshot row with since = the export day');
select is((select count(*)::int from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'ra') and contact_number = '09000000555'), 0, 'a row with neither code nor name leaves no snapshot row, and the call succeeded');
select is((select count(*)::int from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'ra')), 19, 'run A: one snapshot row per resolved employee (18 matched guards + the new one; the row with no code or name has none)');
-- case 9: duplicates do not depend on how the rows are chunked
select is(pg_temp.phone(91), pg_temp.phone(92), 'case 9: identical duplicate rows give the same employee value in one call and split across two');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 91)).contact_since, (pg_temp.snap((select id from t_run where k = 'ra'), 92)).contact_since, 'case 9: ... and the same since');
select is(pg_temp.phone(93), pg_temp.phone(94), 'case 9: conflicting duplicates (both protected) leave the same employee value one call vs split');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 93)).contact_number, (pg_temp.snap((select id from t_run where k = 'ra'), 94)).contact_number, 'case 9: conflicting duplicates leave the same snapshot (the highest row wins, the later chunk wins) one call vs split');
select is((pg_temp.snap((select id from t_run where k = 'ra'), 93)).contact_number, '09000000003', 'case 9: the snapshot is the LAST row''s raw value');
select is((select (r->'old_site_conflicts'->>'employees')::int from t_res where k = 'applyA'), 1, 'case 9: duplicate rows whose raw cells differ are counted (employee 93) so they can be seen');
-- R1-B10: a conflicting pair split over two chunks of one run (94) is counted too: the later chunk's row is compared with the run's own saved row
select is((select (r->'old_site_conflicts'->>'employees')::int from t_res where k = 'applyA2'), 1, 'R1-B10: duplicate rows whose raw cells differ ACROSS two chunks of the run are counted (employee 94); an identical split pair (92) is not');
select pg_temp.fin((select id from t_run where k = 'ra'));

-- ---- 4. run F fails, run B retries the same export day (cases 14-15, 4, 5, R4-1) ----------------------------------------------
-- Rule 2: the retry's since reads the newest earlier snapshot of ANY run, so the failed run's row (the value it wrote) is the one compared with.
insert into t_run select 'fa', pg_temp.mkrun(pg_temp.d2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(14), '09007777777', null, '09007777777', null)), true, pg_temp.d2(), (select id from t_run where k = 'fa'));
select pg_temp.fin((select id from t_run where k = 'fa'), false);
select is(pg_temp.phone(14), '09007777777', 'case 14: the failed run (since = D2: its value differs from run A''s) overwrote the unprotected value');
select is((select count(*)::int from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'fa') and employee_id = pg_temp.eid(14)), 1, 'case 14: a failed run that committed a chunk left its snapshot row');
insert into t_run select 'rb', pg_temp.mkrun(pg_temp.d2(), 'open');
create temp table t_pb as select jsonb_build_array(
  pg_temp.row(pg_temp.code(4), '09001234567', null, '+63 900 123 4567', null),                -- 4: same number, other format
  pg_temp.row(pg_temp.code(5), '09007654321', null, '09007654321', null),                     -- 5: the old site changed the number
  pg_temp.row(pg_temp.code(14), '09001234567', null, '09001234567', null)) as p;              -- 14-15: back to run A's value
insert into t_res select 'dryB', pg_temp.go((select p from t_pb), false, pg_temp.d2(), null);
insert into t_res select 'applyB', pg_temp.go((select p from t_pb), true, pg_temp.d2(), (select id from t_run where k = 'rb'));
select is((select r->'protected_by_confirmation' from t_res where k = 'dryB'), (select r->'protected_by_confirmation' from t_res where k = 'applyB'),
  'R4-1: a dry run (NULL run id) of the next export counts the same protection as its apply');
select is((select r->'changes' from t_res where k = 'dryB'), (select r->'changes' from t_res where k = 'applyB'), 'R4-1: ... and the same changes');
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'applyB'), 1, 'run B protects guard 4 only: not 5 (the old site changed), not 14 (the failed run''s row says 09007777777: the sheet changed again, since = D2)');
select is((pg_temp.snap((select id from t_run where k = 'rb'), 4)).contact_since, pg_temp.d1(), 'case 4: the same number in another format keeps contact_since = D1');
select is((pg_temp.snap((select id from t_run where k = 'rb'), 4)).contact_number, '+63 900 123 4567', 'case 4: the snapshot keeps the raw cell, not a normalised one');
select is(pg_temp.phone(4), '09000000009', 'case 4: still protected in the next round');
select is((pg_temp.snap((select id from t_run where k = 'rb'), 5)).contact_since, pg_temp.d2(), 'case 5: the old site changed: contact_since = D2');
select is(pg_temp.phone(5), '09007654321', 'case 5: the guard confirmed before the change: overwritten');
-- rule 2, Rev 3: the failed run's row is the previous old-site state, so run B's value 09001234567 is a change from it
select is((pg_temp.snap((select id from t_run where k = 'rb'), 14)).contact_since, pg_temp.d2(), 'cases 14-15 (rule 2): since compares with the newest earlier snapshot of ANY run (the failed one): D2');
select is(pg_temp.phone(14), '09001234567', 'R1-B2: the guard confirmed BEFORE the failed run''s chunk wrote 09007777777; that value is not the guard''s, so the sheet wins on the retry (end value A)');
select is((select count(*)::int from public.old_site_guard_details where employee_id = pg_temp.eid(14)), 3, 'case 15: each run keeps its own row (A, the failed one, B)');
select pg_temp.fin((select id from t_run where k = 'rb'));

-- ---- 4b. runs C and D: a future-dated report (R1-B5), a second number the guard typed (R1-B6), an old-site "N/A" cell (R1-B9) --------------------------
create function pg_temp.d3() returns date language sql immutable as $f$ select date '2026-01-19' $f$;
create function pg_temp.d4() returns date language sql immutable as $f$ select date '2026-01-20' $f$;
select pg_temp.mk(40, '09000000001', 'single');  select pg_temp.rep(40, 1, timestamptz '2099-01-01');                                    -- R1-B5: the only report is dated 2099
select pg_temp.mk(41, '09000000001, 09000000004', 'single');  select pg_temp.rep(41, 1, pg_temp.pht(pg_temp.d3(), interval '2 days')); -- R1-B6: confirmed, two numbers
select pg_temp.mk(43, '09000000001, 09000000004', 'single');                                                                           -- R1-B6: two numbers, never confirmed
select pg_temp.mk(42, '09000000001', 'single');
insert into t_run select 'rc', pg_temp.mkrun(pg_temp.d3(), 'open');
insert into t_res select 'applyC', pg_temp.go(jsonb_build_array(
  pg_temp.row(pg_temp.code(40), '09000000002', null, '09000000002', null),
  pg_temp.row(pg_temp.code(41), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(43), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(42), null, null, null, 'N/A')), true, pg_temp.d3(), (select id from t_run where k = 'rc'));
select is(pg_temp.phone(40), '09000000002', 'R1-B5: a report dated in the future (written before the session guard) does not protect: the sheet wins');
select is(pg_temp.phone(41), '09000000001, 09000000004', 'R1-B6: the sheet''s first number alone does not delete the second number the guard confirmed');
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'applyC'), 0, 'R1-B6: ... and that keep is not counted as a protected difference');
select is(pg_temp.phone(43), '09000000001', 'R1-B6: an unconfirmed two-number value is still overwritten by the sheet');
select is((pg_temp.snap((select id from t_run where k = 'rc'), 42)).civil_status, 'N/A', 'R1-B9: the snapshot keeps an old-site "N/A" cell as written');
select pg_temp.fin((select id from t_run where k = 'rc'));
insert into t_run select 'rd', pg_temp.mkrun(pg_temp.d4(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(42), null, null, null, null)), true, pg_temp.d4(), (select id from t_run where k = 'rd'));
-- Rev 4 F5: "N/A" and a blank cell are both unreadable and are skipped; no readable row exists for this guard, so the since is the run's own day
select is((pg_temp.snap((select id from t_run where k = 'rd'), 42)).civil_status_since, pg_temp.d4(), 'R1-B9 (F5): a stored "N/A" is not a readable earlier value, so a blank cell after it starts at its own day D4 (never protects: nothing to write)');
select pg_temp.fin((select id from t_run where k = 'rd'));

-- ---- 4c. runs that did not finish ok must not turn a sheet value into the guard's (R2-B2, R2-B3) ----------------------------------------------------
-- R2-B2 ends at the guard's value (a blank cell in a failed run is skipped by rule 2); R2-B3 ends at the sheet's (the interrupted run's row holds the new number).
create function pg_temp.e1() returns date language sql immutable as $f$ select date '2026-02-02' $f$;
create function pg_temp.e2() returns date language sql immutable as $f$ select date '2026-02-09' $f$;
create function pg_temp.e3() returns date language sql immutable as $f$ select date '2026-02-16' $f$;
select pg_temp.mk(50, '09000000001', 'single');   -- R2-B2: a blank cell in a failed run
select pg_temp.mk(51, '09000000001', 'single');   -- R2-B3: an interrupted run left open
insert into t_run select 's1', pg_temp.mkrun(pg_temp.e1(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(50), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(51), '09000000001', null, '09000000001', null)),
  true, pg_temp.e1(), (select id from t_run where k = 's1'));
select pg_temp.fin((select id from t_run where k = 's1'));
-- after sheet 1 both guards confirm another number (09000000005)
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(50), pg_temp.eid(51));
select pg_temp.rep(50, 1, pg_temp.pht(pg_temp.e1(), interval '3 days'));
select pg_temp.rep(51, 1, pg_temp.pht(pg_temp.e1(), interval '3 days'));
-- a failed run whose chunk saw a BLANK phone for guard 50 (a blank cell never writes)
insert into t_run select 'f50', pg_temp.mkrun(pg_temp.e2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(50), null, null, null, null)), true, pg_temp.e2(), (select id from t_run where k = 'f50'));
select pg_temp.fin((select id from t_run where k = 'f50'), false);
-- a newer sheet changes guard 51's number (the guard's confirmation is older than that change) and the runner stops before closing the run
insert into t_run select 'x51', pg_temp.mkrun(pg_temp.e2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(51), '09000000003', null, '09000000003', null)), true, pg_temp.e2(), (select id from t_run where k = 'x51'));
select is(pg_temp.phone(51), '09000000003', 'R2-B3 fixture: the interrupted run''s chunk committed the sheet''s new number');
-- the retry uses the first sheet again
insert into t_run select 'r5', pg_temp.mkrun(pg_temp.e3(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(50), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(51), '09000000001', null, '09000000001', null)),
  true, pg_temp.e3(), (select id from t_run where k = 'r5'));
select is(pg_temp.phone(50), '09000000005', 'R2-B2: a blank cell in a failed run wrote nothing, so the guard''s confirmed number survives the retry');
select is(pg_temp.phone(51), '09000000001', 'R2-B3: the number an interrupted run imported is not the guard''s: the sheet wins on the retry');
select pg_temp.fin((select id from t_run where k = 'x51'), false);
select pg_temp.fin((select id from t_run where k = 'r5'));

-- ---- 4d. failed runs and unreadable cells (R3-B1, R3-B2) --------------------------------------------------------------------------------------------------
-- R3-B1: a civil cell outside the parser's list is skipped for the civil field (the retry compares with the older readable row, 60 ends at the guard's value);
-- digit-free phone text IS a readable observation (61 ends at the sheet's). R3-B2: a later chunk's blank cell keeps the earlier chunk's cell and since (62 ends at the sheet's).
create function pg_temp.h1() returns date language sql immutable as $f$ select date '2026-03-02' $f$;
create function pg_temp.h2() returns date language sql immutable as $f$ select date '2026-03-09' $f$;
create function pg_temp.h3() returns date language sql immutable as $f$ select date '2026-03-16' $f$;
create function pg_temp.n1() returns date language sql immutable as $f$ select date '2026-03-23' $f$;
create function pg_temp.n2() returns date language sql immutable as $f$ select date '2026-03-30' $f$;
create function pg_temp.n3() returns date language sql immutable as $f$ select date '2026-04-06' $f$;
create function pg_temp.p1() returns date language sql immutable as $f$ select date '2026-04-13' $f$;
create function pg_temp.p2() returns date language sql immutable as $f$ select date '2026-04-20' $f$;
create function pg_temp.p3() returns date language sql immutable as $f$ select date '2026-04-27' $f$;
select pg_temp.mk(60, '09000000001', 'single');   -- R3-B1: a civil cell the parser cannot read, in a failed run
select pg_temp.mk(61, '09000000001', 'single');   -- R3-B1: digit-free phone text the failed chunk wrote
select pg_temp.mk(62, '09000000001', 'single');   -- R3-B2: two chunks of one failed run, the second with a blank cell for the guard
insert into t_run select 'g1', pg_temp.mkrun(pg_temp.h1(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(60), null, 'single', null, 'single'), pg_temp.row(pg_temp.code(61), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(62), '09000000001', null, '09000000001', null)), true, pg_temp.h1(), (select id from t_run where k = 'g1'));
select pg_temp.fin((select id from t_run where k = 'g1'));
-- after sheet 1 the guards confirm another civil status / number
update public.employees set civil_status = 'married' where id = pg_temp.eid(60);
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(61), pg_temp.eid(62));
select pg_temp.rep(60, 1, pg_temp.pht(pg_temp.h1(), interval '2 days'));
select pg_temp.rep(61, 1, pg_temp.pht(pg_temp.h1(), interval '2 days'));
select pg_temp.rep(62, 1, pg_temp.pht(pg_temp.h1(), interval '2 days'));
-- a failed run: 60's civil cell is outside the allowed list (the parser sends nothing), 61 gets digit-free text, 62 gets a number in chunk 1 and a blank in chunk 2
insert into t_run select 'g2', pg_temp.mkrun(pg_temp.h2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(60), null, null, null, 'pending'), pg_temp.row(pg_temp.code(61), 'unlisted', null, 'unlisted', null),
  pg_temp.row(pg_temp.code(62), '09000000003', null, '09000000003', null)), true, pg_temp.h2(), (select id from t_run where k = 'g2'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(62), null, null, null, null)), true, pg_temp.h2(), (select id from t_run where k = 'g2'));
select pg_temp.fin((select id from t_run where k = 'g2'), false);
select is(pg_temp.phone(61), 'unlisted', 'R3-B1 fixture: the failed run''s chunk wrote the digit-free text');
select is(pg_temp.phone(62), '09000000003', 'R3-B2 fixture: a blank row in a later chunk left the number chunk 1 wrote');
select is((pg_temp.snap((select id from t_run where k = 'g2'), 62)).contact_number || ' / ' || (pg_temp.snap((select id from t_run where k = 'g2'), 62)).contact_since, '09000000003 / ' || pg_temp.h2(), 'R3-B2 (F1a): the later blank chunk kept the earlier chunk''s cell and its since');
select is((pg_temp.snap((select id from t_run where k = 'g2'), 60)).civil_status || ' / ' || (pg_temp.snap((select id from t_run where k = 'g2'), 60)).civil_status_since, 'pending / ' || pg_temp.h1(), 'R3-B1 (F5): an unreadable civil cell is stored as written and carries the since of the last readable row (H1)');
insert into t_run select 'g3', pg_temp.mkrun(pg_temp.h3(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(60), null, 'single', null, 'single'), pg_temp.row(pg_temp.code(61), '09000000001', null, '09000000001', null),
  pg_temp.row(pg_temp.code(62), '09000000001', null, '09000000001', null)), true, pg_temp.h3(), (select id from t_run where k = 'g3'));
select is(pg_temp.civil(60), 'married', 'R3-B1: an unreadable civil cell in a failed run is skipped (falls back to the older readable row): the guard''s earlier confirmation still protects on the retry');
select is(pg_temp.phone(61), '09000000001', 'R3-B1: digit-free text a failed run wrote is not the guard''s: the sheet wins on the retry');
select is(pg_temp.phone(62), '09000000001', 'R3-B2: a number written by an earlier chunk of a failed run is not the guard''s even when a later chunk had a blank row');
select pg_temp.fin((select id from t_run where k = 'g3'));

-- R4-B1: guard 66: sheet 1 says A, the guard confirms B, a failed sheet 2 writes C in chunk 1 and repeats A in chunk 2. Since 20270124100500 (#2587, #2523) a guard whose rows (this chunk's
-- plus the run's own earlier chunks) hold a value the PREVIOUS run did not have is CHANGED: chunk 2 sees C in the run's own set, so A is dated to sheet 2, the confirmation (older
-- than that sheet) does not protect it and A is written: the retry also ends at A (as one chunk [C, A] would).
-- R4-B2: guard 67: sheet 1 says A, the guard confirms B, a failed sheet 2 sends B (nothing to change), the retry sends A. The failed run's row now says B, so A is a change
-- from it and the sheet wins: owner-accepted 2026-11-23 (a failed run that repeated the guard's number no longer lets the guard's older confirmation protect it).
select pg_temp.mk(66, '09000000001', 'single');
select pg_temp.mk(67, '09000000001', 'single');
insert into t_run select 'g4', pg_temp.mkrun(pg_temp.n1(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(66), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(67), '09000000001', null, '09000000001', null)),
  true, pg_temp.n1(), (select id from t_run where k = 'g4'));
select pg_temp.fin((select id from t_run where k = 'g4'));
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(66), pg_temp.eid(67));
select pg_temp.rep(66, 1, pg_temp.pht(pg_temp.n1(), interval '2 days'));
select pg_temp.rep(67, 1, pg_temp.pht(pg_temp.n1(), interval '2 days'));
insert into t_run select 'g5', pg_temp.mkrun(pg_temp.n2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(66), '09000000003', null, '09000000003', null), pg_temp.row(pg_temp.code(67), '09000000005', null, '09000000005', null)),
  true, pg_temp.n2(), (select id from t_run where k = 'g5'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(66), '09000000001', null, '09000000001', null)), true, pg_temp.n2(), (select id from t_run where k = 'g5'));
select pg_temp.fin((select id from t_run where k = 'g5'), false);
select is(pg_temp.phone(66), '09000000001', 'R4-B1 fixture: the failed run''s chunk 1 wrote C; chunk 2 repeats A, which sits beside a new value (C) in the run''s own rows, so it is dated to sheet 2 and is written');
select is((pg_temp.snap((select id from t_run where k = 'g5'), 66)).contact_number, '09000000001', 'R4-B1: the run''s snapshot holds the later chunk''s readable cell');
insert into t_run select 'g6', pg_temp.mkrun(pg_temp.n3(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(66), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(67), '09000000001', null, '09000000001', null)),
  true, pg_temp.n3(), (select id from t_run where k = 'g6'));
select is(pg_temp.phone(66), '09000000001', 'R4-B1: the retry ends at the sheet''s value A (the failed run''s set holds A dated sheet 2 and the guard''s report is older than that sheet)');
-- owner-accepted 2026-11-23: the failed run saw the guard's number, so the retry's A is a change from it and the sheet wins
select is(pg_temp.phone(67), '09000000001', 'R4-B2 (owner-accepted 2026-11-23): the failed run''s row holds the guard''s number, so the retry''s A is a change and the sheet wins');
select pg_temp.fin((select id from t_run where k = 'g6'));

-- R5-B1: guard 70: sheet 1 says 0900...01, the guard confirms "+63 900 000 0005"; a failed sheet 2 sends 09000000005 (same number, local spelling). The failed row
-- holds 05, so the retry's 01 is a change from it and the sheet wins: owner-accepted 2026-11-23.
-- R5-B2: guard 68: sheet 1 says A (09000000001 / single), a failed chunk of sheet 2 writes C (09000000003 / married) on P2, the guard confirms B (09000000005 /
-- widowed) at 14:00 the same day, the retry sends A again: the retry's since is its own day (A differs from the failed row), the confirmation is older, the sheet wins: owner-accepted 2026-11-23.
select pg_temp.mk(68, '09000000001', 'single');
select pg_temp.mk(70, '09000000001', 'single');
insert into t_run select 'g7', pg_temp.mkrun(pg_temp.p1(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(68), '09000000001', 'single', '09000000001', 'single'), pg_temp.row(pg_temp.code(70), '09000000001', null, '09000000001', null)),
  true, pg_temp.p1(), (select id from t_run where k = 'g7'));
select pg_temp.fin((select id from t_run where k = 'g7'));
update public.employees set contact_number = '+63 900 000 0005' where id = pg_temp.eid(70);
select pg_temp.rep(70, 1, pg_temp.pht(pg_temp.p1(), interval '2 days'));
insert into t_run select 'g8', pg_temp.mkrun(pg_temp.p2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(68), '09000000003', 'married', '09000000003', 'married'), pg_temp.row(pg_temp.code(70), '09000000005', null, '09000000005', null)),
  true, pg_temp.p2(), (select id from t_run where k = 'g8'));
select pg_temp.fin((select id from t_run where k = 'g8'), false);
select is(pg_temp.phone(68) || ' / ' || pg_temp.civil(68), '09000000003 / married', 'R5-B2 fixture: the failed chunk wrote C');
select is(pg_temp.phone(70), '09000000005', 'R5-B1 fixture: the failed chunk wrote the local spelling of the guard''s number');
-- the guard confirms B at 14:00 the same day the failed chunk wrote C
update public.employees set contact_number = '09000000005', civil_status = 'widowed' where id = pg_temp.eid(68);
select pg_temp.rep(68, 1, pg_temp.pht(pg_temp.p2(), interval '14 hours'));
insert into t_run select 'g9', pg_temp.mkrun(pg_temp.p3(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(68), '09000000001', 'single', '09000000001', 'single'), pg_temp.row(pg_temp.code(70), '09000000001', null, '09000000001', null)),
  true, pg_temp.p3(), (select id from t_run where k = 'g9'));
select is(pg_temp.phone(68), '09000000001', 'R5-B2 (owner-accepted 2026-11-23): the retry carries A, a change from the failed row, so its since is its own day and the sheet wins over the same-day confirmation');
select is(pg_temp.civil(68), 'single', 'R5-B2 (owner-accepted 2026-11-23): and so does the civil status');
select is(pg_temp.phone(70), '09000000001', 'R5-B1 (owner-accepted 2026-11-23): the failed run''s row holds the guard''s number in another spelling; the retry''s 01 is a change from it and the sheet wins');
select pg_temp.fin((select id from t_run where k = 'g9'));

-- ---- 4e. a report pulled back from the future is never a confirmation (R3-B3) ------------------------------------------------------------------------
create function pg_temp.k1() returns date language sql immutable as $f$ select date '2026-06-01' $f$;
create function pg_temp.k2() returns date language sql immutable as $f$ select date '2026-06-08' $f$;
select pg_temp.mk(63, '09000000001', 'single');   -- its only report was dated in the future and repaired to now()
select pg_temp.mk(64, '09000000001', 'single');   -- an ordinary report made now
select pg_temp.rep(63, 1, timestamptz '2099-01-01');
update public.accessibility_reports set submitted_at = now(), submitted_at_repaired = true where employee_id = pg_temp.eid(63);   -- what the migration's pull-back does
select pg_temp.rep(64, 1, now());
insert into t_run select 'k1', pg_temp.mkrun(pg_temp.k1(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(63), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(64), '09000000001', null, '09000000001', null)),
  true, pg_temp.k1(), (select id from t_run where k = 'k1'));
select pg_temp.fin((select id from t_run where k = 'k1'));
insert into t_run select 'k2', pg_temp.mkrun(pg_temp.k2(), 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(63), '09000000002', null, '09000000002', null), pg_temp.row(pg_temp.code(64), '09000000002', null, '09000000002', null)),
  true, pg_temp.k2(), (select id from t_run where k = 'k2'));
select is(pg_temp.phone(63), '09000000002', 'R3-B3: a report repaired from a future date does not protect the guard''s number: the sheet wins');
select is(pg_temp.phone(64), '09000000001', 'R3-B3: an ordinary report made at the same moment does protect it');
select pg_temp.fin((select id from t_run where k = 'k2'));

-- ---- 4f. rule 1: an apply never goes back to an older sheet than one already committed -----------------------------------------------------------------------
-- Failure caught: a retry or an out-of-date re-export applied after a newer sheet's chunk committed would put the older sheet's values back over the newer ones.
select pg_temp.mk(80, '09000000001', 'single');
insert into t_run select 'u1', pg_temp.mkrun(date '2026-07-01', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(80), '09000000002', null, '09000000002', null)), true, date '2026-07-01', (select id from t_run where k = 'u1'));
select pg_temp.fin((select id from t_run where k = 'u1'));
insert into t_run select 'u0', pg_temp.mkrun(date '2026-06-20', 'open');   -- the newest run, but its sheet is older than the committed 2026-07-01 apply
create temp table t_pu as select jsonb_build_array(pg_temp.row(pg_temp.code(80), '09000000003', null, '09000000003', null)) as p;
select throws_ok($$ select pg_temp.go((select p from t_pu), true, date '2026-06-20', (select id from t_run where k = 'u0')) $$, '22023',
  'roster import apply refused: export day 2026-06-20 is older than export day 2026-07-01 of an earlier run that already committed', 'rule 1 deny: an export day older than an earlier committed apply is refused (22023)');
select is(pg_temp.phone(80), '09000000002', 'rule 1 deny: the refused apply wrote no employee change');
select is((select count(*)::int from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'u0')), 0, 'rule 1 deny: ... and no snapshot row');
select pg_temp.fin((select id from t_run where k = 'u0'), false);
-- same day as the committed apply: a retry of the same sheet, or a re-export the same day
insert into t_run select 'u1b', pg_temp.mkrun(date '2026-07-01', 'open');
select lives_ok($$ select pg_temp.go((select p from t_pu), true, date '2026-07-01', (select id from t_run where k = 'u1b')) $$, 'rule 1 allow: the same export day is applied');
select is(pg_temp.phone(80), '09000000003', 'rule 1 allow: ... and written');
select pg_temp.fin((select id from t_run where k = 'u1b'));
-- an abandoned run (opened, never applied: no snapshot rows) must not block an older sheet that is not older than any committed apply
insert into t_run select 'ua', pg_temp.mkrun(date '2026-08-01', 'open');
select pg_temp.fin((select id from t_run where k = 'ua'), false);
insert into t_run select 'ub', pg_temp.mkrun(date '2026-07-15', 'open');
select lives_ok($$ select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(80), '09000000004', null, '09000000004', null)), true, date '2026-07-15', (select id from t_run where k = 'ub')) $$,
  'rule 1 allow: an abandoned run with no snapshot rows (day 2026-08-01) does not block a later run with an earlier sheet day');
select is(pg_temp.phone(80), '09000000004', 'rule 1 allow: ... and the apply wrote');
select pg_temp.fin((select id from t_run where k = 'ub'));
-- the owner-go repair: a failed run whose sheet was wrong committed a chunk (later day); deleting its snapshot rows lets the right, older sheet apply
insert into t_run select 'uc', pg_temp.mkrun(date '2026-09-01', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(80), '09000000005', null, '09000000005', null)), true, date '2026-09-01', (select id from t_run where k = 'uc'));
select pg_temp.fin((select id from t_run where k = 'uc'), false);
insert into t_run select 'ud', pg_temp.mkrun(date '2026-08-15', 'open');
create temp table t_pd as select jsonb_build_array(pg_temp.row(pg_temp.code(80), '09000000006', null, '09000000006', null)) as p;
select throws_ok($$ select pg_temp.go((select p from t_pd), true, date '2026-08-15', (select id from t_run where k = 'ud')) $$, '22023', null, 'rule 1 deny: the failed run''s committed chunk (2026-09-01) blocks the older sheet');
delete from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'uc');   -- the repair: run by the database owner, with the owner's go
select lives_ok($$ select pg_temp.go((select p from t_pd), true, date '2026-08-15', (select id from t_run where k = 'ud')) $$, 'rule 1 allow: after the repair deleted the bad run''s snapshot rows the older apply is allowed');
select is(pg_temp.phone(80), '09000000006', 'rule 1 allow: ... and written');
select pg_temp.fin((select id from t_run where k = 'ud'));

-- ---- 4g. a later HR edit wins over the sheet (the guard confirmed B, HR set H, the sheet still says A) ------------------------------------------------------
select pg_temp.mk(82, '09000000001', 'single');
insert into t_run select 'v1', pg_temp.mkrun(date '2026-10-01', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(82), '09000000001', null, '09000000001', null)), true, date '2026-10-01', (select id from t_run where k = 'v1'));
select pg_temp.fin((select id from t_run where k = 'v1'));
update public.employees set contact_number = '09000000005' where id = pg_temp.eid(82);                  -- the guard confirms B ...
select pg_temp.rep(82, 1, pg_temp.pht(date '2026-10-01', interval '2 days'));
update public.employees set contact_number = '09000000007' where id = pg_temp.eid(82);                  -- ... and HR then sets H
insert into t_run select 'v2', pg_temp.mkrun(date '2026-10-08', 'open');
insert into t_res select 'applyV2', pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(82), '09000000001', null, '09000000001', null)), true, date '2026-10-08', (select id from t_run where k = 'v2'));
select is(pg_temp.phone(82), '09000000007', 'HR edit wins: ewiapp''s current value H stays (not the report''s B, not the sheet''s A)');
select is((select (r->'protected_by_confirmation'->>'contact_number')::int from t_res where k = 'applyV2'), 1, 'HR edit wins: ... and it is counted as protected');
select pg_temp.fin((select id from t_run where k = 'v2'));

-- ---- 4h. an unreadable cell between two readable ones carries the since (A -> "N/A" -> A and A -> blank -> A) ---------------------------------------------
select pg_temp.mk(83, '09000000001', 'single');
select pg_temp.mk(84, '09000000001', 'single');
insert into t_run select 'w1', pg_temp.mkrun(date '2026-10-15', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(83), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(84), '09000000001', null, '09000000001', null)),
  true, date '2026-10-15', (select id from t_run where k = 'w1'));
select pg_temp.fin((select id from t_run where k = 'w1'));
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(83), pg_temp.eid(84));
select pg_temp.rep(83, 1, pg_temp.pht(date '2026-10-15', interval '2 days'));
select pg_temp.rep(84, 1, pg_temp.pht(date '2026-10-15', interval '2 days'));
insert into t_run select 'w2', pg_temp.mkrun(date '2026-10-22', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(83), null, null, 'N/A', null), pg_temp.row(pg_temp.code(84), null, null, null, null)), true, date '2026-10-22', (select id from t_run where k = 'w2'));
select is((pg_temp.snap((select id from t_run where k = 'w2'), 83)).contact_since, date '2026-10-15', 'A -> "N/A": the placeholder row carries the since of the last readable row');
select is((pg_temp.snap((select id from t_run where k = 'w2'), 84)).contact_since, date '2026-10-15', 'A -> blank: the blank row carries the since too');
select pg_temp.fin((select id from t_run where k = 'w2'));
insert into t_run select 'w3', pg_temp.mkrun(date '2026-10-29', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(83), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(84), '09000000001', null, '09000000001', null)),
  true, date '2026-10-29', (select id from t_run where k = 'w3'));
select is((pg_temp.snap((select id from t_run where k = 'w3'), 83)).contact_since, date '2026-10-15', 'A -> "N/A" -> A: no reset, since stays at the first sighting');
select is((pg_temp.snap((select id from t_run where k = 'w3'), 84)).contact_since, date '2026-10-15', 'A -> blank -> A: no reset either');
select is(pg_temp.phone(83) || ' / ' || pg_temp.phone(84), '09000000005 / 09000000005', 'A -> placeholder/blank -> A: the guard''s confirmation (after the first sighting) still protects');
select pg_temp.fin((select id from t_run where k = 'w3'));

-- ---- 4i. the Manila midnight after a CHANGED value on a retry day (D+1 export -> cutoff D+2 00:00) and two reports on one timestamp -----------------------------
select pg_temp.mk(87, '09000000001', 'single');
select pg_temp.mk(88, '09000000001', 'single');
select pg_temp.mk(89, '09000000001', 'single');
insert into t_run select 'x1', pg_temp.mkrun(date '2026-11-01', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(87), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(88), '09000000001', null, '09000000001', null)),
  true, date '2026-11-01', (select id from t_run where k = 'x1'));
select pg_temp.fin((select id from t_run where k = 'x1'));
select pg_temp.rep(87, 1, pg_temp.pht(date '2026-11-03', interval '0') - interval '1 microsecond');   -- one microsecond before D+2 00:00 Asia/Manila
select pg_temp.rep(88, 1, pg_temp.pht(date '2026-11-03', interval '0'));                                -- exactly at it
insert into t_run select 'x2', pg_temp.mkrun(date '2026-11-02', 'open');                                -- the old site's number changed on D+1 = 2026-11-02
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(87), '09000000002', null, '09000000002', null), pg_temp.row(pg_temp.code(88), '09000000002', null, '09000000002', null)),
  true, date '2026-11-02', (select id from t_run where k = 'x2'));
select is(pg_temp.phone(87), '09000000002', 'midnight: a report one microsecond before D+2 00:00 Manila does not protect a number that changed on D+1');
select is(pg_temp.phone(88), '09000000001', 'midnight: a report exactly at D+2 00:00 Manila protects it');
select pg_temp.fin((select id from t_run where k = 'x2'));
-- two reports with one timestamp: the pick is deterministic (submitted_at DESC, id DESC) and counts the guard once
insert into t_run select 'y1', pg_temp.mkrun(date '2026-11-10', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(89), '09000000001', null, '09000000001', null)), true, date '2026-11-10', (select id from t_run where k = 'y1'));
select pg_temp.fin((select id from t_run where k = 'y1'));
update public.employees set contact_number = '09000000005' where id = pg_temp.eid(89);
select pg_temp.rep(89, 1, pg_temp.pht(date '2026-11-11', interval '5 hours'));
select pg_temp.rep(89, 1, pg_temp.pht(date '2026-11-11', interval '5 hours'));
insert into t_run select 'y2', pg_temp.mkrun(date '2026-11-12', 'open');
insert into t_res select 'applyY2', pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(89), '09000000001', null, '09000000001', null)), true, date '2026-11-12', (select id from t_run where k = 'y2'));
select is(pg_temp.phone(89), '09000000005', 'two reports on one timestamp: the guard''s number is kept');
select is((select r->'protected_by_confirmation' from t_res where k = 'applyY2'), jsonb_build_object('contact_number', 1, 'civil_status', 0, 'guards', 1), 'two reports on one timestamp: the guard is counted once');
select pg_temp.fin((select id from t_run where k = 'y2'));

-- ---- 4j. review round 1: chunk-independent snapshot (B1), phone cells the parser skips (B5), digit-free texts (B6), a re-dated run (B2) ------------------
-- R1-B5 / R1-B6: sheet 1 (c1) says A for guard 86 and 'unlisted' for 95 and 96; the guards confirm other values; sheet 2 (c2) has a cell the parser skips for 86 (", 0900...":
-- empty first segment), 'office only' for 95 (the old site changed) and 'unlisted' again for 96; sheet 3 (c3) repeats A for 86.
select pg_temp.mk(86, '09000000001', 'single');
select pg_temp.mk(95, '09000000001', 'single');
select pg_temp.mk(96, '09000000001', 'single');
insert into t_run select 'c1', pg_temp.mkrun(date '2026-11-13', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(86), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(95), 'unlisted', null, 'unlisted', null),
  pg_temp.row(pg_temp.code(96), 'unlisted', null, 'unlisted', null)), true, date '2026-11-13', (select id from t_run where k = 'c1'));
select pg_temp.fin((select id from t_run where k = 'c1'));
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(86), pg_temp.eid(95));
update public.employees set contact_number = 'office only' where id = pg_temp.eid(96);
select pg_temp.rep(86, 1, pg_temp.pht(date '2026-11-13', interval '30 hours'));
select pg_temp.rep(95, 1, pg_temp.pht(date '2026-11-13', interval '30 hours'));
select pg_temp.rep(96, 1, pg_temp.pht(date '2026-11-13', interval '30 hours'));
insert into t_run select 'c2', pg_temp.mkrun(date '2026-11-15', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(86), null, null, ', 09000000001', null), pg_temp.row(pg_temp.code(95), 'office only', null, 'office only', null),
  pg_temp.row(pg_temp.code(96), 'unlisted', null, 'unlisted', null)), true, date '2026-11-15', (select id from t_run where k = 'c2'));
select is(pg_temp.phone(95), 'office only', 'R1-B6: the old site changed ''unlisted'' to ''office only'' after the guard confirmed: the sheet wins (two different digit-free texts are not equal)');
select is(pg_temp.phone(96), 'office only', 'R1-B6: the guard confirmed ''office only'' against an unchanged ''unlisted'' sheet: the confirmation protects');
select pg_temp.fin((select id from t_run where k = 'c2'));
insert into t_run select 'c3', pg_temp.mkrun(date '2026-11-16', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(86), '09000000001', null, '09000000001', null)), true, date '2026-11-16', (select id from t_run where k = 'c3'));
select is(pg_temp.phone(86), '09000000005', 'R1-B5: a cell the parser skips (empty first segment) is no observation: A, ", A", A keeps the since, the guard''s confirmation protects');
select pg_temp.fin((select id from t_run where k = 'c3'));

-- R1-B1: guard 85 appears twice in ONE chunk, a number and then a blank cell; the snapshot must keep the readable cell and its since (as two chunks would), so that after
-- the guard confirms another number a later sheet repeating the first one is not taken for a change.
select pg_temp.mk(85, '09000000001', 'single');
insert into t_run select 'b1a', pg_temp.mkrun(date '2026-11-17', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(85), '09000000001', null, '09000000001', null), pg_temp.row(pg_temp.code(85), null, null, null, null)), true, date '2026-11-17', (select id from t_run where k = 'b1a'));
select is((pg_temp.snap((select id from t_run where k = 'b1a'), 85)).contact_number || ' / ' || (pg_temp.snap((select id from t_run where k = 'b1a'), 85)).contact_since, '09000000001 / 2026-11-17', 'R1-B1: a blank duplicate AFTER the number in one chunk keeps the readable cell and its since');
select pg_temp.fin((select id from t_run where k = 'b1a'));
update public.employees set contact_number = '09000000005' where id = pg_temp.eid(85);
select pg_temp.rep(85, 1, pg_temp.pht(date '2026-11-17', interval '2 days'));
insert into t_run select 'b1b', pg_temp.mkrun(date '2026-11-20', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(85), '09000000001', null, '09000000001', null)), true, date '2026-11-20', (select id from t_run where k = 'b1b'));
select is(pg_temp.phone(85), '09000000005', 'R1-B1: the sheet repeating the first number is not a change: the guard''s later confirmation still protects');
select pg_temp.fin((select id from t_run where k = 'b1b'));

-- R2-B1 / R2-B2 (owner decision 2026-11-23): the import NEVER matches a DMC placeholder by name. A codeless sheet row whose name is a placeholder's is a NEW person:
-- the placeholder keeps its (empty) personal fields, status and store, so a later claim of the placeholder for a same-name guard hands out a clean row.
insert into public.clients (id, name) values ('b1b1b1b1-0000-4000-8000-0000000000c1', 'pgTAP OSD client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b1b1b1b1-0000-4000-8000-0000000000d1', 'pgTAP OSD store', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.employees (id, employee_type, status, first_name, last_name, guard_code, start_date, is_placeholder, detachment_id, placeholder_open_key, placeholder_name_key)
values (pg_temp.eid(98), 'guard', 'resigned', 'Test', 'Placeholder98', null, date '2024-01-01', true, 'b1b1b1b1-0000-4000-8000-0000000000d1', 'placeholder98, test', 'placeholder98, test');
select is((select placeholder_open_key from public.employees where id = pg_temp.eid(98)), 'placeholder98, test', 'R2-B1 fixture: the placeholder holds the open key of its name');
create temp table t_ph (n int primary key, id uuid);
create function pg_temp.ph_row() returns jsonb language sql immutable as $f$
  select jsonb_build_object('name', 'Placeholder98, Test', 'contact_number', '09000000009', 'sss_number', '99-9999999-9', 'birth_date', '1980-02-02', 'old_site_contact', '09000000009', 'old_site_street', '2 Test Street')
$f$;
insert into t_run select 'ph1', pg_temp.mkrun(date '2026-11-21', 'open');
insert into t_res select 'applyPh', pg_temp.go(jsonb_build_array(pg_temp.ph_row()), true, date '2026-11-21', (select id from t_run where k = 'ph1'));
select is((select (r->'match'->>'name')::int || '/' || (r->'match'->>'inserted')::int from t_res where k = 'applyPh'), '0/1', 'R2-B1 deny: the codeless row whose name is a placeholder''s matches nothing by name and is inserted as a new person');
select is((select concat_ws('|', contact_number, sss_number, birth_date::text, status, detachment_id::text, is_placeholder::text) from public.employees where id = pg_temp.eid(98)),
  'resigned|b1b1b1b1-0000-4000-8000-0000000000d1|true', 'R2-B1 deny: the placeholder''s phone, SSS, birth date, status and store are untouched');
insert into t_ph select 1, e.id from public.employees e where lower(e.full_name) = 'placeholder98, test' and e.id <> pg_temp.eid(98);
select is((select count(*)::int from t_ph), 1, 'R2-B1 allow: exactly one other employee now holds the name');
select is((select concat_ws('|', e.contact_number, e.sss_number, e.is_placeholder::text) from public.employees e where e.id = (select id from t_ph where n = 1)), '09000000009|99-9999999-9|false',
  'R2-B1 allow: the new employee is not a placeholder and holds the sheet''s phone and SSS');
select is((select count(*)::int from public.old_site_guard_details where employee_id = (select id from t_ph where n = 1) and contact_number = '09000000009'), 1, 'R2-B1 allow: the new employee has one snapshot row');
select is((select count(*)::int from public.old_site_guard_details where employee_id = pg_temp.eid(98)), 0, 'R2-B1 deny: nothing is saved under the placeholder''s id');
select pg_temp.fin((select id from t_run where k = 'ph1'));
-- the second run matches the new employee by name (no third employee) and still leaves the placeholder alone
insert into t_run select 'ph2', pg_temp.mkrun(date '2026-11-22', 'open');
insert into t_res select 'applyPh2', pg_temp.go(jsonb_build_array(pg_temp.ph_row()), true, date '2026-11-22', (select id from t_run where k = 'ph2'));
select is((select (r->'match'->>'name')::int || '/' || (r->'match'->>'inserted')::int from t_res where k = 'applyPh2'), '1/0', 'R2-B1 allow: a second run matches the new employee by name and inserts nobody');
select is((select count(*)::int from public.employees where lower(full_name) = 'placeholder98, test'), 2, 'R2-B1: still two employees with the name (the placeholder and the new person), no third');
select is((select count(*)::int from public.old_site_guard_details where employee_id = pg_temp.eid(98)), 0, 'R2-B1 deny: the second run saves nothing under the placeholder either');
select pg_temp.fin((select id from t_run where k = 'ph2'));
-- end to end: the app's claim of the placeholder (its real history list, lib/dmc/placeholder-history-inventory.json) reuses it with no phone
select is((select c.outcome || '|' || (c.guard_id = pg_temp.eid(98))::text from public.dmc_claim_free_text_placeholder('b1b1b1b1-0000-4000-8000-0000000000d1', 'Placeholder98, Test', date '2026-11-01', date '2026-11-15',
  'b1b1b1b1-0000-4000-8000-0000000000a1', array[
  'dmc_added_guards.guard_id', 'dtr_entries.guard_id', 'guard_soundoffs.guard_id', 'back_to_duty_requests.guard_id',
  'beyond_12_hours.guard_id', 'beyond_12_hours.recalled_guard_id', 'duty_extensions.guard_id', 'leave_applications.guard_id',
  'leave_3rd_day_status.guard_id', 'undertime_reports.guard_id', 'branch_guard_slots.employee_id', 'guard_slot_history.old_employee_id',
  'guard_slot_history.new_employee_id', 'temp_out_guards.employee_id', 'non_conforming_tags.employee_id', 'deviation_actions.guard_id',
  'guard_uirs.guard_id', 'sa_inspections_sp.guard_id', 'sa_inspections_planet_sports_sp.guard_id', 'deployment_soundoffs.guard_id',
  'employee_offenses.employee_id', 'dar_entries.guard_id', 'dar_relief_coverage.relief_guard_id', 'biometric_violations.guard_id',
  'biometric_scan_events.guard_id', 'guard_requests.subject_guard_id', 'guard_request_coguard_votes.coguard_id', 'guard_movement_reports.guard_id',
  'augmentation_reports.augmenting_guard_id', 'augmentation_reports.covered_guard_id', 'dmc_line_items.guard_id', 'dtr_source_conflicts.guard_id',
  'dtr_conflict_resolutions.guard_id', 'guard_fatigue_alerts.guard_id', 'ias_records.guard_id', 'inspection_submissions.guard_id',
  'awol_cases.employee_id', 'disciplinary_records.employee_id', 'employee_memorandums.employee_id', 'biometric_unmapped_scans.resolved_to_employee_id',
  'arrival_discipline_escalations.guard_id', 'single_post_recon_escalations.guard_id', 'seven_day_duties.guard_id',
  'seven_day_advance_requests.guard_id', 'dtr_confirmation_audit.guard_id', 'sa_coverup_reviews.guard_id', 'timesheet_days.guard_id', 'timesheet_guards.guard_id', 'timesheet_requests.guard_id']) c), 'reused|true', 'R2-B1 end to end: the claim of the placeholder after an import reuses the same placeholder');
select is(pg_temp.phone(98), null, 'R2-B1 end to end: ... and the reused placeholder carries no phone from the sheet');

-- R2-B2: an apply whose only row is the placeholder-name row still records its export day (through the new person's snapshot), so an older sheet cannot follow it
insert into t_run select 'ph3', pg_temp.mkrun(date '2026-11-24', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.ph_row()), true, date '2026-11-24', (select id from t_run where k = 'ph3'));
select public.set_roster_import_export_day((select id from t_run where k = 'ph3'), date '2026-11-23');
select throws_ok($$ select pg_temp.go(jsonb_build_array(pg_temp.ph_row()), true, date '2026-11-23', (select id from t_run where k = 'ph3')) $$, '22023', null,
  'R2-B2 deny: after an apply whose only row was the placeholder-name row, an older export day is refused');
select pg_temp.fin((select id from t_run where k = 'ph3'), false);

-- R1-B2: an open run commits a chunk on 2026-12-10, is then re-dated to 2026-12-05 (inside the setter's window) and applies again: its own earlier rows are newer than the sheet
select pg_temp.mk(97, '09000000001', 'single');
insert into t_run select 'e1', pg_temp.mkrun(date '2026-12-10', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(97), '09000000002', null, '09000000002', null)), true, date '2026-12-10', (select id from t_run where k = 'e1'));
select public.set_roster_import_export_day((select id from t_run where k = 'e1'), date '2026-12-05');
select throws_ok($$ select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(97), '09000000003', null, '09000000003', null)), true, date '2026-12-05', (select id from t_run where k = 'e1')) $$, '22023', null,
  'R1-B2 rule 1 deny: a run re-dated to an older day after it committed a chunk cannot apply the older sheet over its own newer rows');
select is(pg_temp.phone(97), '09000000002', 'R1-B2: ... and the refused apply wrote nothing');
select pg_temp.fin((select id from t_run where k = 'e1'), false);

-- R2-B4: one chunk [B, A] for a guard whose previous sheet said A saves what the same rows split over two chunks save. Since 20270124100500 (#2587) a new value among the guard's rows (B)
-- makes every readable row of the guard the export day's, in one chunk and, through the run's own saved set, in the second chunk of a split. Guard 71 in one call, guard 72 in two calls, the guard's confirmation in between sheets.
select pg_temp.mk(71, '09000000001', 'single');
select pg_temp.mk(72, '09000000001', 'single');
insert into t_run select 'q1', pg_temp.mkrun(date '2026-12-11', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(71), '09000000001', 'single', '09000000001', 'single'), pg_temp.row(pg_temp.code(72), '09000000001', 'single', '09000000001', 'single')),
  true, date '2026-12-11', (select id from t_run where k = 'q1'));
select pg_temp.fin((select id from t_run where k = 'q1'));
update public.employees set contact_number = '09000000005', civil_status = 'married' where id in (pg_temp.eid(71), pg_temp.eid(72));
select pg_temp.rep(71, 1, pg_temp.pht(date '2026-12-12', interval '3 hours'));
select pg_temp.rep(72, 1, pg_temp.pht(date '2026-12-12', interval '3 hours'));
insert into t_run select 'q2', pg_temp.mkrun(date '2026-12-14', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(71), '09000000002', 'married', '09000000002', 'married'), pg_temp.row(pg_temp.code(71), '09000000001', 'single', '09000000001', 'single')),
  true, date '2026-12-14', (select id from t_run where k = 'q2'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(72), '09000000002', 'married', '09000000002', 'married')), true, date '2026-12-14', (select id from t_run where k = 'q2'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(72), '09000000001', 'single', '09000000001', 'single')), true, date '2026-12-14', (select id from t_run where k = 'q2'));
select is((pg_temp.snap((select id from t_run where k = 'q2'), 72)).contact_number || ' / ' || (pg_temp.snap((select id from t_run where k = 'q2'), 72)).contact_since, '09000000001 / 2026-12-14',
  'R2-B4 fixture: split over two chunks, the last number A is saved with the export day (chunk 1 saved a new value B in the run''s own set)');
select is((pg_temp.snap((select id from t_run where k = 'q2'), 71)).contact_number || ' / ' || (pg_temp.snap((select id from t_run where k = 'q2'), 71)).contact_since, '09000000001 / 2026-12-14',
  'R2-B4: the same rows in ONE chunk save the same number with the same since (the export day: the pair holds a new value)');
select is((pg_temp.snap((select id from t_run where k = 'q2'), 71)).civil_status || ' / ' || (pg_temp.snap((select id from t_run where k = 'q2'), 71)).civil_status_since,
  (pg_temp.snap((select id from t_run where k = 'q2'), 72)).civil_status || ' / ' || (pg_temp.snap((select id from t_run where k = 'q2'), 72)).civil_status_since, 'R2-B4: the civil status and its since agree between one call and two');
select pg_temp.fin((select id from t_run where k = 'q2'));

-- R3-B1: the employee and the snapshot end on the SAME phone whatever the row order or chunking. Guards 71 / 72 above: one call vs two ends on the same number.
-- since 20270124100500 the guard's confirmation (2026-12-12) protects A, but only once that moment is past (a report dated after now() is ignored): so the property is equality, not a value
select is(pg_temp.phone(71), pg_temp.phone(72), 'R3-B1: duplicate direct rows in ONE call and the same rows in two calls leave the employee on the same number');
-- Guard 73 in one call, guard 74 over two: the previous sheet said A (0001), the guard then confirmed C (0005); the new sheet has a name-matched row A and, after it, a direct-code
-- row B (0002). The row that matches by name must not write A after the direct row wrote B: the employee ends on the number the snapshot keeps (the last readable row, B).
select pg_temp.mk(73, '09000000001', 'single');
select pg_temp.mk(74, '09000000001', 'single');
insert into t_run select 'r1', pg_temp.mkrun(date '2026-12-15', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(73), '09000000001', 'single', '09000000001', 'single'), pg_temp.row(pg_temp.code(74), '09000000001', 'single', '09000000001', 'single')),
  true, date '2026-12-15', (select id from t_run where k = 'r1'));
select pg_temp.fin((select id from t_run where k = 'r1'));
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(73), pg_temp.eid(74));
select pg_temp.rep(73, 1, pg_temp.pht(date '2026-12-16', interval '3 hours'));
select pg_temp.rep(74, 1, pg_temp.pht(date '2026-12-16', interval '3 hours'));
insert into t_run select 'r2', pg_temp.mkrun(date '2026-12-18', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(null, '09000000001', 'single', '09000000001', 'single') || jsonb_build_object('name', 'Guard73, Test'),
                                    pg_temp.row(pg_temp.code(73), '09000000002', 'single', '09000000002', 'single')), true, date '2026-12-18', (select id from t_run where k = 'r2'));
select pg_temp.go(jsonb_build_array(pg_temp.row(null, '09000000001', 'single', '09000000001', 'single') || jsonb_build_object('name', 'Guard74, Test')), true, date '2026-12-18', (select id from t_run where k = 'r2'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(74), '09000000002', 'single', '09000000002', 'single')), true, date '2026-12-18', (select id from t_run where k = 'r2'));
select is(pg_temp.phone(74), '09000000002', 'R3-B1 fixture: split over two calls, the guard ends on the last row''s number B');
select is(pg_temp.phone(73), pg_temp.phone(74), 'R3-B1: the same rows in ONE call (a name-matched row A before a direct row B) leave the employee on the same number as two calls');
select is(pg_temp.phone(73), (pg_temp.snap((select id from t_run where k = 'r2'), 73)).contact_number, 'R3-B1: ... and that number is the one the snapshot saved');
select pg_temp.fin((select id from t_run where k = 'r2'));

-- R3-B2: an open placeholder (is_placeholder with NO guard code) is never matched by name, but a placeholder that was given a guard code is a real guard and is
select pg_temp.mk(75, '09000000001', 'single');
update public.employees set is_placeholder = true, first_name = 'Coded', last_name = 'Placeholder75' where id = pg_temp.eid(75);
select is((select is_placeholder::text || '/' || (guard_code is not null)::text from public.employees where id = pg_temp.eid(75)), 'true/true', 'R3-B2 fixture: a guard with a code whose is_placeholder flag is still true');
insert into t_run select 'r3', pg_temp.mkrun(date '2026-12-20', 'open');
insert into t_res select 'applyCoded', pg_temp.go(jsonb_build_array(pg_temp.row(null, '09000000007', null, '09000000007', null) || jsonb_build_object('name', 'Placeholder75, Coded')), true, date '2026-12-20', (select id from t_run where k = 'r3'));
select is((select (r->'match'->>'name')::int || '/' || (r->'match'->>'inserted')::int from t_res where k = 'applyCoded'), '1/0', 'R3-B2 allow: a codeless row with the name of a coded guard (flag still true) matches it by name, no second employee');
select pg_temp.fin((select id from t_run where k = 'r3'));

-- ---- 5. the Accessibility submit RPC: lock, recompute, timeout, ACL -------------------------------------------------------------
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.proname = 'submit_accessibility_report' and p.pronamespace = 'public'::regnamespace),
  array['lock_timeout=5s', 'search_path=public'], 'the submit RPC pins search_path and a 5 s lock_timeout');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.proname = 'submit_accessibility_report' and p.pronamespace = 'public'::regnamespace),
  array['authenticated=X/postgres', 'postgres=X/postgres', 'service_role=X/postgres'], 'the submit RPC ACL: owner, authenticated, service_role (no PUBLIC, no anon)');
select pg_temp.mk(30, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville' where id = pg_temp.eid(30);
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a1', 'role', 'authenticated')::text, true);
set local role authenticated;
-- "no changes" with the values the form showed (09000000001) while an import already wrote another one (below): the confirmation wins
reset role;
update public.employees set contact_number = '09000000002' where id = pg_temp.eid(30);
set local role authenticated;
create temp table t_sub (k text primary key, id uuid);
grant all on t_sub to authenticated;
insert into t_sub select 'a', public.submit_accessibility_report(pg_temp.eid(30), '09000000001', 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, false, '{}'::text[]);
reset role;
select is(pg_temp.phone(30), '09000000001', 'R3-1: a "no changes" report against a row an import changed under the open form restores the guard''s value');
select is((select had_changes from public.accessibility_reports where id = (select id from t_sub where k = 'a')), true, 'R3-1: the report records a change');
select ok((select 'contact_number' = any (changed_fields) from public.accessibility_reports where id = (select id from t_sub where k = 'a')), 'R3-1: ... naming contact_number');
select pg_temp.mk(31, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville' where id = pg_temp.eid(31);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(31), '09000000001', 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, false, '{}'::text[]);
reset role;
select is((select had_changes from public.accessibility_reports where employee_id = pg_temp.eid(31)), false, 'a genuine "no changes" report stays "no changes" (no false change from the recompute)');
-- R1-B3: HR edited the street and an import changed the phone while the guard's form was open; a "no changes" submit hits the phone mismatch only
select pg_temp.mk(32, '09000000001', 'single');
update public.employees set street = 'HR Street', city = 'Testville', contact_number = '09000000002' where id = pg_temp.eid(32);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(32), '09000000001', 'single', 'Old Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, false, '{}'::text[]);
reset role;
select is(pg_temp.phone(32), '09000000001', 'R1-B3: the phone the server recompute flagged is restored');
select is((select street from public.employees where id = pg_temp.eid(32)), 'HR Street', 'R1-B3: ... and the concurrent address edit survives a "no changes" submit');
-- R1-B10: an import already wrote the value the guard's form computed as a change
select pg_temp.mk(33, '09000000002', 'single');
update public.employees set street = '1 Test Street', city = 'Testville' where id = pg_temp.eid(33);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(33), '09000000002', 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, true, array['contact_number']);
reset role;
select is((select had_changes from public.accessibility_reports where employee_id = pg_temp.eid(33)), false, 'R1-B10: the locked row already holds the submitted number: the report is not a change');
select ok((select not ('contact_number' = any (changed_fields)) from public.accessibility_reports where employee_id = pg_temp.eid(33)), 'R1-B10: ... and does not list contact_number');
select is(pg_temp.phone(33), '09000000002', 'R1-B10: the employee keeps the value');
-- R2-B1: the guard changed only the phone; HR committed a new street after the form read the row (the form still carries the old one)
select pg_temp.mk(34, '09000000001', 'single');
update public.employees set street = 'HR Street', city = 'Testville' where id = pg_temp.eid(34);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(34), '09000000005', 'single', 'Old Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, true, array['contact_number']);
reset role;
select is(pg_temp.phone(34), '09000000005', 'R2-B1: the phone the guard changed is written');
select is((select street from public.employees where id = pg_temp.eid(34)), 'HR Street', 'R2-B1: ... and a street HR committed meanwhile is not reverted by a phone-only submit');
-- R1-B11: a hand-made call whose changed-fields array holds only a NULL element: the locked row still decides, so the changed phone is written and listed
select pg_temp.mk(35, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville' where id = pg_temp.eid(35);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(35), '09000000005', 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', null, null, true, array[null]::text[]);
reset role;
select is(pg_temp.phone(35), '09000000005', 'R1-B11: a NULL-only changed-fields array does not stop the changed phone from being written');
select is((select had_changes from public.accessibility_reports where employee_id = pg_temp.eid(35)), true, 'R1-B11: ... and the report records a change');
select ok((select 'contact_number' = any (changed_fields) from public.accessibility_reports where employee_id = pg_temp.eid(35)), 'R1-B11: ... naming contact_number');
-- R1-B3 (#2595): a field the form did not ask for arrives as NULL and keeps the LOCKED row's value, in the table and in the report snapshot.
-- HR corrected the barangay after the guard's form loaded; the guard changes only the phone and the form (Line 2 hidden) sends NULL for Line 2.
select pg_temp.mk(36, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(36);
update public.employees set barangay = 'HR Barangay' where id = pg_temp.eid(36);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(36), '09000000005', 'single', null, null, null, null, null, null, null, null, true, array['contact_number']);
reset role;
select is(pg_temp.phone(36), '09000000005', 'R1-B3 (#2595): the phone the guard changed is written');
select is((select barangay from public.employees where id = pg_temp.eid(36)), 'HR Barangay', 'R1-B3 (#2595): a key sent as NULL (not asked) keeps the barangay HR committed after the form loaded');
select is((select address_line_2 from public.accessibility_reports where employee_id = pg_temp.eid(36)), 'HR Barangay', 'R1-B3 (#2595): ... and the report records the locked value, not a stale or empty one');
-- a hand-made call that lists a NULL key as changed cannot clear the stored value or put the key in the report's list
select pg_temp.mk(37, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(37);
update public.employees set barangay = 'HR Barangay' where id = pg_temp.eid(37);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(37), '09000000001', 'single', null, null, null, null, null, null, null, null, true, array['address_line_2']);
reset role;
select is((select barangay from public.employees where id = pg_temp.eid(37)), 'HR Barangay', 'R1-B3 (#2595): a NULL key listed as changed does not clear the stored barangay');
select ok((select not ('address_line_2' = any (changed_fields)) and not had_changes from public.accessibility_reports where employee_id = pg_temp.eid(37)), 'R1-B3 (#2595): ... and the report does not list it');
-- a key the form DID ask for still takes the guard's value
select pg_temp.mk(38, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(38);
update public.employees set city = 'Oldtown' where id = pg_temp.eid(38);
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(38), '09000000001', 'single', null, null, 'Newtown', null, null, null, null, null, true, array['city']);
reset role;
select is((select city from public.employees where id = pg_temp.eid(38)), 'Newtown', 'R1-B3 (#2595): a shown key still takes the value the guard sent');
select is((select city || '/' || array_to_string(changed_fields, ',') from public.accessibility_reports where employee_id = pg_temp.eid(38)), 'Newtown/city', 'R1-B3 (#2595): ... and the report lists it');
-- R2-B2 (#2595): the Required rule is checked against the LOCKED row. An older form omits City (sent as NULL); the saved settings now mark City Required and the
-- employee's City was cleared before the lock: nothing is filed. A NULL for a Hidden field with nothing stored is fine, and a stored City still stands.
insert into public.accessibility_form_settings (settings, revision)
  values ('{"fields":{"city":{"label":"City","status":"required"},"address_line_2":{"label":"Line 2","status":"hidden"}}}'::jsonb, 1);
select pg_temp.mk(150, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(150);
select pg_temp.mk(151, '09000000001', 'single');
update public.employees set street = '1 Test Street', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(151);
update public.employees set city = 'Oldtown' where id = pg_temp.eid(151);
update public.employees set city = null where id = pg_temp.eid(150);
set local role authenticated;
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(150), '09000000001', 'single', null, null, null, null, null, null, null, null, false, '{}'::text[]) $$,
  'P0001', 'The form changed. Refresh the page and fill in City.', 'R2-B2 (#2595) deny: a Required field sent as NULL whose locked value is empty is refused');
select public.submit_accessibility_report(pg_temp.eid(151), '09000000001', 'single', null, null, null, null, null, null, null, null, false, '{}'::text[]);
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(150)), 0, 'R2-B2 (#2595): ... and no report was filed');
select is((select city || '/' || coalesce(address_line_2, '-') from public.accessibility_reports where employee_id = pg_temp.eid(151)), 'Oldtown/-',
  'R2-B2 (#2595) allow: a NULL City with a stored value files it, and a Hidden Line 2 with nothing stored is not refused');
-- R3-B2 (#2595): the check judges the EFFECTIVE answer: a posted '' (City was Optional when the action read the settings) is empty too
set local role authenticated;
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(151), '09000000001', 'single', '1 Test Street', null, '', 'walk', '10 mins', '10 mins', null, null, true, array['city']) $$,
  'P0001', 'The form changed. Refresh the page and fill in City.', 'R3-B2 (#2595) deny: a blank posted for a field the saved settings now mark Required is refused');
reset role;
-- R3-B3 (#2595): with no settings row the built-in form applies (City Required, Line 2 Optional): an omitted City with nothing stored is refused too
delete from public.accessibility_form_settings;
set local role authenticated;
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(150), '09000000001', 'single', '1 Test Street', null, null, 'walk', '10 mins', '10 mins', null, null, false, '{}'::text[]) $$,
  'P0001', 'The form changed. Refresh the page and fill in City.', 'R3-B3 (#2595) deny: no settings row, a NULL City with nothing stored is refused by the built-in rules');
reset role;
-- R4-B1 (#2595): one-argument btrim() strips only spaces, so a City of tab + newline + NBSP (empty to the action's JavaScript trim()) must be refused as an empty City
set local role authenticated;
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(151), '09000000001', 'single', '1 Test Street', null, E'\t\n\u00a0', 'walk', '10 mins', '10 mins', null, null, true, array['city']) $$,
  'P0001', 'The form changed. Refresh the page and fill in City.', 'R4-B1 (#2595) deny: a City of only tab / newline / NBSP is refused like an empty City');
reset role;
-- #2578: the form rules hold in the RPC itself. A call made outside the form that sends a value for a Hidden key, or leaves out a locked question, is refused and
-- changes nothing: no report (the confirmation clock moves only on a report insert) and the employee row stands.
insert into public.accessibility_form_settings (settings, revision)
  values ('{"fields":{"address_line_2":{"label":"Line 2","status":"hidden"},"spouse_visit_frequency":{"label":"Spouse","status":"hidden"}}}'::jsonb, 1);
select pg_temp.mk(152, '09000000001', 'single');
update public.employees set street = '1 Test Street', barangay = 'HR Barangay', city = 'Testville', mode_of_transportation = 'walk', travel_time_to_detachment = '10 mins', travel_time_home = '10 mins' where id = pg_temp.eid(152);
set local role authenticated;
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(152), '09000000001', 'single', '1 Test Street', 'Guard Barangay', 'Testville', 'walk', '10 mins', '10 mins', '', '', true, array['address_line_2']) $$,
  'P0001', 'The form changed. Refresh the page and try again.', '#2578 deny: a value sent for a key the saved settings mark Hidden is refused');
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(152), null, 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', '', '', false, '{}'::text[]) $$,
  'P0001', 'The form changed. Refresh the page and try again.', '#2578 deny: leaving out a locked question (contact number) is refused');
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(152)), 0, '#2578: ... no report was filed, so the confirmation clock did not move');
select is((select barangay || '/' || contact_number from public.employees where id = pg_temp.eid(152)), 'HR Barangay/09000000001', '#2578: ... and the employee row is unchanged');
-- allow: NULL for the Hidden Line 2 keeps the stored value, and the blank the form posts for a follow-up question the civil status does not ask is fine even when Hidden
set local role authenticated;
select public.submit_accessibility_report(pg_temp.eid(152), '09000000001', 'single', '1 Test Street', null, 'Testville', 'walk', '10 mins', '10 mins', '', '', false, '{}'::text[]);
reset role;
select is((select coalesce(address_line_2, '-') from public.accessibility_reports where employee_id = pg_temp.eid(152)), 'HR Barangay',
  '#2578 allow: the form''s own call (NULL for a Hidden key, a blank for an unasked follow-up) is filed with the stored value');
delete from public.accessibility_form_settings;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a3', 'role', 'authenticated')::text, true);
select throws_ok($$ select public.submit_accessibility_report(pg_temp.eid(31), '09000000001', 'single', 'x', null, 'y', 'walk', '1 mins', '1 mins', null, null, false, '{}'::text[]) $$, 'P0001', 'Not authorized for this employee', 'an account that is not the guard''s cannot submit for the guard');
reset role;

-- ---- 6. accessibility_reports: a signed-in session cannot choose the time, the owner or the employee ------------------------------
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a1', 'role', 'authenticated')::text, true);
set local role authenticated;
select throws_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes) values (pg_temp.eid(1), 'b1b1b1b1-0000-4000-8000-0000000000a1', timestamptz '2099-01-01', false) $$,
  '42501', 'permission denied for table accessibility_reports', 'guard deny (F6): an owner''s direct insert is refused at the grant, so no far-future confirmation time can be forged (the submit RPC is the only filing path)');
reset role;
select ok((select max(submitted_at) < timestamptz '2030-01-01' from public.accessibility_reports where employee_id = pg_temp.eid(1)),
  'guard deny: ... and no far-future confirmation time is stored');
set local role authenticated;
update public.accessibility_reports set submitted_at = timestamptz '2000-01-01', employee_id = pg_temp.eid(2), city = 'Edited City'
 where id = (select r.id from public.accessibility_reports r where r.employee_id = pg_temp.eid(1) order by r.submitted_at desc limit 1);
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(1) and city = 'Edited City' and submitted_at > timestamptz '2020-01-01'), 1,
  'guard allow: an owner can still edit the other columns of their report; time and employee did not move');
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(2) and city = 'Edited City'), 0, 'guard deny: the report cannot be re-pointed at another employee');
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a2', 'role', 'authenticated')::text, true);
set local role authenticated;
select throws_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes) values (pg_temp.eid(23), 'b1b1b1b1-0000-4000-8000-0000000000a2', timestamptz '2099-01-01', false) $$,
  '42501', 'permission denied for table accessibility_reports', 'guard deny (F6): a linked account''s direct insert is refused at the grant');
reset role;
select ok((select max(submitted_at) < timestamptz '2030-01-01' from public.accessibility_reports where employee_id = pg_temp.eid(23)), 'guard deny: a linked account''s direct insert cannot forge the time either');
-- R3-B3: a session cannot mark its own report as repaired (or unmark a repaired one): the trigger owns submitted_at_repaired
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a1', 'role', 'authenticated')::text, true);
set local role authenticated;
select throws_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, had_changes, submitted_at_repaired) values (pg_temp.eid(64), 'b1b1b1b1-0000-4000-8000-0000000000a1', false, true) $$,
  '42501', 'permission denied for table accessibility_reports', 'R3-B3 guard deny (F6): a session insert naming submitted_at_repaired = true is refused at the grant');
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(64) and submitted_at_repaired), 0, 'R3-B3 guard deny: ... and nothing is stored as repaired');
set local role authenticated;
update public.accessibility_reports set submitted_at_repaired = true where employee_id = pg_temp.eid(64);
update public.accessibility_reports set submitted_at_repaired = false where employee_id = pg_temp.eid(63);
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(64) and submitted_at_repaired), 0, 'R3-B3 guard deny: a session update cannot mark a report as repaired');
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(63) and submitted_at_repaired), 1, 'R3-B3 guard deny: a session update cannot clear the repaired flag');
select set_config('request.jwt.claims', json_build_object('sub', 'b1b1b1b1-0000-4000-8000-0000000000a3', 'role', 'authenticated')::text, true);
set local role authenticated;
select throws_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes) values (pg_temp.eid(13), 'b1b1b1b1-0000-4000-8000-0000000000a3', now(), false) $$,
  '42501', 'permission denied for table accessibility_reports', 'R1-B4 guard deny (F6): an unrelated account''s direct insert for another employee is refused at the grant');
reset role;
select is((select count(*)::int from public.accessibility_reports where employee_id = pg_temp.eid(13) and submitted_by = 'b1b1b1b1-0000-4000-8000-0000000000a3'), 1, 'R1-B4: ... and nothing was written (only the fixture row from the top of this file exists)');
select lives_ok($$ insert into public.accessibility_reports (employee_id, submitted_by, submitted_at, had_changes) values (pg_temp.eid(1), 'b1b1b1b1-0000-4000-8000-0000000000a1', timestamptz '2020-05-05', false) $$,
  'guard allow: the table owner / service role (import fixtures, backfills) may still set submitted_at');

-- R1-B3: the session guard takes the same employee row lock as the submit RPC and the import chunk (FOR NO KEY UPDATE, as the owner: a guard has no UPDATE policy on employees),
-- so a guard's direct insert cannot commit between the import's confirmation read and its write. Not testable with one connection: asserted as the submit-lock test does.
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.proname = 'accessibility_reports_confirmation_guard' and p.pronamespace = 'public'::regnamespace),
  array['lock_timeout=5s', 'search_path=public, pg_temp'], 'R1-B3: the session guard pins search_path and a 5 s lock_timeout');
select ok((select p.prosecdef and p.prosrc like '%FOR NO KEY UPDATE%' from pg_proc p where p.proname = 'accessibility_reports_confirmation_guard' and p.pronamespace = 'public'::regnamespace),
  'R1-B3: the session guard runs as its owner and locks the employee row FOR NO KEY UPDATE before it lets a report in');

-- R1-B8: run creation takes the apply-wide advisory lock before it inserts, so a newer run cannot open between an apply's last newer-run check and its movement stamps
-- (one transaction cannot show the wait: asserted on the function text, as the retry-rule tests of the parity file do for the import function)
select ok((select p.prosrc ~ 'pg_advisory_xact_lock\(hashtext\(''roster_import_apply''\)\).*INSERT INTO public\.roster_import_runs' from pg_proc p where p.oid = 'public.begin_roster_import_run(bigint)'::regprocedure),
  'R1-B8: begin_roster_import_run takes the roster-import apply lock before inserting the run');

-- ---- 7. privileges of the two new tables and the helpers ------------------------------------------------------------------------
create function pg_temp.verbs(p_role text, p_table text) returns text[] language sql as $f$
  select coalesce(array_agg(v order by v), '{}') from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) v where has_table_privilege(p_role, p_table, v) $f$;
select is(pg_temp.verbs('service_role', 'public.old_site_guard_details'), array['SELECT'], 'case 16: service_role reads old_site_guard_details and nothing else');
select is(pg_temp.verbs('service_role', 'public.old_site_diff_marks'), array['DELETE', 'INSERT', 'SELECT', 'UPDATE'], 'case 16: service_role holds exactly SELECT, INSERT, UPDATE, DELETE on old_site_diff_marks (no TRUNCATE)');
select is(pg_temp.verbs('anon', 'public.old_site_guard_details'), '{}'::text[], 'case 16: anon holds nothing on old_site_guard_details');
select is(pg_temp.verbs('authenticated', 'public.old_site_guard_details'), '{}'::text[], 'case 16: authenticated holds nothing on old_site_guard_details');
select is(pg_temp.verbs('anon', 'public.old_site_diff_marks'), '{}'::text[], 'case 16: anon holds nothing on old_site_diff_marks');
select is(pg_temp.verbs('authenticated', 'public.old_site_diff_marks'), '{}'::text[], 'case 16: authenticated holds nothing on old_site_diff_marks');
select is((select array_agg(relrowsecurity order by relname) from pg_class where oid in ('public.old_site_guard_details'::regclass, 'public.old_site_diff_marks'::regclass)), array[true, true], 'case 16: RLS is on for both tables');
select is((select count(*)::int from pg_policies where tablename in ('old_site_guard_details', 'old_site_diff_marks')), 0, 'case 16: no policy on either table');
select ok(has_function_privilege('service_role', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute')
  and not has_function_privilege('anon', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute')
  and not has_function_privilege('authenticated', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), 'case 16: the import function is service_role only');
select ok(has_function_privilege('service_role', 'public._old_site_norm_phone(text)', 'execute') and has_function_privilege('service_role', 'public._old_site_norm_civil(text)', 'execute')
  and not has_function_privilege('anon', 'public._old_site_norm_phone(text)', 'execute') and not has_function_privilege('authenticated', 'public._old_site_norm_phone(text)', 'execute')
  and not has_function_privilege('anon', 'public._old_site_norm_civil(text)', 'execute') and not has_function_privilege('authenticated', 'public._old_site_norm_civil(text)', 'execute'), 'case 16: both normalisers are service_role only');
select is((select count(*)::int from pg_proc where proname = '_reseed_employees_run' and pronamespace = 'public'::regnamespace), 1, 'exactly one _reseed_employees_run (the 2-argument function was dropped)');
select is(public._old_site_norm_phone('+63 900 123 4567, 0911 000 0000'), '09001234567', 'normaliser: +63 form and the first comma-separated number');
select is(public._old_site_norm_phone('900-123-4567'), '09001234567', 'normaliser: a bare 9xxxxxxxxx gains its 0');
select is(public._old_site_norm_phone('n/a'), null, 'normaliser: no digits is NULL');
select is(public._old_site_norm_phone(E'N/A\t, 09000000001'), null, 'R3-B3 normaliser: a tab (any whitespace the parser strips) after a no-value first segment is still no value');
select is(public._old_site_phone_readable(E'N/A\u00a0, 09000000001'), false, 'R3-B3 readable: a non-breaking space after a no-value first segment is still no observation');
select is(public._old_site_norm_phone(E'N/A\u2003, 09000000001'), null, 'R4-B1 normaliser: an em space (any whitespace Python strip() removes) after a no-value first segment is still no value');
select is(public._old_site_phone_readable(E'N/A\u3000, 09000000001'), false, 'R4-B1 readable: an ideographic space after a no-value first segment is still no observation');
select isnt(public._old_site_norm_phone('unlisted'), public._old_site_norm_phone('office only'), 'R1-B6 normaliser: two different digit-free texts have different keys');
select is(public._old_site_norm_civil('  Married '), 'married', 'normaliser: civil status is trimmed and lower-cased');
select is(public._old_site_norm_civil(' N/A '), null, 'normaliser: the sheet parser''s no-value spellings are empty');
select ok(has_function_privilege('service_role', 'public._old_site_phone_readable(text)', 'execute') and has_function_privilege('service_role', 'public._old_site_civil_readable(text)', 'execute')
  and not has_function_privilege('anon', 'public._old_site_phone_readable(text)', 'execute') and not has_function_privilege('authenticated', 'public._old_site_phone_readable(text)', 'execute')
  and not has_function_privilege('anon', 'public._old_site_civil_readable(text)', 'execute') and not has_function_privilege('authenticated', 'public._old_site_civil_readable(text)', 'execute'), 'case 16: both readability helpers are service_role only');
select is(array[public._old_site_phone_readable('0900 000 0001'), public._old_site_phone_readable('unlisted'), public._old_site_phone_readable(' N/A '), public._old_site_phone_readable(''), public._old_site_phone_readable(null), public._old_site_phone_readable(', 09000000001')],
  array[true, true, false, false, false, false], 'readable phone: a digit-free text is an observation; a blank cell, the no-value spellings and a cell with an empty first segment (the parser takes nothing) are not');
select is(array[public._old_site_civil_readable(' Married '), public._old_site_civil_readable('Live-in'), public._old_site_civil_readable('pending'), public._old_site_civil_readable('N/A'), public._old_site_civil_readable(null)],
  array[true, false, false, false, false], 'readable civil status: only the parser''s allowed values count');

-- ---- 6. #2587 / #2523: the old site exports TWO rows for one guard every week; a confirmation made between two exports must survive -----------------------------
-- Week 1 (2026-10-05): row A (matched by code) and row B (matched by name) for each guard; the guard confirms C on 2026-10-07; weeks 2 and 3 repeat the rows the old site
-- really did not change. "since" of a row is read from the PREVIOUS run's saved set of values (value -> since), so A and B are both still dated 2026-10-05 and C is kept.
-- Guards 101 (A then B in one chunk), 102 (B then A), 103 (A in chunk 1, B in chunk 2), 106 (B in chunk 1, A in chunk 2), 104 (civil status: single / married rows), 105 (week 3 adds a NEW value D).
create function pg_temp.rowa(n int, p_phone text, p_civil text) returns jsonb language sql immutable as $f$ select pg_temp.row(pg_temp.code(n), p_phone, p_civil, p_phone, p_civil) $f$;
create function pg_temp.rown(n int, p_phone text, p_civil text) returns jsonb language sql immutable as $f$
  select pg_temp.row(null, p_phone, p_civil, p_phone, p_civil) || jsonb_build_object('name', 'Guard' || n || ', Test') $f$;
-- (the earlier cases saved snapshots up to 2026-12 and a confirmation dated after now() is ignored, so this block deletes them and runs in the past; rule 1 then has nothing to compare with)
delete from public.old_site_guard_details;
select pg_temp.mk(n, '09000000001', 'single') from generate_series(101, 106) n;
insert into t_run select 'dw1', pg_temp.mkrun(date '2026-10-05', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(101, '09000000001', 'single'), pg_temp.rown(101, '09000000002', 'single'),
    pg_temp.rown(102, '09000000002', 'single'), pg_temp.rowa(102, '09000000001', 'single'),
    pg_temp.rowa(103, '09000000001', 'single'), pg_temp.rown(103, '09000000002', 'single'),
    pg_temp.rowa(104, '09000000001', 'single'), pg_temp.rown(104, '09000000001', 'married'),
    pg_temp.rowa(105, '09000000001', 'single'), pg_temp.rown(105, '09000000002', 'single'),
    pg_temp.rown(106, '09000000002', 'single'), pg_temp.rowa(106, '09000000001', 'single')),
  true, date '2026-10-05', (select id from t_run where k = 'dw1'));
select pg_temp.fin((select id from t_run where k = 'dw1'));
-- the guards confirm their own values on 2026-10-07 (between the two exports): C = 09000000005, the civil guard 'widowed'
update public.employees set contact_number = '09000000005' where id in (pg_temp.eid(101), pg_temp.eid(102), pg_temp.eid(103), pg_temp.eid(105), pg_temp.eid(106));
update public.employees set civil_status = 'widowed' where id = pg_temp.eid(104);
select pg_temp.rep(n, 1, pg_temp.pht(date '2026-10-07', interval '3 hours')) from generate_series(101, 106) n;
insert into t_run select 'dw2', pg_temp.mkrun(date '2026-10-12', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(101, '09000000001', 'single'), pg_temp.rown(101, '09000000002', 'single'),
    pg_temp.rown(102, '09000000002', 'single'), pg_temp.rowa(102, '09000000001', 'single'),
    pg_temp.rowa(103, '09000000001', 'single'),
    pg_temp.rowa(104, '09000000001', 'single'), pg_temp.rown(104, '09000000001', 'married'),
    pg_temp.rowa(105, '09000000001', 'single'), pg_temp.rown(105, '09000000002', 'single'),
    pg_temp.rown(106, '09000000002', 'single')),
  true, date '2026-10-12', (select id from t_run where k = 'dw2'));
select pg_temp.go(jsonb_build_array(pg_temp.rown(103, '09000000002', 'single'), pg_temp.rowa(106, '09000000001', 'single')), true, date '2026-10-12', (select id from t_run where k = 'dw2'));
select pg_temp.fin((select id from t_run where k = 'dw2'));
select is(pg_temp.phone(101), '09000000005', '#2587 (A then B in one chunk): the old site repeated both rows unchanged, so the number the guard confirmed between the exports stays (failure caught: the pair''s disagreement dated both rows to the export day and the import overwrote the confirmation every week)');
select is(pg_temp.phone(102), '09000000005', '#2587 (B then A, the row order swapped): the confirmed number stays whichever row comes last');
select is(pg_temp.phone(103), '09000000005', '#2587 (A in chunk 1, B in chunk 2 of one run): the confirmed number stays when the pair is split over two chunks');
select is(pg_temp.phone(106), '09000000005', '#2587 (B in chunk 1, A in chunk 2): the confirmed number stays with the chunks in the other order');
select is(pg_temp.civil(104), 'widowed', '#2523 (civil status): two rows with different civil statuses repeated unchanged keep the status the guard confirmed between the exports');
select is(pg_temp.phone(104), '09000000001', '#2523 control: the civil guard''s rows agree on the number, which is not touched');
select is(pg_temp.phone(105), '09000000005', '#2587 fixture (guard 105): the confirmation is kept in week 2');
-- week 3: the old site now says A and a NEW value D (in place of B); D is a real change dated to this sheet, after the confirmation, so the sheet wins
insert into t_run select 'dw3', pg_temp.mkrun(date '2026-10-19', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(105, '09000000001', 'single'), pg_temp.rown(105, '09000000007', 'single')), true, date '2026-10-19', (select id from t_run where k = 'dw3'));
select pg_temp.fin((select id from t_run where k = 'dw3'));
select is(pg_temp.phone(105), '09000000007', '#2587 allow: a NEW value D the old site shows for the first time is dated to its export day and overwrites a confirmation made before it (failure caught: a set that never lets a changed value through)');
-- what the run saved: every readable value of the guard with the day it was first seen
select is((select contact_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'dw2') and employee_id = pg_temp.eid(101)),
  '{"09000000001": "2026-10-05", "09000000002": "2026-10-05"}'::jsonb, '#2587: week 2 saves BOTH values with the day they were first seen (2026-10-05), not the week-2 export day');
select is((select contact_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'dw3') and employee_id = pg_temp.eid(105)),
  '{"09000000001": "2026-10-19", "09000000007": "2026-10-19"}'::jsonb, '#2587: week 3 holds a NEW value D, so the guard''s rows are all dated to week 3 (the old site changed this week)');
select is((select civil_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'dw2') and employee_id = pg_temp.eid(104)),
  '{"single": "2026-10-05", "married": "2026-10-05"}'::jsonb, '#2523: the civil statuses are saved as a set with their first-seen day too');

-- ---- 6b. #2587 / #2523: a NEW value in the pair must end the same way in one chunk and split over two ---------------------------------------------------------
-- Week 1 (2026-11-02): the old site says A. The guard confirms 09000000005 on 2026-11-04. Week 2 (2026-11-09): two rows, one of them a NEW value C.
-- Guards 107 / 108: rows [C new, A old], in one chunk / over two chunks; the last row (A) is the winner, dated to week 2 because the pair holds a new value: A is written.
-- Guards 109 / 110: rows [A old, C new]; the last row (C) is the winner and is new: C is written. Guards 111 / 112: civil status, rows [married new, single old], one chunk / two.
select pg_temp.mk(n, '09000000001', 'single') from generate_series(107, 112) n;
insert into t_run select 'ew1', pg_temp.mkrun(date '2026-11-02', 'open');
select pg_temp.go(jsonb_agg(pg_temp.rowa(n, '09000000001', 'single')), true, date '2026-11-02', (select id from t_run where k = 'ew1')) from generate_series(107, 112) n;
select pg_temp.fin((select id from t_run where k = 'ew1'));
update public.employees set contact_number = '09000000005', civil_status = 'widowed' where id in (select pg_temp.eid(n) from generate_series(107, 112) n);
select pg_temp.rep(n, 1, pg_temp.pht(date '2026-11-04', interval '3 hours')) from generate_series(107, 112) n;
insert into t_run select 'ew2', pg_temp.mkrun(date '2026-11-09', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(107, '09000000003', 'single'), pg_temp.rowa(107, '09000000001', 'single'),
    pg_temp.rowa(109, '09000000001', 'single'), pg_temp.rowa(109, '09000000003', 'single'),
    pg_temp.rowa(111, '09000000001', 'married'), pg_temp.rowa(111, '09000000001', 'single')),
  true, date '2026-11-09', (select id from t_run where k = 'ew2'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(108, '09000000003', 'single'), pg_temp.rowa(110, '09000000001', 'single'), pg_temp.rowa(112, '09000000001', 'married')),
  true, date '2026-11-09', (select id from t_run where k = 'ew2'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(108, '09000000001', 'single'), pg_temp.rowa(110, '09000000003', 'single'), pg_temp.rowa(112, '09000000001', 'single')),
  true, date '2026-11-09', (select id from t_run where k = 'ew2'));
select pg_temp.fin((select id from t_run where k = 'ew2'));
select is(pg_temp.phone(107) || ' / ' || pg_temp.phone(108), '09000000001 / 09000000001',
  '#2587 [new C, old A]: a pair split across chunks ends differently from one chunk (failure caught: chunk 2 judged A by the previous run alone, kept the guard''s confirmation and ended on C while one chunk ended on A)');
select is(pg_temp.phone(109) || ' / ' || pg_temp.phone(110), '09000000003 / 09000000003',
  '#2587 [old A, new C]: a pair split across chunks ends differently from one chunk (failure caught: the new C written by chunk 2 must win in both shapes)');
select is(pg_temp.civil(111) || ' / ' || pg_temp.civil(112), 'single / single',
  '#2523 [new married, old single]: a civil-status pair split across chunks ends differently from one chunk');

-- R1-B2: the SAVED set must not depend on the chunking either. [old A, new C] over two chunks: chunk 1 saved A with its old day, chunk 2 sees C is new and re-dates A to the export
-- day, so the set equals the one-chunk set (failure caught: A kept week 1's day, so a later import protected against A and wrote it, where one chunk's history wrote the sheet's value).
select is((select contact_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'ew2') and employee_id = pg_temp.eid(110)),
  (select contact_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'ew2') and employee_id = pg_temp.eid(109)),
  'R1-B2: the phone set saved for [old A, new C] over two chunks equals the one-chunk set (every value dated to the export day)');

-- ---- 6c. R1-B2 (civil status): the saved set must not depend on the chunking ---------------------------------------------------------------------------------------
-- Week 1 (2026-11-16, ok) exports single for both guards; week 2 (2026-11-30) sends [old single, new married] over one chunk (115) and over two (116).
select pg_temp.mk(n, '09000000001', 'single') from generate_series(115, 116) n;
insert into t_run select 'fw1', pg_temp.mkrun(date '2026-11-16', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(115, '09000000001', 'single'), pg_temp.rowa(116, '09000000001', 'single')), true, date '2026-11-16', (select id from t_run where k = 'fw1'));
select pg_temp.fin((select id from t_run where k = 'fw1'));
insert into t_run select 'fw4', pg_temp.mkrun(date '2026-11-30', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(115, '09000000001', 'single'), pg_temp.rowa(115, '09000000001', 'married'), pg_temp.rowa(116, '09000000001', 'single')),
  true, date '2026-11-30', (select id from t_run where k = 'fw4'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(116, '09000000001', 'married')), true, date '2026-11-30', (select id from t_run where k = 'fw4'));
select pg_temp.fin((select id from t_run where k = 'fw4'));
select is((select civil_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'fw4') and employee_id = pg_temp.eid(116)),
  (select civil_seen from public.old_site_guard_details where import_run_id = (select id from t_run where k = 'fw4') and employee_id = pg_temp.eid(115)),
  'R1-B2: the civil-status set saved for [old single, new married] over two chunks equals the one-chunk set');

-- ---- 6d. R1-B1: a value the run wrote into a BLANK app field must not look guard-confirmed to a later chunk of the same run ------------------------------------------------
-- Week 1 (2026-12-01) exports [A, B] for every guard; HR then blanks the field (phone for 120 / 121, civil status for 122 / 123); the guard files a report on 2026-12-02, after the day
-- both values were first seen; week 2 (2026-12-03) repeats [A, B] unchanged: one call for 120 / 122, split over two calls (A, then B) for 121 / 123. A blank field is never protected,
-- so one chunk writes the last readable row (B); split, chunk 1 writes A and chunk 2 must not take that A for the guard's confirmation. (A non-blank field in the same split, a
-- number the guard confirmed, is kept: the 103 test above.)
select pg_temp.mk(n, '09000000001', 'single') from generate_series(120, 123) n;
insert into t_run select 'gw1', pg_temp.mkrun(date '2026-12-01', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(120, '09000000001', 'single'), pg_temp.rowa(120, '09000000002', 'single'),
    pg_temp.rowa(121, '09000000001', 'single'), pg_temp.rowa(121, '09000000002', 'single'),
    pg_temp.rowa(122, '09000000001', 'single'), pg_temp.rowa(122, '09000000001', 'married'),
    pg_temp.rowa(123, '09000000001', 'single'), pg_temp.rowa(123, '09000000001', 'married')),
  true, date '2026-12-01', (select id from t_run where k = 'gw1'));
select pg_temp.fin((select id from t_run where k = 'gw1'));
update public.employees set contact_number = null where id in (pg_temp.eid(120), pg_temp.eid(121));
update public.employees set civil_status = null where id in (pg_temp.eid(122), pg_temp.eid(123));
select pg_temp.rep(n, 1, pg_temp.pht(date '2026-12-02', interval '3 hours')) from generate_series(120, 123) n;
insert into t_run select 'gw2', pg_temp.mkrun(date '2026-12-03', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(120, '09000000001', 'single'), pg_temp.rowa(120, '09000000002', 'single'),
    pg_temp.rowa(122, '09000000001', 'single'), pg_temp.rowa(122, '09000000001', 'married'),
    pg_temp.rowa(121, '09000000001', 'single'), pg_temp.rowa(123, '09000000001', 'single')),
  true, date '2026-12-03', (select id from t_run where k = 'gw2'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(121, '09000000002', 'single'), pg_temp.rowa(123, '09000000001', 'married')), true, date '2026-12-03', (select id from t_run where k = 'gw2'));
select pg_temp.fin((select id from t_run where k = 'gw2'));
select is(pg_temp.phone(120) || ' / ' || pg_temp.phone(121), '09000000002 / 09000000002',
  'R1-B1 [A, B] on a blank phone: one chunk and a split over two end on B (failure caught: chunk 2 took the A chunk 1 had just written for the guard''s confirmation and kept it, while one chunk ended on B)');
select is(pg_temp.civil(122) || ' / ' || pg_temp.civil(123), 'married / married',
  'R1-B1 [single, married] on a blank civil status: one chunk and a split over two end on married (same failure for civil status)');

-- ---- 6e. R2-B1 / R2-B2: what happens to the field BETWEEN two chunks of one run ---------------------------------------------------------------------------------------------
-- Week 1 (2026-12-04) saw A for 124, [A, B] for 125 (phone) and [single, married] for 126 (civil status); the app fields are then blanked. 124 has a qualifying own-account report on file
-- (2026-12-05); 125 and 126 have none. Week 2 (2026-12-06), chunk 1 repeats A / single and writes it into the blank field. Between the chunks: 124 gets a second number typed by an outside
-- edit; 125 and 126 get a guard report submitted NOW (after chunk 1 saved). Chunk 2: 124 repeats A; 125 sends B; 126 sends married.
select pg_temp.mk(124, '09000000001', 'single');
select pg_temp.mk(125, '09000000001', 'single');
select pg_temp.mk(126, '09000000001', 'single');
insert into t_run select 'gz1', pg_temp.mkrun(date '2026-12-04', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(124, '09000000001', 'single'),
    pg_temp.rowa(125, '09000000001', 'single'), pg_temp.rowa(125, '09000000002', 'single'),
    pg_temp.rowa(126, '09000000001', 'single'), pg_temp.rowa(126, '09000000001', 'married')),
  true, date '2026-12-04', (select id from t_run where k = 'gz1'));
select pg_temp.fin((select id from t_run where k = 'gz1'));
update public.employees set contact_number = null where id in (pg_temp.eid(124), pg_temp.eid(125));
update public.employees set civil_status = null where id = pg_temp.eid(126);
select pg_temp.rep(124, 1, pg_temp.pht(date '2026-12-05', interval '3 hours'));
insert into t_run select 'gz2', pg_temp.mkrun(date '2026-12-06', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(124, '09000000001', 'single'), pg_temp.rowa(125, '09000000001', 'single'), pg_temp.rowa(126, '09000000001', 'single')),
  true, date '2026-12-06', (select id from t_run where k = 'gz2'));
update public.employees set contact_number = '09000000001, 09000000007' where id = pg_temp.eid(124);
select pg_temp.rep(125, 1, clock_timestamp());
select pg_temp.rep(126, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(124, '09000000001', 'single'), pg_temp.rowa(125, '09000000002', 'single'), pg_temp.rowa(126, '09000000001', 'married')),
  true, date '2026-12-06', (select id from t_run where k = 'gz2'));
select pg_temp.fin((select id from t_run where k = 'gz2'));
select is(pg_temp.phone(124), '09000000001, 09000000007',
  'R2-B2 an outside edit to "A, B" between two chunks is not the run''s own write (failure caught: chunk 2 took "A, B" for the A chunk 1 wrote, skipped the second-number safeguard and replaced it with A)');
select is(pg_temp.phone(125), '09000000001',
  'R2-B1 a guard report filed after chunk 1 wrote A into the blank phone confirms A: chunk 2 importing B keeps it (failure caught: the saved blank flag hid the report and B overwrote what the guard just confirmed)');
select is(pg_temp.civil(126), 'single',
  'R2-B1 the same for civil status: a report filed after chunk 1 wrote single keeps it against married in chunk 2');

-- ---- 6f. R3-B1: a report filed while chunk 1 was still running does not confirm chunk 1's write -------------------------------------------------------------------------------
-- Guard 127: week 1 (2026-12-07) saw [A, B] for the phone and [single, married] for the civil status; both fields are then blanked, and no own-account report is on file. Week 2 (2026-12-08),
-- chunk 1 writes A / single into the blank fields; a qualifying report is filed at t0, AFTER chunk 1 started and BEFORE its save (the guard could only see the blank fields); chunk 2 sends
-- B / married. As in one chunk, the later row decides: B / married.
select pg_temp.mk(127, '09000000001', 'single');
insert into t_run select 'gy1', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(127, '09000000001', 'single'), pg_temp.rowa(127, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'gy1'));
select pg_temp.fin((select id from t_run where k = 'gy1'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(127);
select pg_sleep(0.01);
create temp table t_t0 as select clock_timestamp() as t0;
insert into t_run select 'gy2', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(127, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'gy2'));
select pg_temp.rep(127, 1, (select t0 from t_t0));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(127, '09000000002', 'married')), true, date '2026-12-08', (select id from t_run where k = 'gy2'));
select pg_temp.fin((select id from t_run where k = 'gy2'));
select is(pg_temp.phone(127), '09000000002',
  'R3-B1 a report filed after chunk 1 started but before its save does not confirm chunk 1''s write of A: chunk 2 sends B and the phone ends on B, as in one chunk (failure caught: the snapshot was stamped with the chunk''s start, so the report looked newer than the save and protected A)');
select is(pg_temp.civil(127), 'married',
  'R3-B1 the same for civil status: the field ends on married, as in one chunk');

-- ---- 6g. R4-B1: a later chunk that keeps the same value does not move that field's save time -----------------------------------------------------------------------------------
-- Guard 128: week 1 (2026-12-07) saw [A, B] for the phone and [single, married] for the civil status; both fields are then blanked, and no own-account report is on file. Week 2 (2026-12-08):
-- chunk 1 writes A / single; at t0 (after that save) chunk 2 repeats A / single; a qualifying report is filed with the time t0 (the report waited on chunk 2's row lock, so its time is before
-- chunk 2's save, but the guard saw the committed A); chunk 3 sends B / married. The guard confirmed what chunk 1 wrote: A / single stay.
-- Guard 129 (per field): the same, but chunk 2 sends [A / married]: the civil status changes, the phone repeats; chunk 3 sends [B / single]; the phone stays A.
-- the earlier sections left snapshot rows up to export day 2026-12-08 and a run is refused once a newer export day committed; the report below must come after the previous run's day, so
-- the days stay the real past ones and the snapshot rows of the earlier sections (already asserted) are cleared
delete from public.old_site_guard_details;
select pg_temp.mk(128, '09000000001', 'single');
select pg_temp.mk(129, '09000000001', 'single');
insert into t_run select 'gx1', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(
    pg_temp.rowa(128, '09000000001', 'single'), pg_temp.rowa(128, '09000000002', 'married'),
    pg_temp.rowa(129, '09000000001', 'single'), pg_temp.rowa(129, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'gx1'));
select pg_temp.fin((select id from t_run where k = 'gx1'));
update public.employees set contact_number = null, civil_status = null where id in (pg_temp.eid(128), pg_temp.eid(129));
insert into t_run select 'gx2', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(128, '09000000001', 'single'), pg_temp.rowa(129, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'gx2'));
select pg_sleep(0.01);
create temp table t_t1 as select clock_timestamp() as t0;
select pg_temp.go(jsonb_build_array(pg_temp.rowa(128, '09000000001', 'single'), pg_temp.rowa(129, '09000000001', 'married')), true, date '2026-12-08', (select id from t_run where k = 'gx2'));
select pg_temp.rep(n, 1, (select t0 from t_t1)) from generate_series(128, 129) n;
select pg_temp.go(jsonb_build_array(pg_temp.rowa(128, '09000000002', 'married'), pg_temp.rowa(129, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'gx2'));
select pg_temp.fin((select id from t_run where k = 'gx2'));
select is(pg_temp.phone(128), '09000000001',
  'R4-B1 a later chunk that repeats the phone the guard then confirms does not erase it: chunk 3 sending B keeps A (failure caught: chunk 2 moved the save time past the guard''s confirmation of the visible A, so chunk 3 took A for the run''s own blank and wrote B)');
select is(pg_temp.civil(128), 'single',
  'R4-B1 the same for civil status: chunk 2 repeating single, the guard''s confirmation of it stands against married in chunk 3');
select is(pg_temp.phone(129), '09000000001',
  'R4-B1 per field: chunk 2 changing only the civil status does not move the phone''s save time, so the confirmation of the phone''s A stands against B in chunk 3 (failure caught: one shared captured_at moved by the civil change)');
select is(pg_temp.civil(129), 'single',
  'R5-S1 per field, civil side: chunk 2 changed the civil status to married, so its save time moved and the report filed before that save does not confirm married: chunk 3 writes single (failure caught: an implementation that kept the first civil_written_at would leave married)');

-- ---- 6h. R5-B1: a field cleared between chunks and written again takes the later save's time ---------------------------------------------------------------------------------
-- Guard 130: week 1 (2026-12-07) saw [A, B] for the phone and [single, married] for the civil status; both fields are then blanked, and no own-account report is on file. Week 2 (2026-12-08):
-- chunk 1 writes A / single; HR then clears both fields; a qualifying report is filed while they are empty; chunk 2 writes A / single again; chunk 3 sends B / married. The guard never saw A / single,
-- so, as in one chunk, the later row decides: B / married.
-- (6g left snapshot rows of export day 2026-12-08, so they are cleared again, as 6g did)
delete from public.old_site_guard_details;
select pg_temp.mk(130, '09000000001', 'single');
insert into t_run select 'r5a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(130, '09000000001', 'single'), pg_temp.rowa(130, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'r5a'));
select pg_temp.fin((select id from t_run where k = 'r5a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(130);
insert into t_run select 'r5b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(130, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r5b'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(130);
select pg_sleep(0.01);
create temp table t_t2 as select clock_timestamp() as t0;
select pg_temp.rep(130, 1, (select t0 from t_t2));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(130, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r5b'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(130, '09000000002', 'married')), true, date '2026-12-08', (select id from t_run where k = 'r5b'));
select pg_temp.fin((select id from t_run where k = 'r5b'));
select is(pg_temp.phone(130), '09000000002',
  'R5-B1 a report filed while the phone was empty does not confirm chunk 2''s rewrite of A: chunk 3 sends B and the phone ends on B (failure caught: chunk 2 kept chunk 1''s older save time because the flag stayed up, so the report looked newer than the write and protected A)');
select is(pg_temp.civil(130), 'married',
  'R5-B1 the same for civil status: cleared, reported while empty, rewritten as single, then married wins in chunk 3');

-- ---- 6i. R6-B1: an empty cell that writes nothing does not move the field's save time ---------------------------------------------------------------------------------------------
-- Guard 131: week 1 (2026-12-07) saw [A, B] for the phone and [single, married] for the civil status; both fields are then blanked, and no own-account report is on file. Week 2 (2026-12-08):
-- chunk 1 writes A / single; at t0 the guard confirms the visible A / single; HR clears both fields; chunk 2 sends the guard with BLANK phone and civil cells (it writes nothing, the fields stay
-- empty); HR puts A / single back; chunk 3 sends B / married. Chunk 2 wrote nothing, so the confirmation is newer than the only write (chunk 1): A / single stay.
-- (6h left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(131, '09000000001', 'single');
insert into t_run select 'r6a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(131, '09000000001', 'single'), pg_temp.rowa(131, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'r6a'));
select pg_temp.fin((select id from t_run where k = 'r6a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(131);
insert into t_run select 'r6b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(131, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r6b'));
select pg_sleep(0.01);
create temp table t_t3 as select clock_timestamp() as t0;
select pg_temp.rep(131, 1, (select t0 from t_t3));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(131);
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(131), null, null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r6b'));
update public.employees set contact_number = '09000000001', civil_status = 'single' where id = pg_temp.eid(131);
select pg_temp.go(jsonb_build_array(pg_temp.rowa(131, '09000000002', 'married')), true, date '2026-12-08', (select id from t_run where k = 'r6b'));
select pg_temp.fin((select id from t_run where k = 'r6b'));
select is(pg_temp.phone(131), '09000000001',
  'R6-B1 a chunk whose cell is empty writes nothing and keeps the phone''s save time: the guard''s confirmation of the restored A stands against B in chunk 3 (failure caught: the empty-cell chunk stamped a new save time because the field was empty, so the confirmation looked older than a write that never happened and B overwrote A)');
select is(pg_temp.civil(131), 'single',
  'R6-B1 the same for civil status: the empty cell moves nothing and the confirmed single stays against married in chunk 3');

-- ---- 6j. R7-B1: "was blank" follows the value the chunk writes, not the raw old-site cell ---------------------------------------------------------------------------------------------
-- Guard 132: as 6h (week 1 saw [A, B] / [single, married]; chunk 1 writes A / single; HR clears both fields; a qualifying report is filed while they are empty), but chunk 2 sends the PARSED
-- A / single with NO raw old-site cells (the RPC reads the two independently) and so refills both fields; chunk 3 sends B / married. The report predates chunk 2's refill: B / married.
-- (6i left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(132, '09000000001', 'single');
insert into t_run select 'r7a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(132, '09000000001', 'single'), pg_temp.rowa(132, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'r7a'));
select pg_temp.fin((select id from t_run where k = 'r7a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(132);
insert into t_run select 'r7b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(132, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r7b'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(132);
select pg_sleep(0.01);
create temp table t_t4 as select clock_timestamp() as t0;
select pg_temp.rep(132, 1, (select t0 from t_t4));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(132), '09000000001', 'single', null, null)), true, date '2026-12-08', (select id from t_run where k = 'r7b'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(132, '09000000002', 'married')), true, date '2026-12-08', (select id from t_run where k = 'r7b'));
select pg_temp.fin((select id from t_run where k = 'r7b'));
select is(pg_temp.phone(132), '09000000002',
  'R7-B1 chunk 2 refills the cleared phone from the parsed field alone (no raw cell): the report filed while it was empty does not confirm A, so chunk 3 writes B (failure caught: the was-blank flag read the raw cell, stayed false, kept chunk 1''s older save time and protected A)');
select is(pg_temp.civil(132), 'married',
  'R7-B1 the same for civil status: a parsed refill without a raw cell moves the save time, so married wins in chunk 3');

-- ---- 6k. R8-B1: a whitespace-only parsed value is no refill ---------------------------------------------------------------------------------------------------------------------
-- Guard 133: as 6i (week 1 saw [A, B] / [single, married]; chunk 1 writes A / single; at t0 the guard confirms the visible A / single; HR clears both fields), but chunk 2 sends the guard with
-- the PARSED phone as one space and NULL raw cells: it writes no non-blank value (the snapshot keeps A, the raw cell being omitted); HR puts A / single back; chunk 3 sends B / married. The
-- confirmation is newer than the only real write (chunk 1): A stays. Phone only: a one-space civil status is refused by employees_civil_status_check, so that case cannot reach the was-blank test.
-- (6j left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(133, '09000000001', 'single');
insert into t_run select 'r8a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(133, '09000000001', 'single'), pg_temp.rowa(133, '09000000002', 'married')),
  true, date '2026-12-07', (select id from t_run where k = 'r8a'));
select pg_temp.fin((select id from t_run where k = 'r8a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(133);
insert into t_run select 'r8b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(133, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r8b'));
select pg_sleep(0.01);
create temp table t_t5 as select clock_timestamp() as t0;
select pg_temp.rep(133, 1, (select t0 from t_t5));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(133);
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(133), ' ', null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r8b'));
update public.employees set contact_number = '09000000001', civil_status = 'single' where id = pg_temp.eid(133);
select pg_temp.go(jsonb_build_array(pg_temp.rowa(133, '09000000002', 'married')), true, date '2026-12-08', (select id from t_run where k = 'r8b'));
select pg_temp.fin((select id from t_run where k = 'r8b'));
select is(pg_temp.phone(133), '09000000001',
  'R8-B1 a chunk whose parsed phone is one space writes nothing real and keeps the phone''s save time: the guard''s confirmation of the restored A stands against B in chunk 3 (failure caught: the was-blank flag tested the parsed winner only for NULL, so the space counted as a refill, moved the save time past the confirmation and B overwrote A)');

-- ---- 6l. H1: a parsed value that differs from a readable raw cell is the run's own write -------------------------------------------------------------------------------------------
-- Guard 134: week 1 (2026-12-07) saw [A, B] / [single, widowed]; the fields are then empty and a qualifying report is filed BEFORE the run (while they are empty). Week 2 (2026-12-08):
-- chunk 1 writes A / single; chunk 2 sends the guard with parsed C / married and the RAW cells A / single (the RPC takes parsed and raw independently); chunk 3 sends B / widowed.
-- The report predates both writes, so as in one chunk the later row decides: B / widowed.
-- (the previous section left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(134, '09000000001', 'single');
insert into t_run select 'r9a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(134, '09000000001', 'single'), pg_temp.rowa(134, '09000000002', 'widowed')),
  true, date '2026-12-07', (select id from t_run where k = 'r9a'));
select pg_temp.fin((select id from t_run where k = 'r9a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(134);
select pg_sleep(0.01);
create temp table t_r9 as select clock_timestamp() as t0;
select pg_temp.rep(134, 1, (select t0 from t_r9));
insert into t_run select 'r9b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(134, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r9b'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(134), '09000000003', 'married', '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r9b'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(134, '09000000002', 'widowed')), true, date '2026-12-08', (select id from t_run where k = 'r9b'));
select pg_temp.fin((select id from t_run where k = 'r9b'));
select is(pg_temp.phone(134), '09000000002',
  'H1 chunk 2 writes the parsed C over the run''s own A while the raw cell still says A: the report filed before the run does not confirm C, so chunk 3 writes B (failure caught: the field was compared with the raw old-site cell, kept chunk 1''s save time, and the pre-run report then protected C against B)');
select is(pg_temp.civil(134), 'widowed',
  'H1 the same for civil status: the parsed married the run itself wrote is its own write, so widowed wins in chunk 3 (failure caught: as for the phone, the raw single kept the save time)');

-- ---- 6m. H2: a parsed value with no raw cell is the run's own write ----------------------------------------------------------------------------------------------------------------
-- Guard 135: as 6l, but chunk 2 sends the parsed C / married with NO raw cells (the snapshot keeps A / single from chunk 1). Chunk 3 sends B / widowed: B / widowed again.
-- (the previous section left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(135, '09000000001', 'single');
insert into t_run select 'r10a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(135, '09000000001', 'single'), pg_temp.rowa(135, '09000000002', 'widowed')),
  true, date '2026-12-07', (select id from t_run where k = 'r10a'));
select pg_temp.fin((select id from t_run where k = 'r10a'));
update public.employees set contact_number = null, civil_status = null where id = pg_temp.eid(135);
select pg_sleep(0.01);
create temp table t_r10 as select clock_timestamp() as t0;
select pg_temp.rep(135, 1, (select t0 from t_r10));
insert into t_run select 'r10b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(135, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r10b'));
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(135), '09000000003', 'married', null, null)), true, date '2026-12-08', (select id from t_run where k = 'r10b'));
select pg_temp.go(jsonb_build_array(pg_temp.rowa(135, '09000000002', 'widowed')), true, date '2026-12-08', (select id from t_run where k = 'r10b'));
select pg_temp.fin((select id from t_run where k = 'r10b'));
select is(pg_temp.phone(135), '09000000002',
  'H2 chunk 2 writes the parsed C with no raw cell: it is the run''s own write and the report filed before the run does not confirm it, so chunk 3 writes B (failure caught: the unreadable raw cell kept chunk 1''s save time, so the pre-run report protected C against B)');
select is(pg_temp.civil(135), 'widowed',
  'H2 the same for civil status: the parsed married the run itself wrote is its own write, so widowed wins in chunk 3 (failure caught: as for the phone, the missing raw cell kept the save time)');

-- ---- 6n. R9-B1: a parsed phone of only a tab is no write the run owns (one whitespace definition for hunk (d)) -----------------------------------------------------------------
-- Guard 136: week 1 (2026-12-07) saw [A, B]; the phone is then empty. Week 2 (2026-12-08), chunk 1 sends the parsed phone as ONE TAB and NULL raw cells (the employee update writes it); a qualifying
-- report is filed after that save; chunk 2 repeats B (a number of the previous run's set, still dated before the report). A tab is no phone: B is written, as it would be over an empty phone.
-- (the previous section left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(136, '09000000001', 'single');
insert into t_run select 'r11a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(136, '09000000001', 'single'), pg_temp.rowa(136, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r11a'));
select pg_temp.fin((select id from t_run where k = 'r11a'));
update public.employees set contact_number = null where id = pg_temp.eid(136);
insert into t_run select 'r11b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(136), E'\t', null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r11b'));
select pg_sleep(0.01);
select pg_temp.rep(136, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(136, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r11b'));
select pg_temp.fin((select id from t_run where k = 'r11b'));
select is(pg_temp.phone(136), '09000000002',
  'R9-B1 a parsed phone of one tab is no write the run owns: after the guard''s report, chunk 2 repeating B is written over it (failure caught: one-argument btrim left the tab as the run''s write and, once the report ended the ownership, as a non-blank confirmed phone, so B was suppressed and the guard ended with a tab)');

-- R10-B1 / R10-F1: the same scenario as 6n with the other characters Python's str.strip() removes (the class _old_site_norm_civil trims with) as chunk 1's parsed phone, and the letter v:
-- guards 138-140 end on B (the character is no phone); guard 141 sends 'v' alone, which is a real value, so after the report it is the guard's confirmed phone and B is suppressed.
delete from public.old_site_guard_details;
select pg_temp.mk(138, '09000000001', 'single');
insert into t_run select 'r13a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(138, '09000000001', 'single'), pg_temp.rowa(138, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r13a'));
select pg_temp.fin((select id from t_run where k = 'r13a'));
update public.employees set contact_number = null where id = pg_temp.eid(138);
insert into t_run select 'r13b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(138), chr(11), null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r13b'));
select pg_sleep(0.01);
select pg_temp.rep(138, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(138, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r13b'));
select pg_temp.fin((select id from t_run where k = 'r13b'));
select is(pg_temp.phone(138), '09000000002',
  'R10 a parsed phone of a vertical tab (chr(11)): chunk 2 repeating B after the guard''s report is written over it (failure caught: the trim set missed this character, so it was the run''s write and, once the report ended the ownership, a non-blank confirmed phone that suppressed B)');

delete from public.old_site_guard_details;
select pg_temp.mk(139, '09000000001', 'single');
insert into t_run select 'r14a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(139, '09000000001', 'single'), pg_temp.rowa(139, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r14a'));
select pg_temp.fin((select id from t_run where k = 'r14a'));
update public.employees set contact_number = null where id = pg_temp.eid(139);
insert into t_run select 'r14b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(139), chr(160), null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r14b'));
select pg_sleep(0.01);
select pg_temp.rep(139, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(139, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r14b'));
select pg_temp.fin((select id from t_run where k = 'r14b'));
select is(pg_temp.phone(139), '09000000002',
  'R10 a parsed phone of a no-break space (chr(160)): chunk 2 repeating B after the guard''s report is written over it (failure caught: the trim set missed this character, so it was the run''s write and, once the report ended the ownership, a non-blank confirmed phone that suppressed B)');

delete from public.old_site_guard_details;
select pg_temp.mk(140, '09000000001', 'single');
insert into t_run select 'r15a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(140, '09000000001', 'single'), pg_temp.rowa(140, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r15a'));
select pg_temp.fin((select id from t_run where k = 'r15a'));
update public.employees set contact_number = null where id = pg_temp.eid(140);
insert into t_run select 'r15b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(140), chr(12288), null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r15b'));
select pg_sleep(0.01);
select pg_temp.rep(140, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(140, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r15b'));
select pg_temp.fin((select id from t_run where k = 'r15b'));
select is(pg_temp.phone(140), '09000000002',
  'R10 a parsed phone of an ideographic space (chr(12288), U+3000): chunk 2 repeating B after the guard''s report is written over it (failure caught: the trim set missed this character, so it was the run''s write and, once the report ended the ownership, a non-blank confirmed phone that suppressed B)');

delete from public.old_site_guard_details;
select pg_temp.mk(141, '09000000001', 'single');
insert into t_run select 'r16a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(141, '09000000001', 'single'), pg_temp.rowa(141, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r16a'));
select pg_temp.fin((select id from t_run where k = 'r16a'));
update public.employees set contact_number = null where id = pg_temp.eid(141);
insert into t_run select 'r16b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.row(pg_temp.code(141), 'v', null, null, null)), true, date '2026-12-08', (select id from t_run where k = 'r16b'));
select pg_sleep(0.01);
select pg_temp.rep(141, 1, clock_timestamp());
select pg_temp.go(jsonb_build_array(pg_temp.rowa(141, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r16b'));
select pg_temp.fin((select id from t_run where k = 'r16b'));
select is(pg_temp.phone(141), 'v',
  'R10 a parsed phone of the letter v alone (a real value: the trim class holds no letter): chunk 2 repeating B after the guard''s report keeps the guard''s v (failure caught: the trim set held the letter v, so a lone v counted as empty and B overwrote the confirmed phone)');

-- ---- 6o. R9-S1: an outside edit that only reformats the run's own number ends the run's ownership (the ownership test is exact text) ----------------------------------------------
-- Guard 137: week 1 (2026-12-07) saw [A, B]; the phone is then empty and a qualifying report is filed BEFORE the run. Week 2 (2026-12-08), chunk 1 writes A (09000000001); HR then retypes the
-- phone as "+63 900 000 0001" (the same number, other text) directly on employees; chunk 2 sends B. HR's text is not the run's write, so it is the app's confirmed phone and stays.
-- (the previous section left snapshot rows of export day 2026-12-08, so they are cleared again)
delete from public.old_site_guard_details;
select pg_temp.mk(137, '09000000001', 'single');
insert into t_run select 'r12a', pg_temp.mkrun(date '2026-12-07', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(137, '09000000001', 'single'), pg_temp.rowa(137, '09000000002', 'single')),
  true, date '2026-12-07', (select id from t_run where k = 'r12a'));
select pg_temp.fin((select id from t_run where k = 'r12a'));
update public.employees set contact_number = null where id = pg_temp.eid(137);
select pg_sleep(0.01);
select pg_temp.rep(137, 1, clock_timestamp());
insert into t_run select 'r12b', pg_temp.mkrun(date '2026-12-08', 'open');
select pg_temp.go(jsonb_build_array(pg_temp.rowa(137, '09000000001', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r12b'));
update public.employees set contact_number = '+63 900 000 0001' where id = pg_temp.eid(137);
select pg_temp.go(jsonb_build_array(pg_temp.rowa(137, '09000000002', 'single')), true, date '2026-12-08', (select id from t_run where k = 'r12b'));
select pg_temp.fin((select id from t_run where k = 'r12b'));
select is(pg_temp.phone(137), '+63 900 000 0001',
  'R9-S1 HR retyping the run''s own number in another spelling is an outside edit: chunk 2 sending B keeps HR''s exact text (failure caught: an ownership test by normalised equality read the edit as the run''s own write and B overwrote it)');

select * from finish();
rollback;
